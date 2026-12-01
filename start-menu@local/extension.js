// Start Menu (estilo Windows 11) para GNOME Shell 50
// Abre centralizado horizontalmente, logo acima da barra de tarefas.

import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import AccountsService from 'gi://AccountsService';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import {Avatar} from 'resource:///org/gnome/shell/ui/userWidget.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// Tamanhos lógicos (antes do fator de escala). Devem bater com stylesheet.css.
const TILE_WIDTH = 92;          // .sm-tile width
const TILE_ROW_HEIGHT = 104;    // altura de uma linha de fixados
const MENU_SIDE_SPACE = 108;    // padding lateral + margens
const MENU_HEIGHT = 720;
const FALLBACK_PANEL = 56;      // se a barra não reservar espaço (intellihide)
const RECENT_COUNT = 6;

// Ícones do botão: nome -> arquivo em icons/ ou nome de ícone do tema
export const BUTTON_ICONS = {
    squares: 'file:start-symbolic.svg',
    dots: 'file:dots-symbolic.svg',
    circle: 'file:circle-symbolic.svg',
    distro: 'start-here-symbolic',
    grid: 'view-app-grid-symbolic',
};

const THEME_BG = {dark: [36, 36, 38], light: [243, 243, 243]};

function resolveTheme(setting) {
    if (setting === 'light' || setting === 'dark')
        return setting;
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    return iface.get_string('color-scheme') === 'prefer-dark' ? 'dark' : 'light';
}
const SEARCH_LIMIT = 12;

const CONFIG_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'start-menu']);
const PINNED_FILE = GLib.build_filenamev([CONFIG_DIR, 'pinned.json']);

// ---------------------------------------------------------------------------
// Utilidades

function label(text, style_class, extra = {}) {
    const l = new St.Label({text, style_class, y_align: Clutter.ActorAlign.CENTER, ...extra});
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

function relativeTime(dt) {
    if (!dt)
        return '';
    const now = GLib.DateTime.new_now_local();
    const secs = Math.floor(now.difference(dt) / 1e6);
    if (secs < 60)
        return 'Agora mesmo';
    if (secs < 3600)
        return `Há ${Math.floor(secs / 60)} min`;
    if (secs < 86400)
        return `Há ${Math.floor(secs / 3600)} h`;
    if (secs < 86400 * 2)
        return 'Ontem';
    if (secs < 86400 * 7)
        return `Há ${Math.floor(secs / 86400)} dias`;
    return dt.to_local().format('%d/%m/%Y');
}

function launchUri(uri) {
    try {
        Gio.AppInfo.launch_default_for_uri(uri, global.create_app_launch_context(0, -1));
    } catch (e) {
        Main.notifyError('Não foi possível abrir', e.message);
    }
}

// ---------------------------------------------------------------------------
// Fixados (lista própria, como no Windows 11; inicia com os favoritos)

class PinnedStore {
    constructor() {
        this.ids = this._load();
    }

    _load() {
        try {
            const [ok, bytes] = GLib.file_get_contents(PINNED_FILE);
            if (ok) {
                const ids = JSON.parse(new TextDecoder().decode(bytes));
                if (Array.isArray(ids))
                    return ids;
            }
        } catch {}
        const defaults = global.settings.get_strv('favorite-apps');
        for (const id of ['org.gnome.Settings.desktop', 'org.gnome.TextEditor.desktop',
            'org.gnome.Calculator.desktop', 'org.gnome.Terminal.desktop', 'org.gnome.Ptyxis.desktop']) {
            if (!defaults.includes(id) && Shell.AppSystem.get_default().lookup_app(id))
                defaults.push(id);
        }
        return defaults;
    }

    save() {
        try {
            GLib.mkdir_with_parents(CONFIG_DIR, 0o755);
            GLib.file_set_contents(PINNED_FILE, JSON.stringify(this.ids, null, 2));
        } catch (e) {
            console.error(`start-menu: falha ao salvar fixados: ${e.message}`);
        }
    }

    has(id) { return this.ids.includes(id); }

    add(id) {
        if (!this.has(id)) {
            this.ids.push(id);
            this.save();
        }
    }

    remove(id) {
        this.ids = this.ids.filter(x => x !== id);
        this.save();
    }

    moveToFront(id) {
        this.ids = [id, ...this.ids.filter(x => x !== id)];
        this.save();
    }
}

// ---------------------------------------------------------------------------
// Apps instalados recentemente: guardamos quando cada app apareceu pela
// primeira vez (a data do arquivo .desktop muda a cada atualização e não serve).

const KNOWN_FILE = GLib.build_filenamev([CONFIG_DIR, 'known-apps.json']);
const NEW_APP_DAYS = 7;

class KnownApps {
    constructor(appSys) {
        this._appSys = appSys;
        this._map = {};
        try {
            const [ok, bytes] = GLib.file_get_contents(KNOWN_FILE);
            if (ok)
                this._map = JSON.parse(new TextDecoder().decode(bytes)) ?? {};
        } catch {}
        this.sync();
    }

    sync() {
        const firstRun = Object.keys(this._map).length === 0;
        const now = Math.floor(Date.now() / 1000);
        let changed = false;
        for (const info of this._appSys.get_installed()) {
            if (!info.should_show())
                continue;
            const id = info.get_id();
            if (!(id in this._map)) {
                // na primeira execução tudo é "antigo"; depois, o que surgir é novo
                this._map[id] = firstRun ? 0 : now;
                changed = true;
            }
        }
        if (changed) {
            try {
                GLib.mkdir_with_parents(CONFIG_DIR, 0o755);
                GLib.file_set_contents(KNOWN_FILE, JSON.stringify(this._map));
            } catch (e) {
                console.error(`start-menu: falha ao salvar apps conhecidos: ${e.message}`);
            }
        }
    }

    isNew(id) {
        const t = this._map[id];
        return !!t && Date.now() / 1000 - t < NEW_APP_DAYS * 86400;
    }

    // ids novos, do mais recente para o mais antigo
    newest() {
        return Object.keys(this._map)
            .filter(id => this.isNew(id))
            .sort((a, b) => this._map[b] - this._map[a]);
    }
}

// ---------------------------------------------------------------------------
// O menu

class StartMenu {
    constructor(settings, ext) {
        this._settings = settings;
        this._ext = ext;
        this._appSys = Shell.AppSystem.get_default();
        this._pinned = new PinnedStore();
        this._known = new KnownApps(this._appSys);
        this._isOpen = false;
        this._grab = null;
        this._popup = null;
        this._allAppsDirty = true;

        this._buildUi();

        this._appSys.connectObject('installed-changed', () => {
            this._known.sync();
            this._allAppsDirty = true;
            if (this._isOpen)
                this._refreshPinned();
        }, this);
        Main.overview.connectObject('showing', () => this.close(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this.close(true), this);
    }

    get isOpen() { return this._isOpen; }

    // ---- construção ------------------------------------------------------

    _buildUi() {
        // Camada transparente em tela cheia que captura cliques fora do menu
        this._overlay = new St.Widget({
            reactive: true,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        // Importante (GNOME 50): os St.Button usam Clutter.ClickGesture, e
        // devolver EVENT_STOP num ancestral cancela o gesto do botão. Por isso
        // só tratamos cliques cujo alvo é o próprio fundo, e sempre propagamos
        // os cliques dentro do menu/popup.
        this._overlay.connect('button-press-event', (_a, ev) => {
            const target = global.stage.get_event_actor(ev);
            if (this._popup?.contains(target))
                return Clutter.EVENT_PROPAGATE;
            this._closePopup();
            if (this._buttonMenuGrab)
                return Clutter.EVENT_STOP;   // _closePopup já encerrou o modo
            if (this._menu.contains(target))
                return Clutter.EVENT_PROPAGATE;
            this.close();
            return Clutter.EVENT_STOP;
        });
        this._overlay.connect('key-press-event', (_a, ev) => this._onKeyPress(ev));
        Main.layoutManager.uiGroup.add_child(this._overlay);

        this._menu = new St.BoxLayout({
            style_class: 'sm-menu',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
        });
        this._overlay.add_child(this._menu);

        // Corpo
        const body = new St.BoxLayout({
            style_class: 'sm-body',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });
        this._menu.add_child(body);

        // Busca
        this._entry = new St.Entry({
            style_class: 'sm-search',
            hint_text: 'Pesquise aplicativos, configurações e documentos',
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon({icon_name: 'system-search-symbolic', style_class: 'sm-search-icon'}),
        });
        this._entry.clutter_text.connect('text-changed', () => this._onSearchChanged());
        this._entry.clutter_text.connect('activate', () => this._activateFirstResult());
        this._entry.clutter_text.connect('key-press-event', (_a, ev) => {
            const sym = ev.get_key_symbol();
            if (sym === Clutter.KEY_Down || sym === Clutter.KEY_Tab) {
                this._focusFirstInPage();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        body.add_child(this._entry);

        // Páginas
        this._pages = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        body.add_child(this._pages);

        this._mainPage = this._buildMainPage();
        this._allPage = this._buildAllAppsPage();
        this._searchPage = this._buildSearchPage();
        for (const p of [this._mainPage, this._allPage, this._searchPage])
            this._pages.add_child(p);

        // Rodapé
        this._menu.add_child(this._buildFooter());

        this._showPage(this._mainPage);
    }

    _sectionHeader(title, buttonText, onClick, forward = true) {
        const row = new St.BoxLayout({style_class: 'sm-section-header', x_expand: true});
        row.add_child(label(title, 'sm-section-title', {x_expand: true}));
        if (buttonText) {
            const content = new St.BoxLayout({style_class: 'sm-pill-content'});
            if (!forward)
                content.add_child(new St.Icon({icon_name: 'go-previous-symbolic', style_class: 'sm-pill-icon'}));
            content.add_child(label(buttonText, 'sm-pill-label'));
            if (forward)
                content.add_child(new St.Icon({icon_name: 'go-next-symbolic', style_class: 'sm-pill-icon'}));
            const btn = new St.Button({style_class: 'sm-pill', child: content, can_focus: true});
            btn.connect('clicked', onClick);
            row.add_child(btn);
        }
        return row;
    }

    _buildMainPage() {
        const page = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });

        page.add_child(this._sectionHeader('Fixados', 'Todos', () => this._showAllApps()));

        this._pinnedGrid = new St.BoxLayout({
            style_class: 'sm-pinned-grid',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._pinnedScroll = new St.ScrollView({
            style_class: 'sm-pinned-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            child: this._pinnedGrid,
        });
        page.add_child(this._pinnedScroll);

        this._recentGrid = new St.BoxLayout({
            style_class: 'sm-recent-grid',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });
        this._recSection = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });
        this._recSection.add_child(this._buildRecHeader());
        this._recSection.add_child(this._recentGrid);
        if (this._settings.get_boolean('show-recommended')) {
            page.add_child(this._recSection);
        } else {
            // Sem Recomendado, os fixados ocupam todo o espaço
            this._pinnedScroll.y_expand = true;
        }
        return page;
    }

    // Abas "Recomendado" (apps) e "Arquivos recentes"; o "Mais" só faz
    // sentido para arquivos e abre a pasta Recentes.
    _buildRecHeader() {
        const row = new St.BoxLayout({style_class: 'sm-section-header sm-rec-header', x_expand: true});
        const tabs = new St.BoxLayout({style_class: 'sm-tabs', x_expand: true});
        const tab = (text, id) => {
            const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sm-tab-box'});
            box.add_child(new St.Label({text, style_class: 'sm-tab-label', x_align: Clutter.ActorAlign.CENTER}));
            box.add_child(new St.Widget({style_class: 'sm-tab-line', x_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({style_class: 'sm-tab', child: box, can_focus: true, toggle_mode: true});
            b.connect('clicked', () => this._setRecTab(id));
            tabs.add_child(b);
            return b;
        };
        this._tabApps = tab('Recomendado', 'apps');
        this._tabFiles = tab('Arquivos recentes', 'files');
        row.add_child(tabs);

        const content = new St.BoxLayout({style_class: 'sm-pill-content'});
        content.add_child(label('Mais', 'sm-pill-label'));
        content.add_child(new St.Icon({icon_name: 'go-next-symbolic', style_class: 'sm-pill-icon'}));
        this._moreBtn = new St.Button({style_class: 'sm-pill', child: content, can_focus: true, y_align: Clutter.ActorAlign.CENTER});
        this._moreBtn.connect('clicked', () => {
            this.close();
            launchUri('recent:///');
        });
        row.add_child(this._moreBtn);
        return row;
    }

    _setRecTab(id) {
        this._recTab = id;
        this._tabApps.checked = id === 'apps';
        this._tabFiles.checked = id === 'files';
        this._moreBtn.visible = id === 'files';
        this._refreshRecent();
    }

    _buildAllAppsPage() {
        const page = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });
        page.add_child(this._sectionHeader('Todos os aplicativos', 'Voltar', () => this._showPage(this._mainPage), false));
        this._allList = new St.BoxLayout({
            style_class: 'sm-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._allScroll = new St.ScrollView({
            style_class: 'sm-list-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
            child: this._allList,
        });
        page.add_child(this._allScroll);
        return page;
    }

    _buildSearchPage() {
        const page = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });
        this._searchList = new St.BoxLayout({
            style_class: 'sm-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        page.add_child(new St.ScrollView({
            style_class: 'sm-list-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
            child: this._searchList,
        }));
        return page;
    }

    _buildFooter() {
        const footer = new St.BoxLayout({style_class: 'sm-footer', x_expand: true});
        this._footer = footer;

        // Usuário
        const userBox = new St.BoxLayout({style_class: 'sm-user-box'});
        this._userManager = AccountsService.UserManager.get_default();
        this._user = this._userManager.get_user(GLib.get_user_name());
        this._avatar = new Avatar(this._user, {iconSize: 32, styleClass: 'sm-avatar'});
        this._userLabel = label(GLib.get_real_name() || GLib.get_user_name(), 'sm-user-name');
        const syncUser = () => {
            this._avatar.update();
            const name = this._user.is_loaded ? this._user.get_real_name() : '';
            if (name)
                this._userLabel.text = name;
        };
        this._user.connectObject('notify::is-loaded', syncUser, 'changed', syncUser, this);
        syncUser();
        userBox.add_child(this._avatar);
        if (this._settings.get_boolean('show-user-name'))
            userBox.add_child(this._userLabel);
        const userBtn = new St.Button({style_class: 'sm-footer-btn sm-user-btn', child: userBox, can_focus: true});
        userBtn.connect('clicked', () => this._showPopup(userBtn, [
            ['Configurações da conta', 'avatar-default-symbolic', () => this._spawn('gnome-control-center system users')],
            ['Bloquear', 'system-lock-screen-symbolic', () => this._system('activateLockScreen')],
            ['Encerrar sessão', 'system-log-out-symbolic', () => this._system('activateLogout')],
            ['Configurações do menu Iniciar', 'preferences-system-symbolic', () => this.openPreferences()],
        ]));
        footer.add_child(userBtn);

        footer.add_child(new St.Widget({x_expand: true}));

        // Atalhos à direita (como as "pastas" do Win11)
        const shortcut = (icon, tip, fn) => {
            const b = new St.Button({
                style_class: 'sm-footer-btn sm-icon-btn',
                child: new St.Icon({icon_name: icon, style_class: 'sm-footer-icon'}),
                can_focus: true,
                accessible_name: tip,
            });
            b.connect('clicked', fn);
            footer.add_child(b);
            return b;
        };
        if (this._settings.get_boolean('show-files-shortcut'))
            shortcut('folder-symbolic', 'Arquivos', () => this._launchId('org.gnome.Nautilus.desktop'));
        if (this._settings.get_boolean('show-settings-shortcut'))
            shortcut('emblem-system-symbolic', 'Configurações', () => this._launchId('org.gnome.Settings.desktop'));
        const powerBtn = shortcut('system-shutdown-symbolic', 'Energia', () => this._showPopup(powerBtn, [
            ['Bloquear', 'system-lock-screen-symbolic', () => this._system('activateLockScreen')],
            ['Suspender', 'media-playback-pause-symbolic', () => this._system('activateSuspend')],
            ['Encerrar sessão', 'system-log-out-symbolic', () => this._system('activateLogout')],
            ['Reiniciar', 'system-reboot-symbolic', () => this._system('activateRestart')],
            ['Desligar', 'system-shutdown-symbolic', () => this._system('activatePowerOff')],
        ]));

        return footer;
    }

    // ---- itens -----------------------------------------------------------

    _appTile(app) {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sm-tile-content'});
        box.add_child(app.create_icon_texture(32));
        box.add_child(label(app.get_name(), 'sm-tile-label', {x_align: Clutter.ActorAlign.CENTER}));
        const btn = new St.Button({
            style_class: 'sm-tile',
            child: box,
            can_focus: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
        });
        btn.connect('clicked', (_b, button) => {
            if (button === 3)
                this._showAppContext(btn, app);
            else
                this._launch(app);
        });
        return btn;
    }

    _appRow(app, big = false) {
        const box = new St.BoxLayout({style_class: big ? 'sm-row-content sm-row-big' : 'sm-row-content', x_expand: true, x_align: Clutter.ActorAlign.START});
        box.add_child(app.create_icon_texture(big ? 40 : 24));
        const texts = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, y_align: Clutter.ActorAlign.CENTER});
        texts.add_child(label(app.get_name(), 'sm-row-label'));
        if (big)
            texts.add_child(label('Aplicativo', 'sm-row-sub'));
        box.add_child(texts);
        if (this._known.isNew(app.get_id()))
            box.add_child(label('Novo', 'sm-badge'));
        const btn = new St.Button({
            style_class: 'sm-row',
            child: box,
            can_focus: true,
            x_expand: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
        });
        btn.connect('clicked', (_b, button) => {
            if (button === 3)
                this._showAppContext(btn, app);
            else
                this._launch(app);
        });
        return btn;
    }

    _recentItem(file) {
        const box = new St.BoxLayout({style_class: 'sm-recent-content', x_expand: true, x_align: Clutter.ActorAlign.START});
        box.add_child(file.app
            ? file.app.create_icon_texture(32)
            : new St.Icon({gicon: file.icon, icon_size: 32}));
        const texts = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        texts.add_child(label(file.name, 'sm-row-label'));
        texts.add_child(label(file.app ? file.sub : relativeTime(file.time), 'sm-row-sub'));
        box.add_child(texts);
        const btn = new St.Button({
            style_class: 'sm-recent',
            child: box,
            can_focus: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
        });
        if (file.app) {
            const app = file.app;
            btn.connect('clicked', (_b, button) => {
                if (button === 3)
                    this._showAppContext(btn, app);
                else
                    this._launch(app);
            });
            return btn;
        }
        btn.connect('clicked', (_b, button) => {
            if (button === 3) {
                this._showPopup(btn, [
                    ['Abrir', 'document-open-symbolic', () => { this.close(); launchUri(file.uri); }],
                    ['Abrir local do arquivo', 'folder-open-symbolic', () => {
                        this.close();
                        const parent = Gio.File.new_for_uri(file.uri).get_parent();
                        if (parent)
                            launchUri(parent.get_uri());
                    }],
                ]);
            } else {
                this.close();
                launchUri(file.uri);
            }
        });
        return btn;
    }

    // ---- conteúdo --------------------------------------------------------

    _refreshPinned() {
        this._pinnedGrid.destroy_all_children();
        const apps = this._pinned.ids.map(id => this._appSys.lookup_app(id)).filter(Boolean);
        let row = null;
        apps.forEach((app, i) => {
            if (i % this._settings.get_int('pinned-columns') === 0) {
                row = new St.BoxLayout({style_class: 'sm-pinned-row'});
                this._pinnedGrid.add_child(row);
            }
            row.add_child(this._appTile(app));
        });
        if (apps.length === 0)
            this._pinnedGrid.add_child(label('Clique com o botão direito em um aplicativo para fixá-lo aqui.', 'sm-empty'));
    }

    _getRecentFiles() {
        const bf = new GLib.BookmarkFile();
        try {
            bf.load_from_file(GLib.build_filenamev([GLib.get_user_data_dir(), 'recently-used.xbel']));
        } catch {
            return [];
        }
        const timeOf = uri => {
            try {
                return bf.get_modified_date_time(uri) ?? bf.get_visited_date_time(uri);
            } catch {
                return null;
            }
        };
        const items = bf.get_uris()
            .map(uri => ({uri, time: timeOf(uri)}))
            .sort((a, b) => (b.time?.to_unix() ?? 0) - (a.time?.to_unix() ?? 0));
        const out = [];
        for (const it of items) {
            if (out.length >= RECENT_COUNT)
                break;
            const gfile = Gio.File.new_for_uri(it.uri);
            if (it.uri.startsWith('file://') && !gfile.query_exists(null))
                continue;
            let mime = null;
            try {
                mime = bf.get_mime_type(it.uri);
            } catch {}
            let name = null;
            try {
                name = bf.get_title(it.uri);
            } catch {}
            out.push({
                uri: it.uri,
                time: it.time,
                name: name || gfile.get_basename() || it.uri,
                icon: mime ? Gio.content_type_get_icon(mime) : new Gio.ThemedIcon({name: 'text-x-generic'}),
            });
        }
        return out;
    }

    _refreshRecent() {
        this._recentGrid.destroy_all_children();
        const items = [];
        if (this._recTab === 'files') {
            items.push(...this._getRecentFiles());
        } else {
            // Recomendado: apps instalados nos últimos dias + os mais usados
            const seen = new Set();
            for (const id of this._known.newest()) {
                const app = this._appSys.lookup_app(id);
                if (app && items.length < RECENT_COUNT) {
                    items.push({app, name: app.get_name(), sub: 'Instalado recentemente', isNew: true});
                    seen.add(id);
                }
            }
            for (const app of Shell.AppUsage.get_default().get_most_used()) {
                if (items.length >= RECENT_COUNT)
                    break;
                if (!app || seen.has(app.get_id()) || this._pinned.has(app.get_id()))
                    continue;
                items.push({app, name: app.get_name(), sub: 'Usado com frequência'});
                seen.add(app.get_id());
            }
        }
        if (items.length === 0) {
            this._recentGrid.add_child(label(this._recTab === 'files'
                ? 'Os arquivos que você abrir recentemente aparecerão aqui.'
                : 'Apps instalados recentemente e os que você mais usa aparecerão aqui.', 'sm-empty'));
            return;
        }
        for (let i = 0; i < items.length; i += 2) {
            const row = new St.BoxLayout({style_class: 'sm-recent-row', x_expand: true});
            row.add_child(this._recentItem(items[i]));
            if (items[i + 1])
                row.add_child(this._recentItem(items[i + 1]));
            this._recentGrid.add_child(row);
        }
    }

    _installedApps() {
        return this._appSys.get_installed()
            .filter(info => info.should_show())
            .map(info => this._appSys.lookup_app(info.get_id()))
            .filter(Boolean)
            .sort((a, b) => a.get_name().localeCompare(b.get_name(), undefined, {sensitivity: 'base'}));
    }

    _refreshAllApps() {
        if (!this._allAppsDirty)
            return;
        this._allAppsDirty = false;
        this._allList.destroy_all_children();
        let current = null;
        for (const app of this._installedApps()) {
            let letter = app.get_name().normalize('NFD').charAt(0).toUpperCase();
            if (!/[A-Z]/.test(letter))
                letter = '#';
            if (letter !== current) {
                current = letter;
                this._allList.add_child(label(letter, 'sm-letter'));
            }
            this._allList.add_child(this._appRow(app));
        }
    }

    _onSearchChanged() {
        const text = this._entry.get_text().trim();
        this._closePopup();
        if (!text) {
            this._showPage(this._mainPage);
            return;
        }
        this._searchList.destroy_all_children();
        this._searchResults = [];

        const seen = new Set();
        const isSettingsPanel = id => /^gnome-.*-panel\.desktop$/.test(id);
        for (const group of Shell.AppSystem.search(text)) {
            for (const id of group) {
                if (seen.has(id))
                    continue;
                seen.add(id);
                const app = this._appSys.lookup_app(id);
                if (!app)
                    continue;
                const info = app.get_app_info();
                if (info && !info.should_show() && !isSettingsPanel(id))
                    continue;
                this._searchResults.push(app);
            }
        }
        this._searchResults = this._searchResults.slice(0, SEARCH_LIMIT);

        if (this._searchResults.length === 0) {
            this._searchList.add_child(label(`Nenhum resultado para "${text}"`, 'sm-empty'));
        } else {
            this._searchList.add_child(label('Melhor correspondência', 'sm-letter'));
            this._searchList.add_child(this._appRow(this._searchResults[0], true));
            if (this._searchResults.length > 1) {
                this._searchList.add_child(label('Aplicativos', 'sm-letter'));
                for (const app of this._searchResults.slice(1))
                    this._searchList.add_child(this._appRow(app));
            }
        }
        this._showPage(this._searchPage);
    }

    _activateFirstResult() {
        if (this._currentPage === this._searchPage && this._searchResults?.length)
            this._launch(this._searchResults[0]);
    }

    // ---- navegação -------------------------------------------------------

    _showPage(page) {
        this._currentPage = page;
        for (const p of [this._mainPage, this._allPage, this._searchPage])
            p.visible = p === page;
    }

    _showAllApps() {
        this._refreshAllApps();
        this._showPage(this._allPage);
        this._allScroll.vadjustment.value = 0;
    }

    _focusFirstInPage() {
        this._currentPage.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    _onKeyPress(ev) {
        const sym = ev.get_key_symbol();
        if (sym === Clutter.KEY_Escape) {
            if (this._popup)
                this._closePopup();
            else if (this._entry.get_text())
                this._entry.set_text('');
            else if (this._currentPage !== this._mainPage)
                this._showPage(this._mainPage);
            else
                this.close();
            return Clutter.EVENT_STOP;
        }

        const dirs = {
            [Clutter.KEY_Up]: St.DirectionType.UP,
            [Clutter.KEY_Down]: St.DirectionType.DOWN,
            [Clutter.KEY_Left]: St.DirectionType.LEFT,
            [Clutter.KEY_Right]: St.DirectionType.RIGHT,
            [Clutter.KEY_Tab]: St.DirectionType.TAB_FORWARD,
            [Clutter.KEY_ISO_Left_Tab]: St.DirectionType.TAB_BACKWARD,
        };
        if (sym in dirs) {
            const root = this._popup ?? this._menu;
            root.navigate_focus(global.stage.get_key_focus(), dirs[sym], sym === Clutter.KEY_Tab || sym === Clutter.KEY_ISO_Left_Tab);
            return Clutter.EVENT_STOP;
        }

        // Digitar em qualquer lugar vai para a busca
        const ch = ev.get_key_unicode();
        if (ch && ch.length === 1 && GLib.unichar_isprint(ch) && !this._popup) {
            this._entry.grab_key_focus();
            this._entry.clutter_text.insert_text(ch, this._entry.clutter_text.get_cursor_position());
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // ---- popups (menu de contexto / energia) -----------------------------

    _showAppContext(source, app) {
        const id = app.get_id();
        const favs = AppFavorites.getAppFavorites();
        const items = [['Abrir', 'media-playback-start-symbolic', () => this._launch(app)]];
        if (app.can_open_new_window?.() && app.get_state() === Shell.AppState.RUNNING)
            items.push(['Nova janela', 'window-new-symbolic', () => { this.close(); app.open_new_window(-1); }]);
        if (this._pinned.has(id)) {
            items.push(['Desafixar do Início', 'view-pin-symbolic', () => { this._pinned.remove(id); this._refreshPinned(); }]);
            if (this._pinned.ids[0] !== id)
                items.push(['Mover para o início', 'go-top-symbolic', () => { this._pinned.moveToFront(id); this._refreshPinned(); }]);
        } else {
            items.push(['Fixar no Início', 'view-pin-symbolic', () => { this._pinned.add(id); this._refreshPinned(); }]);
        }
        if (favs.isFavorite(id))
            items.push(['Desafixar da barra de tarefas', 'list-remove-symbolic', () => favs.removeFavorite(id)]);
        else
            items.push(['Fixar na barra de tarefas', 'list-add-symbolic', () => favs.addFavorite(id)]);
        this._showPopup(source, items);
    }

    _showPopup(source, items) {
        // troca de popup: não encerra o modo "menu do botão"
        this._switchingPopup = true;
        this._closePopup();
        this._switchingPopup = false;
        const popup = new St.BoxLayout({
            style_class: 'sm-popup',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
        });
        for (const item of items) {
            if (!item) {
                popup.add_child(new St.Widget({style_class: 'sm-popup-separator', x_expand: true}));
                continue;
            }
            const [text, icon, fn] = item;
            const content = new St.BoxLayout({style_class: 'sm-popup-content', x_expand: true, x_align: Clutter.ActorAlign.START});
            content.add_child(new St.Icon({icon_name: icon, style_class: 'sm-popup-icon'}));
            content.add_child(label(text, 'sm-popup-label'));
            const b = new St.Button({style_class: 'sm-popup-item', child: content, can_focus: true, x_expand: true});
            b.connect('clicked', () => {
                if (item[3] === 'submenu') {
                    fn();
                    return;
                }
                this._closePopup();
                fn();
            });
            popup.add_child(b);
        }
        this._overlay.add_child(popup);
        this._popup = popup;

        // Posiciona perto do ponteiro, sem sair do menu/monitor
        const [px, py] = global.get_pointer();
        const [, pw] = popup.get_preferred_width(-1);
        const [, ph] = popup.get_preferred_height(pw);
        const mon = Main.layoutManager.monitors[this._monitorIndex] ?? Main.layoutManager.primaryMonitor;
        let x = Math.min(px, mon.x + mon.width - pw - 4);
        let y = py + ph > mon.y + mon.height - 4 ? py - ph : py;
        // Para os botões do rodapé, abre acima do botão
        const [sx, sy] = source.get_transformed_position();
        if (this._buttonMenuGrab) {
            // menu do botão Iniciar: centralizado no botão, do lado de dentro da barra
            const [sw, sh] = source.get_transformed_size();
            x = sx + sw / 2 - pw / 2;
            y = sy > mon.y + mon.height / 2 ? sy - ph - 8 : sy + sh + 8;
            x = Math.min(x, mon.x + mon.width - pw - 8);
        } else if (source.has_style_class_name('sm-footer-btn')) {
            const [sw] = source.get_transformed_size();
            x = source.has_style_class_name('sm-user-btn') ? sx : sx + sw - pw;
            y = sy - ph - 6;
        }
        popup.set_position(Math.max(mon.x + 4, Math.round(x)), Math.max(mon.y + 4, Math.round(y)));
        popup.opacity = 0;
        popup.ease({opacity: 255, duration: 100, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        popup.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    _closePopup() {
        if (this._popup) {
            this._popup.destroy();
            this._popup = null;
        }
        if (this._buttonMenuGrab && !this._switchingPopup)
            this._endButtonMenu();
    }

    // ---- menu do clique direito no botão Iniciar (como o Win+X) ----------

    showButtonMenu(source) {
        this.close(true);
        this._applyStyle();
        this._monitorIndex = Main.layoutManager.findIndexForActor(source);
        this._menu.hide();
        this._overlay.set_position(0, 0);
        this._overlay.set_size(global.stage.width, global.stage.height);
        Main.layoutManager.uiGroup.set_child_above_sibling(this._overlay, null);
        this._overlay.show();
        this._buttonMenuGrab = Main.pushModal(this._overlay, {actionMode: Shell.ActionMode.POPUP});
        this._buttonMenuSource = source;
        this._showPopup(source, this._buttonMenuItems());
    }

    _endButtonMenu() {
        const grab = this._buttonMenuGrab;
        this._buttonMenuGrab = null;
        this._buttonMenuSource = null;
        Main.popModal(grab);
        this._overlay.hide();
        this._menu.show();
    }

    // troca o conteúdo do popup sem sair do modo (ex.: "Desligar ou sair")
    _replaceButtonMenu(items) {
        this._switchingPopup = true;
        this._closePopup();
        this._switchingPopup = false;
        this._showPopup(this._buttonMenuSource, items);
    }

    _firstApp(ids) {
        for (const id of ids) {
            const app = this._appSys.lookup_app(id);
            if (app)
                return app;
        }
        return null;
    }

    _buttonMenuItems() {
        const items = [];
        const add = (text, icon, fn) => items.push([text, icon, fn]);
        const app = (text, icon, ids) => {
            const a = this._firstApp(ids);
            if (a)
                add(text, icon, () => a.activate());
        };

        add('Aplicativos instalados', 'view-app-grid-symbolic', () => this._spawn('gnome-control-center applications'));
        app('Gerenciador de tarefas', 'utilities-system-monitor-symbolic',
            ['org.gnome.SystemMonitor.desktop', 'gnome-system-monitor.desktop',
                'gnome-system-monitor_gnome-system-monitor.desktop', 'io.missioncenter.MissionCenter.desktop']);
        app('Configurações', 'emblem-system-symbolic', ['org.gnome.Settings.desktop']);
        app('Terminal', 'utilities-terminal-symbolic',
            ['org.gnome.Ptyxis.desktop', 'org.gnome.Terminal.desktop', 'org.gnome.Console.desktop']);
        app('Arquivos', 'folder-symbolic', ['org.gnome.Nautilus.desktop']);
        items.push(null);
        add('Pesquisar', 'system-search-symbolic', () => this.open(this._monitorIndex));
        add('Executar…', 'system-run-symbolic', () => Main.openRunDialog());
        items.push(null);
        items.push(['Desligar ou sair', 'system-shutdown-symbolic', () => {}, 'submenu']);
        add('Área de trabalho', 'user-desktop-symbolic', () => this._toggleDesktop());
        items.push(null);
        add('Configurações do menu Iniciar', 'preferences-system-symbolic', () => this.openPreferences());
        const taskbar = Main.extensionManager.lookup('taskbar@local');
        if (taskbar?.state === 1 /* ACTIVE */ && taskbar.stateObj?.openPreferences)
            add('Configurações da barra de tarefas', 'preferences-desktop-display-symbolic', () => taskbar.stateObj.openPreferences());

        // "Desligar ou sair" abre o segundo nível no mesmo lugar
        const power = items.find(i => i?.[3] === 'submenu');
        power[2] = () => this._replaceButtonMenu([
            ['Bloquear', 'system-lock-screen-symbolic', () => this._system('activateLockScreen')],
            ['Encerrar sessão', 'system-log-out-symbolic', () => this._system('activateLogout')],
            null,
            ['Suspender', 'media-playback-pause-symbolic', () => this._system('activateSuspend')],
            ['Reiniciar', 'system-reboot-symbolic', () => this._system('activateRestart')],
            ['Desligar', 'system-shutdown-symbolic', () => this._system('activatePowerOff')],
        ]);
        return items;
    }

    _toggleDesktop() {
        const ws = global.workspace_manager.get_active_workspace();
        const wins = ws.list_windows().filter(w => !w.skip_taskbar && w.get_window_type() === Meta.WindowType.NORMAL);
        if (wins.some(w => !w.minimized)) {
            this._desktopShown = wins.filter(w => !w.minimized);
            this._desktopShown.forEach(w => w.minimize());
        } else {
            (this._desktopShown ?? []).forEach(w => w.unminimize?.());
            this._desktopShown = null;
        }
    }

    // ---- aparência -------------------------------------------------------

    _applyStyle() {
        const theme = resolveTheme(this._settings.get_string('theme'));
        const blue = this._settings.get_string('accent') === 'blue';
        this._overlay.style_class = `sm-overlay sm-${theme}${blue ? ' sm-accent-blue' : ''}`;

        const [r, g, b] = THEME_BG[theme];
        const alpha = this._settings.get_int('opacity') / 100;
        const radius = this._settings.get_int('corner-radius');
        const cols = this._settings.get_int('pinned-columns');
        const rows = this._settings.get_int('pinned-rows');
        this._menuWidth = cols * TILE_WIDTH + MENU_SIDE_SPACE;
        this._menu.style = `background-color: rgba(${r}, ${g}, ${b}, ${alpha}); border-radius: ${radius}px;`;
        this._footer.style = `border-radius: 0 0 ${radius}px ${radius}px;`;
        if (!this._pinnedScroll.y_expand)
            this._pinnedScroll.style = `height: ${rows * TILE_ROW_HEIGHT}px;`;
    }

    openPreferences() {
        this.close();
        try {
            this._ext.openPreferences();
        } catch (e) {
            Main.notifyError('Não foi possível abrir as configurações', e.message);
        }
    }

    // ---- ações -----------------------------------------------------------

    _launch(app) {
        this.close();
        app.activate();
    }

    _launchId(id) {
        const app = this._appSys.lookup_app(id);
        if (app)
            this._launch(app);
    }

    // Ações de energia abrem o diálogo de confirmação do GNOME: o menu
    // precisa fechar (e soltar o modal) antes, senão fica por cima dele.
    _system(action) {
        this.close(true);
        if (this._buttonMenuGrab)
            this._endButtonMenu();
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            SystemActions.getDefault()[action]();
            return GLib.SOURCE_REMOVE;
        });
    }

    _spawn(cmd) {
        this.close();
        try {
            GLib.spawn_command_line_async(cmd);
        } catch (e) {
            Main.notifyError('Erro', e.message);
        }
    }

    // ---- abrir / fechar --------------------------------------------------

    toggle(monitorIndex, anchor = null) {
        if (this._isOpen)
            this.close();
        else
            this.open(monitorIndex, anchor);
    }

    // Botão Iniciar visível no monitor (o da barra principal ou um espelho)
    _findAnchor(monitorIndex) {
        const btn = this._ext._button;
        if (btn?.mapped && Main.layoutManager.findIndexForActor(btn) === monitorIndex)
            return btn;
        let found = null;
        const walk = a => {
            if (found || !a.visible)
                return;
            if (a.has_style_class_name?.('tb-start-mirror') && a.mapped &&
                Main.layoutManager.findIndexForActor(a) === monitorIndex)
                found = a;
            else
                a.get_children().forEach(walk);
        };
        walk(Main.layoutManager.uiGroup);
        return found;
    }

    // Barra de tarefas (taskbar@local) que contém o botão, se houver
    _barOf(anchor) {
        for (let a = anchor; a; a = a.get_parent()) {
            if (a.tbSide)
                return a;
        }
        return null;
    }

    open(monitorIndex = global.display.get_current_monitor(), anchor = null) {
        if (this._isOpen)
            return;
        if (Main.overview.visible)
            Main.overview.hide();

        this._monitorIndex = monitorIndex;
        const monitor = Main.layoutManager.monitors[monitorIndex] ?? Main.layoutManager.primaryMonitor;
        const work = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;

        // Conteúdo e aparência atualizados
        this._applyStyle();
        const GAP = this._settings.get_int('gap');
        const animate = this._settings.get_boolean('animations');
        this._entry.set_text('');
        this._refreshPinned();
        this._known.sync();
        this._setRecTab(this._settings.get_string('recommended-mode') === 'files' ? 'files' : 'apps');
        this._showPage(this._mainPage);
        this._pinnedScroll.vadjustment.value = 0;

        // Overlay cobre todo o palco
        this._overlay.set_position(0, 0);
        this._overlay.set_size(global.stage.width, global.stage.height);
        Main.layoutManager.uiGroup.set_child_above_sibling(this._overlay, null);

        // Geometria: centralizado na horizontal, colado acima da barra
        const w = this._menuWidth * scale;
        const h = Math.min(MENU_HEIGHT * scale, work.height - 2 * GAP * scale);
        this._menu.set_size(w, h);
        // Centralizado no monitor (Windows 11); se o botão Iniciar estiver
        // longe do centro (barra alinhada à esquerda), abre junto dele.
        let x = monitor.x + Math.round((monitor.width - w) / 2);
        anchor ??= this._findAnchor(monitor.index);
        if (anchor) {
            const [ax] = anchor.get_transformed_position();
            const [aw] = anchor.get_transformed_size();
            const center = ax + aw / 2;
            if (Math.abs(center - (monitor.x + monitor.width / 2)) > w / 2) {
                const margin = GAP * scale;
                x = Math.round(Math.max(monitor.x + margin,
                    Math.min(ax, monitor.x + monitor.width - w - margin)));
            }
        }

        const monBottom = monitor.y + monitor.height;
        const workBottom = work.y + work.height;
        let y, fromTop = false, slide = 'up';
        // Barra do taskbar@local: abre colado nela, do lado de dentro da tela
        // (ela pode estar em qualquer borda e flutuar longe dela).
        const bar = this._barOf(anchor);
        if (bar) {
            const gap = GAP * scale;
            const [bx, by] = bar.get_transformed_position();
            const [bw, bh] = bar.get_transformed_size();
            const clampY = v => Math.round(Math.max(monitor.y + gap, Math.min(v, monBottom - h - gap)));
            const [, ay] = anchor.get_transformed_position();
            switch (bar.tbSide) {
            case 'top':
                y = by + bh + gap;
                slide = 'down';
                break;
            case 'left':
                x = Math.round(bx + bw + gap);
                y = clampY(ay - gap);
                slide = 'right';
                break;
            case 'right':
                x = Math.round(bx - w - gap);
                y = clampY(ay - gap);
                slide = 'left';
                break;
            default:
                y = by - h - gap;
            }
        } else if (workBottom < monBottom - 1) {
            y = workBottom - h - GAP * scale;               // barra embaixo
        } else if (work.y > monitor.y + 1) {
            y = work.y + GAP * scale;                       // barra em cima
            fromTop = true;
        } else {
            y = monBottom - h - (FALLBACK_PANEL + GAP) * scale;  // barra oculta
        }
        if (fromTop)
            slide = 'down';
        this._menu.set_position(x, Math.round(y));

        this._overlay.show();
        this._grab = Main.pushModal(this._overlay, {actionMode: Shell.ActionMode.POPUP});
        this._isOpen = true;
        this._entry.grab_key_focus();

        // Animação estilo Win11: sobe deslizando e aparece
        this._menu.remove_all_transitions();
        this._menu.translation_x = 0;
        if (!animate) {
            this._menu.opacity = 255;
            this._menu.translation_y = 0;
            return;
        }
        this._menu.opacity = 0;
        const [tx, ty] = {up: [0, 40], down: [0, -40], right: [-40, 0], left: [40, 0]}[slide];
        this._menu.translation_x = tx * scale;
        this._menu.translation_y = ty * scale;
        this._menu.ease({
            opacity: 255,
            translation_x: 0,
            translation_y: 0,
            duration: 220,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    close(immediate = false) {
        if (!this._isOpen)
            return;
        this._isOpen = false;
        this._closePopup();
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._menu.remove_all_transitions();
        if (immediate || !this._settings.get_boolean('animations')) {
            this._overlay.hide();
            return;
        }
        this._menu.ease({
            opacity: 0,
            translation_y: 24 * St.ThemeContext.get_for_stage(global.stage).scale_factor,
            duration: 140,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (!this._isOpen)
                    this._overlay.hide();
            },
        });
    }

    destroy() {
        this.close(true);
        this._appSys.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._user?.disconnectObject(this);
        this._overlay.destroy();
    }
}

// ---------------------------------------------------------------------------
// Botão na barra

const StartButton = GObject.registerClass(
class StartButton extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'Iniciar', true);
        this._ext = ext;
        this.add_style_class_name('sm-start-button');
        this._icon = new St.Icon({style_class: 'system-status-icon sm-start-icon'});
        this.add_child(this._icon);
        this.updateIcon();
    }

    updateIcon() {
        const s = this._ext.getSettings();
        const choice = s.get_string('icon');
        let gicon = null;
        if (choice === 'custom' && s.get_string('custom-icon')) {
            gicon = Gio.FileIcon.new(Gio.File.new_for_path(s.get_string('custom-icon')));
        } else {
            const spec = BUTTON_ICONS[choice] ?? BUTTON_ICONS.squares;
            gicon = spec.startsWith('file:')
                ? Gio.FileIcon.new(Gio.File.new_for_path(`${this._ext.path}/icons/${spec.slice(5)}`))
                : new Gio.ThemedIcon({name: spec});
        }
        this._icon.gicon = gicon;
        const color = s.get_string('icon-color');
        this._icon.style_class = `system-status-icon sm-start-icon sm-icon-${color}`;
        // ícones próprios (não simbólicos) mantêm as cores originais
        this._icon.style = `icon-size: ${s.get_int('icon-size')}px;`;
    }

    vfunc_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) {
            if (type === Clutter.EventType.BUTTON_PRESS && event.get_button() === 3)
                this._ext.startMenu?.showButtonMenu(this);
            else
                this._ext.startMenu?.toggle(Main.layoutManager.findIndexForActor(this), this);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
});

// ---------------------------------------------------------------------------
// Tecla Super

class SuperKey {
    constructor(handler) {
        this._handler = handler;
        this._defaultId = 0;
        if (Main.layoutManager._startingUp)
            Main.layoutManager.connectObject('startup-complete', () => this._enable(), this);
        else
            this._enable();
    }

    _enable() {
        Main.layoutManager.disconnectObject(this);
        this._defaultId = GObject.signal_handler_find(global.display, {signalId: 'overlay-key'});
        if (this._defaultId)
            GObject.signal_handler_block(global.display, this._defaultId);
        Main.wm.allowKeybinding('overlay-key', Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP);
        global.display.connectObject('overlay-key', () => this._handler(), this);
    }

    destroy() {
        Main.layoutManager.disconnectObject(this);
        global.display.disconnectObject(this);
        if (this._defaultId)
            GObject.signal_handler_unblock(global.display, this._defaultId);
        Main.wm.allowKeybinding('overlay-key', Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW);
    }
}

// ---------------------------------------------------------------------------

export default class StartMenuExtension extends Extension {
    get startMenu() { return this._menu; }

    enable() {
        this._settings = this.getSettings();
        this._buildMenu();
        this._syncButton();
        this._syncSuperKey();

        const buttonKeys = ['icon', 'custom-icon', 'icon-color', 'icon-size'];
        this._settings.connectObject('changed', (_s, key) => {
            if (buttonKeys.includes(key))
                this._button?.updateIcon();
            else if (key === 'show-button')
                this._syncButton();
            else if (key === 'super-key')
                this._syncSuperKey();
            else if (!['theme', 'accent', 'opacity', 'corner-radius', 'gap', 'animations'].includes(key))
                this._buildMenu();   // mudanças de estrutura: reconstrói (aparência é aplicada ao abrir)
        }, this);
    }

    _buildMenu() {
        this._menu?.destroy();
        this._menu = new StartMenu(this._settings, this);
    }

    _syncButton() {
        const want = this._settings.get_boolean('show-button');
        if (want && !this._button) {
            this._button = new StartButton(this);
            Main.panel.addToStatusArea('start-menu', this._button, 0, 'left');
        } else if (!want && this._button) {
            this._button.destroy();
            this._button = null;
        }
    }

    _syncSuperKey() {
        const want = this._settings.get_boolean('super-key');
        if (want && !this._superKey) {
            this._superKey = new SuperKey(() => {
                if (Main.overview.visible)
                    Main.overview.hide();
                this._menu.toggle();
            });
        } else if (!want && this._superKey) {
            this._superKey.destroy();
            this._superKey = null;
        }
    }

    disable() {
        this._settings?.disconnectObject(this);
        this._settings = null;
        this._superKey?.destroy();
        this._superKey = null;
        this._button?.destroy();
        this._button = null;
        this._menu?.destroy();
        this._menu = null;
    }
}
