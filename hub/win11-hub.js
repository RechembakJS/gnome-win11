#!/usr/bin/env -S gjs -m
// Win11 Hub: instala, atualiza, liga e desliga as extensões estilo Windows 11.
//
// Uso:  gjs -m hub/win11-hub.js              (janela)
//       gjs -m hub/win11-hub.js --install-all (sem janela: instala e ativa tudo)
//
// A pasta "raiz" é a que contém hub/ e extensions.json. Instalado pelo
// install.sh ela fica em ~/.local/share/win11-hub (com o arquivo .installed);
// rodando de um clone do repositório, é o próprio clone (modo desenvolvimento).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Adw from 'gi://Adw?version=1';
import Soup from 'gi://Soup?version=3.0';
import System from 'system';

Gio._promisify(Gio.DBusConnection.prototype, 'call');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');
Gio._promisify(Soup.Session.prototype, 'send_and_read_async');

const APP_ID = 'io.github.win11hub.Hub';
const ROOT = GLib.path_get_dirname(GLib.path_get_dirname(Gio.File.new_for_uri(import.meta.url).get_path()));
const INSTALLED_MODE = GLib.file_test(GLib.build_filenamev([ROOT, '.installed']), GLib.FileTest.EXISTS);
const EXT_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions']);
const SKIP = new Set(['tests', '.git', '.run']);

// Estados do GNOME Shell (js/misc/extensionUtils.js)
const State = {ACTIVE: 1, INACTIVE: 2, ERROR: 3, OUT_OF_DATE: 4, INITIALIZED: 6, ACTIVATING: 8};

// ---------------------------------------------------------------------------
// Utilidades

function readJson(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? JSON.parse(new TextDecoder().decode(bytes)) : null;
    } catch {
        return null;
    }
}

const manifest = () => readJson(GLib.build_filenamev([ROOT, 'extensions.json']));

async function run(argv) {
    const p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
    const [out] = await p.communicate_utf8_async(null, null);
    if (!p.get_successful())
        throw new Error(`${argv[0]}: ${(out ?? '').trim()}`);
    return out;
}

function copyDir(src, dst) {
    dst.make_directory_with_parents(null);
    const en = src.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    let info;
    while ((info = en.next_file(null))) {
        const name = info.get_name();
        if (SKIP.has(name) || name === 'gschemas.compiled')
            continue;
        const s = src.get_child(name);
        const d = dst.get_child(name);
        if (info.get_file_type() === Gio.FileType.DIRECTORY)
            copyDir(s, d);
        else
            s.copy(d, Gio.FileCopyFlags.OVERWRITE, null, null);
    }
}

function deleteRecursive(file) {
    const info = file.query_info('standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
        const en = file.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let i;
        while ((i = en.next_file(null)))
            deleteRecursive(file.get_child(i.get_name()));
    }
    file.delete(null);
}

function isSymlink(path) {
    return GLib.file_test(path, GLib.FileTest.IS_SYMLINK);
}

// ---------------------------------------------------------------------------
// GNOME Shell (D-Bus org.gnome.Shell.Extensions) e configurações

class ShellExtensions {
    constructor() {
        this.shellSettings = new Gio.Settings({schema_id: 'org.gnome.shell'});
    }

    async _call(method, params = null, type = null) {
        const res = await Gio.DBus.session.call('org.gnome.Shell', '/org/gnome/Shell',
            'org.gnome.Shell.Extensions', method, params, type ? new GLib.VariantType(type) : null,
            Gio.DBusCallFlags.NONE, -1, null);
        return res.recursiveUnpack();
    }

    async list() {
        try {
            const [map] = await this._call('ListExtensions', null, '(a{sa{sv}})');
            return map;
        } catch {
            return {};   // shell não respondeu (ex.: fora de uma sessão GNOME)
        }
    }

    enabledList() {
        return this.shellSettings.get_strv('enabled-extensions');
    }

    // Liga: pelo shell quando ele já conhece a extensão; senão, só na lista
    // (vale a partir do próximo login).
    async enable(uuid, known) {
        if (known) {
            try {
                await this._call('EnableExtension', new GLib.Variant('(s)', [uuid]), '(b)');
            } catch {}
        }
        this._editLists(uuid, true);
    }

    async disable(uuid, known) {
        if (known) {
            try {
                await this._call('DisableExtension', new GLib.Variant('(s)', [uuid]), '(b)');
            } catch {}
        }
        this._editLists(uuid, false);
    }

    _editLists(uuid, on) {
        const s = this.shellSettings;
        const en = s.get_strv('enabled-extensions').filter(u => u !== uuid);
        const dis = s.get_strv('disabled-extensions').filter(u => u !== uuid);
        if (on)
            en.push(uuid);
        else
            dis.push(uuid);
        s.set_strv('enabled-extensions', en);
        s.set_strv('disabled-extensions', dis);
    }

    async openPrefs(uuid) {
        await this._call('OpenExtensionPrefs',
            new GLib.Variant('(ssa{sv})', [uuid, '', {}]), null);
    }

    connectChanged(fn) {
        return Gio.DBus.session.signal_subscribe('org.gnome.Shell', 'org.gnome.Shell.Extensions',
            'ExtensionStateChanged', '/org/gnome/Shell', null, Gio.DBusSignalFlags.NONE, () => fn());
    }
}

// ---------------------------------------------------------------------------
// Modelo: estado de cada extensão

class Model {
    constructor() {
        this.shell = new ShellExtensions();
        this.shellMap = {};
        this.pendingRelogin = new Set();
    }

    get manifest() { return manifest(); }

    async refresh() {
        this.shellMap = await this.shell.list();
    }

    status(ext) {
        const target = GLib.build_filenamev([EXT_DIR, ext.uuid]);
        const meta = readJson(GLib.build_filenamev([target, 'metadata.json']));
        const srcMeta = readJson(GLib.build_filenamev([ROOT, ext.uuid, 'metadata.json']));
        const info = this.shellMap[ext.uuid];
        const installed = !!meta;
        const link = installed && isSymlink(target);
        const available = srcMeta?.version ?? 0;
        const version = meta?.version ?? 0;
        const enabledSetting = this.shell.enabledList().includes(ext.uuid);
        return {
            installed,
            link,
            version,
            available,
            updatable: installed && !link && available > version,
            known: !!info,
            state: info?.state ?? 0,
            error: info?.error ?? '',
            enabled: info ? (info.enabled ?? info.state === State.ACTIVE) : enabledSetting,
            hasPrefs: !!info?.hasPrefs,
            // instalado/atualizado no disco, mas o shell ainda roda outra versão
            needsRelogin: installed && (!info || (info.version ?? version) !== version || this.pendingRelogin.has(ext.uuid)),
        };
    }

    async install(ext) {
        const src = Gio.File.new_for_path(GLib.build_filenamev([ROOT, ext.uuid]));
        const target = GLib.build_filenamev([EXT_DIR, ext.uuid]);
        if (isSymlink(target))
            return;   // modo desenvolvimento: o link já aponta para o código
        const dst = Gio.File.new_for_path(target);
        if (dst.query_exists(null))
            deleteRecursive(dst);
        copyDir(src, dst);
        const schemas = GLib.build_filenamev([target, 'schemas']);
        if (GLib.file_test(schemas, GLib.FileTest.IS_DIR))
            await run(['glib-compile-schemas', schemas]);
        this.pendingRelogin.add(ext.uuid);
    }

    async uninstall(ext) {
        const st = this.status(ext);
        await this.shell.disable(ext.uuid, st.known);
        const target = Gio.File.new_for_path(GLib.build_filenamev([EXT_DIR, ext.uuid]));
        if (isSymlink(target.get_path()))
            target.delete(null);
        else if (target.query_exists(null))
            deleteRecursive(target);
        const s = this.shell.shellSettings;
        s.set_strv('disabled-extensions', s.get_strv('disabled-extensions').filter(u => u !== ext.uuid));
    }

    // Extensões conflitantes que estão ligadas
    activeConflicts(exts) {
        const enabled = this.shell.enabledList();
        const out = [];
        for (const ext of exts) {
            for (const c of ext.conflicts ?? []) {
                const info = this.shellMap[c];
                const on = info ? (info.enabled ?? info.state === State.ACTIVE) : enabled.includes(c);
                if (on && !out.some(o => o.uuid === c))
                    out.push({uuid: c, name: info?.name ?? c, because: ext.name, known: !!info});
            }
        }
        return out;
    }

    // ---- atualizações a partir do GitHub ---------------------------------

    async fetchLatest() {
        const {repo, branch} = this.manifest;
        if (!repo || repo.startsWith('SEU_USUARIO'))
            throw new Error('O repositório ainda não foi configurado em extensions.json.');
        const url = `https://codeload.github.com/${repo}/tar.gz/refs/heads/${branch ?? 'main'}`;
        const session = new Soup.Session({user_agent: 'win11-hub'});
        const msg = Soup.Message.new('GET', url);
        const bytes = await session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null);
        if (msg.get_status() !== Soup.Status.OK)
            throw new Error(`GitHub respondeu ${msg.get_status()}`);
        // ao lado da pasta final: mover entre discos (ex.: /tmp) não funciona para pastas
        const tmp = `${ROOT}.new-${GLib.uuid_string_random().slice(0, 8)}`;
        if (GLib.mkdir_with_parents(tmp, 0o755) !== 0)
            throw new Error('não foi possível criar a pasta temporária');
        const tar = GLib.build_filenamev([tmp, 'src.tar.gz']);
        GLib.file_set_contents(tar, bytes.get_data());
        await run(['tar', '-xzf', tar, '-C', tmp, '--strip-components=1']);
        GLib.unlink(tar);
        return tmp;
    }

    // Diferenças entre o que está aqui e o que veio do GitHub
    compare(newRoot) {
        const m = readJson(GLib.build_filenamev([newRoot, 'extensions.json']));
        const changes = [];
        for (const ext of m?.extensions ?? []) {
            const a = readJson(GLib.build_filenamev([ROOT, ext.uuid, 'metadata.json']))?.version ?? 0;
            const b = readJson(GLib.build_filenamev([newRoot, ext.uuid, 'metadata.json']))?.version ?? 0;
            if (b > a)
                changes.push(`${ext.name}: versão ${a || '—'} → ${b}`);
        }
        const hubOld = readJson(GLib.build_filenamev([ROOT, 'hub', 'version.json']))?.version ?? 0;
        const hubNew = readJson(GLib.build_filenamev([newRoot, 'hub', 'version.json']))?.version ?? 0;
        if (hubNew > hubOld)
            changes.push(`Win11 Hub: versão ${hubOld} → ${hubNew}`);
        return changes;
    }

    // Troca a pasta raiz pela nova (só no modo instalado)
    replaceRoot(newRoot) {
        GLib.file_set_contents(GLib.build_filenamev([newRoot, '.installed']), '');
        const root = Gio.File.new_for_path(ROOT);
        const b = Gio.File.new_for_path(`${ROOT}.old`);
        if (b.query_exists(null))
            deleteRecursive(b);
        root.move(b, Gio.FileCopyFlags.NONE, null, null);
        try {
            Gio.File.new_for_path(newRoot).move(root, Gio.FileCopyFlags.NONE, null, null);
        } catch (e) {
            b.move(root, Gio.FileCopyFlags.NONE, null, null);   // desfaz: volta a versão anterior
            throw e;
        }
        deleteRecursive(b);
    }
}

// ---------------------------------------------------------------------------
// Interface

const ExtensionRow = GObject.registerClass(
class ExtensionRow extends Adw.ActionRow {
    _init(win, ext) {
        super._init({title: ext.name, subtitle: ext.description, subtitle_lines: 2});
        this._win = win;
        this.ext = ext;
        this.add_prefix(new Gtk.Image({icon_name: ext.icon ?? 'application-x-addon-symbolic', pixel_size: 24}));

        this._status = new Gtk.Label({css_classes: ['caption', 'dim-label'], valign: Gtk.Align.CENTER});
        this._action = new Gtk.Button({valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
        this._action.connect('clicked', () => this._win.installOne(ext));
        this._prefs = new Gtk.Button({icon_name: 'emblem-system-symbolic', valign: Gtk.Align.CENTER,
            css_classes: ['flat'], tooltip_text: 'Configurações'});
        this._prefs.connect('clicked', () => this._win.model.shell.openPrefs(ext.uuid).catch(e => this._win.toast(e.message)));
        this._switch = new Gtk.Switch({valign: Gtk.Align.CENTER});
        this._switchHandler = this._switch.connect('notify::active', () => this._win.toggle(ext, this._switch.active));

        const more = new Gtk.MenuButton({icon_name: 'view-more-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat']});
        const pop = new Gtk.Popover();
        const remove = new Gtk.Button({label: 'Remover', css_classes: ['flat', 'destructive-action']});
        remove.connect('clicked', () => {
            pop.popdown();
            this._win.uninstallOne(ext);
        });
        pop.set_child(remove);
        more.set_popover(pop);
        this._more = more;

        for (const w of [this._status, this._action, this._prefs, this._switch, this._more])
            this.add_suffix(w);
    }

    update(st) {
        let text;
        if (!st.installed)
            text = 'Não instalada';
        else if (st.updatable)
            text = `Atualização: v${st.version} → v${st.available}`;
        else if (st.needsRelogin)
            text = 'Saia e entre para aplicar';
        else if (st.state === State.ERROR || st.state === State.OUT_OF_DATE)
            text = 'Erro';
        else
            text = st.enabled ? 'Ativa' : 'Desligada';
        if (st.link)
            text += ' · link de desenvolvimento';
        this._status.label = text;
        this._status.tooltip_text = st.error || null;
        this._status.css_classes = st.state === State.ERROR ? ['caption', 'error'] : ['caption', 'dim-label'];

        this._action.visible = !st.installed || st.updatable;
        this._action.label = st.installed ? 'Atualizar' : 'Instalar';
        this._prefs.visible = st.installed;
        this._prefs.sensitive = st.known && st.hasPrefs;
        this._more.visible = st.installed;
        this._switch.sensitive = st.installed;
        GObject.signal_handler_block(this._switch, this._switchHandler);
        this._switch.active = st.installed && st.enabled;
        GObject.signal_handler_unblock(this._switch, this._switchHandler);
    }
});

const HubWindow = GObject.registerClass(
class HubWindow extends Adw.ApplicationWindow {
    _init(app) {
        super._init({application: app, title: 'Win11 Hub', default_width: 760, default_height: 720});
        this.model = new Model();

        const toolbar = new Adw.ToolbarView();
        const header = new Adw.HeaderBar();
        this._updateBtn = new Gtk.Button({icon_name: 'software-update-available-symbolic', tooltip_text: 'Procurar atualizações no GitHub'});
        this._updateBtn.connect('clicked', () => this.checkUpdates());
        header.pack_start(this._updateBtn);
        const about = new Gtk.Button({icon_name: 'help-about-symbolic', tooltip_text: 'Sobre'});
        about.connect('clicked', () => this._about());
        header.pack_end(about);
        toolbar.add_top_bar(header);

        this._banner = new Adw.Banner({title: 'Saia e entre na sessão para aplicar as mudanças.', button_label: 'Sair da sessão'});
        this._banner.connect('button-clicked', () => {
            try {
                Gio.Subprocess.new(['gnome-session-quit', '--logout'], Gio.SubprocessFlags.NONE);
            } catch (e) {
                this.toast(e.message);
            }
        });
        this._userExtBanner = new Adw.Banner({title: 'As extensões de usuário estão desligadas no GNOME.', button_label: 'Ligar'});
        this._userExtBanner.connect('button-clicked', () => {
            this.model.shell.shellSettings.set_boolean('disable-user-extensions', false);
            this.refresh();
        });
        const banners = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
        banners.append(this._userExtBanner);
        banners.append(this._banner);
        toolbar.add_top_bar(banners);

        this._toasts = new Adw.ToastOverlay();
        const page = new Adw.PreferencesPage();
        this._toasts.set_child(page);
        toolbar.set_content(this._toasts);
        this.set_content(toolbar);

        // Ação principal
        const top = new Adw.PreferencesGroup({
            title: 'Estilo Windows 11 para o GNOME',
            description: INSTALLED_MODE
                ? 'Instale e ligue as extensões que quiser. Elas funcionam juntas, mas cada uma pode ser usada sozinha.'
                : 'Modo desenvolvimento: as extensões vêm desta pasta. Atualize pelo git.',
        });
        const all = new Adw.ButtonRow({title: 'Instalar e ativar tudo', start_icon_name: 'emblem-ok-symbolic'});
        all.add_css_class('suggested-action');
        all.connect('activated', () => this.installAll());
        top.add(all);
        this._allRow = all;
        page.add(top);

        this._conflictGroup = new Adw.PreferencesGroup({
            title: 'Conflitos',
            description: 'Estas extensões fazem a mesma coisa que alguma da suíte e devem ficar desligadas.',
        });
        page.add(this._conflictGroup);
        this._conflictRows = [];

        const group = new Adw.PreferencesGroup({title: 'Extensões'});
        this._rows = this.model.manifest.extensions.map(ext => {
            const r = new ExtensionRow(this, ext);
            group.add(r);
            return r;
        });
        page.add(group);

        this._sub = this.model.shell.connectChanged(() => this.refresh());
        this.connect('close-request', () => {
            Gio.DBus.session.signal_unsubscribe(this._sub);
            return false;
        });
        this._updateBtn.sensitive = INSTALLED_MODE;
        this.refresh();
    }

    toast(text) {
        this._toasts.add_toast(new Adw.Toast({title: text, timeout: 4}));
    }

    async refresh() {
        await this.model.refresh();
        let relogin = false;
        for (const row of this._rows) {
            const st = this.model.status(row.ext);
            row.update(st);
            relogin ||= st.needsRelogin && st.enabled;
        }
        this._banner.revealed = relogin;
        const done = this._rows.every(r => {
            const st = this.model.status(r.ext);
            return st.installed && !st.updatable && st.enabled;
        });
        this._allRow.sensitive = !done;
        this._allRow.title = done ? 'Tudo instalado e ativo' : 'Instalar e ativar tudo';
        this._userExtBanner.revealed = this.model.shell.shellSettings.get_boolean('disable-user-extensions');

        for (const r of this._conflictRows)
            this._conflictGroup.remove(r);
        const conflicts = this.model.activeConflicts(this.model.manifest.extensions.filter(e => this.model.status(e).enabled));
        this._conflictRows = conflicts.map(c => {
            const row = new Adw.ActionRow({title: c.name, subtitle: `Substituída por: ${c.because}`});
            row.add_prefix(new Gtk.Image({icon_name: 'dialog-warning-symbolic'}));
            const b = new Gtk.Button({label: 'Desligar', valign: Gtk.Align.CENTER});
            b.connect('clicked', async () => {
                await this.model.shell.disable(c.uuid, c.known);
                this.refresh();
            });
            row.add_suffix(b);
            this._conflictGroup.add(row);
            return row;
        });
        this._conflictGroup.visible = conflicts.length > 0;
    }

    // Pergunta antes de desligar extensões de terceiros
    _confirm(heading, body, okLabel) {
        return new Promise(resolve => {
            const d = new Adw.AlertDialog({heading, body});
            d.add_response('cancel', 'Cancelar');
            d.add_response('ok', okLabel);
            d.set_response_appearance('ok', Adw.ResponseAppearance.SUGGESTED);
            d.set_default_response('ok');
            d.connect('response', (_d, r) => resolve(r === 'ok'));
            d.present(this);
        });
    }

    async _resolveConflicts(exts) {
        const conflicts = this.model.activeConflicts(exts);
        if (!conflicts.length)
            return true;
        const list = conflicts.map(c => `• ${c.name} (substituída por ${c.because})`).join('\n');
        const ok = await this._confirm('Desligar extensões em conflito?',
            `Estas extensões fazem a mesma coisa e precisam ficar desligadas:\n\n${list}\n\nVocê pode religá-las depois.`,
            'Desligar e continuar');
        if (ok) {
            for (const c of conflicts)
                await this.model.shell.disable(c.uuid, c.known);
        }
        return ok;
    }

    async installOne(ext) {
        try {
            await this.model.install(ext);
            if (await this._resolveConflicts([ext]))
                await this.model.shell.enable(ext.uuid, this.model.status(ext).known);
            this.toast(`${ext.name} instalada. Saia e entre na sessão para usar.`);
        } catch (e) {
            this.toast(`Erro ao instalar ${ext.name}: ${e.message}`);
        }
        this.refresh();
    }

    async installAll() {
        const exts = this.model.manifest.extensions;
        if (!await this._resolveConflicts(exts))
            return;
        for (const ext of exts) {
            const st = this.model.status(ext);
            try {
                if (!st.installed || st.updatable)
                    await this.model.install(ext);
                await this.model.shell.enable(ext.uuid, this.model.status(ext).known);
            } catch (e) {
                this.toast(`Erro em ${ext.name}: ${e.message}`);
            }
        }
        this.toast('Tudo instalado e ativado.');
        this.refresh();
    }

    async toggle(ext, on) {
        if (on && !await this._resolveConflicts([ext])) {
            this.refresh();
            return;
        }
        const known = this.model.status(ext).known;
        if (on)
            await this.model.shell.enable(ext.uuid, known);
        else
            await this.model.shell.disable(ext.uuid, known);
        this.refresh();
    }

    async uninstallOne(ext) {
        const ok = await this._confirm(`Remover ${ext.name}?`,
            'A extensão será desligada e apagada deste computador. As configurações dela continuam salvas e voltam se você instalar de novo.',
            'Remover');
        if (!ok)
            return;
        try {
            await this.model.uninstall(ext);
            this.toast(`${ext.name} removida.`);
        } catch (e) {
            this.toast(`Erro ao remover: ${e.message}`);
        }
        this.refresh();
    }

    async checkUpdates() {
        this._updateBtn.sensitive = false;
        let tmp = null;
        try {
            tmp = await this.model.fetchLatest();
            const changes = this.model.compare(tmp);
            if (!changes.length) {
                this.toast('Tudo atualizado.');
                deleteRecursive(Gio.File.new_for_path(tmp));
                return;
            }
            const ok = await this._confirm('Atualizações disponíveis', changes.join('\n'), 'Atualizar');
            if (!ok) {
                deleteRecursive(Gio.File.new_for_path(tmp));
                return;
            }
            this.model.replaceRoot(tmp);
            tmp = null;
            // reinstala as que já estavam instaladas
            for (const ext of manifest().extensions) {
                if (this.model.status(ext).installed)
                    await this.model.install(ext);
            }
            this.toast('Atualizado. Saia e entre na sessão para aplicar.');
        } catch (e) {
            this.toast(`Não foi possível atualizar: ${e.message}`);
            if (tmp)
                deleteRecursive(Gio.File.new_for_path(tmp));
        } finally {
            this._updateBtn.sensitive = INSTALLED_MODE;
            this.refresh();
        }
    }

    _about() {
        const v = readJson(GLib.build_filenamev([ROOT, 'hub', 'version.json']))?.version ?? 0;
        const repo = manifest().repo;
        const d = new Adw.AboutDialog({
            application_name: 'Win11 Hub',
            application_icon: APP_ID,
            version: String(v),
            comments: 'Instala e gerencia as extensões estilo Windows 11 para o GNOME.',
            website: repo && !repo.startsWith('SEU_USUARIO') ? `https://github.com/${repo}` : '',
            license_type: Gtk.License.GPL_3_0,
        });
        d.present(this);
    }
});

// ---------------------------------------------------------------------------
// Modo sem janela (usado pelo install.sh)

async function installAllCli() {
    const model = new Model();
    await model.refresh();
    const exts = model.manifest.extensions;
    for (const c of model.activeConflicts(exts)) {
        print(`desligando conflito: ${c.name}`);
        await model.shell.disable(c.uuid, c.known);
    }
    for (const ext of exts) {
        const st = model.status(ext);
        if (!st.installed || st.updatable)
            await model.install(ext);
        await model.shell.enable(ext.uuid, model.status(ext).known);
        print(`ok: ${ext.name}`);
    }
    print('Pronto. Saia e entre na sessão para usar.');
}

if (ARGV.includes('--install-all')) {
    const loop = new GLib.MainLoop(null, false);
    installAllCli().catch(e => {
        printerr(e.message);
        System.exit(1);
    }).finally(() => loop.quit());
    loop.run();
} else {
    const app = new Adw.Application({application_id: APP_ID, flags: Gio.ApplicationFlags.DEFAULT_FLAGS});
    app.connect('activate', () => {
        const icons = Gtk.IconTheme.get_for_display(Gdk.Display.get_default());
        icons.add_search_path(GLib.build_filenamev([ROOT, 'hub', 'icons']));
        icons.add_search_path(GLib.build_filenamev([ROOT, 'hub', 'icons', 'hicolor', 'scalable', 'apps']));
        (app.active_window ?? new HubWindow(app)).present();
    });
    app.run([System.programInvocationName, ...ARGV.filter(a => !a.startsWith('--'))]);
}

