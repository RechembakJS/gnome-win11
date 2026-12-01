// Pesquisa com IA (estilo Windows 11) para GNOME Shell 50.
//
// Põe a caixa "Pesquisar" no slot `searchSlot` de cada barra de
// taskbar@local (ou, sem ela, um botão na barra superior do GNOME). O painel
// pesquisa apps, configurações, arquivos e calculadora sem rede; a IA só é
// chamada quando o usuário pede (Tab, Ctrl+Enter, linha "Perguntar à IA" ou
// o chat).

import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {AiClient} from './lib/ai.js';
import {LocalSearch} from './localSearch.js';
import {SearchPanel} from './panel.js';

const TASKBAR_UUID = 'taskbar@local';

// Caixa (ou ícone) de pesquisa numa barra
class BarButton {
    constructor(ext, bar) {
        this._ext = ext;
        this.bar = bar;
        const style = ext.settings.get_string('bar-style');
        const vertical = bar.vertical;
        const asBox = style === 'box' && !vertical;

        const content = new St.BoxLayout({style_class: 'sr-bar-content', y_align: Clutter.ActorAlign.CENTER,
            x_align: asBox ? Clutter.ActorAlign.START : Clutter.ActorAlign.CENTER, x_expand: true});
        content.add_child(new St.Icon({icon_name: 'system-search-symbolic', style_class: 'sr-bar-icon'}));
        if (asBox)
            content.add_child(new St.Label({text: 'Pesquisar', style_class: 'sr-bar-label', y_align: Clutter.ActorAlign.CENTER}));

        this.actor = new St.Button({
            style_class: asBox ? 'sr-bar-button sr-bar-box' : 'sr-bar-button sr-bar-icon-only',
            child: content,
            accessible_name: 'Pesquisar',
            can_focus: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
        });
        const tb = bar.taskbar;
        if (asBox) {
            const h = tb.settings.get_int('bar-height') - 16;
            this.actor.style = `width: ${ext.settings.get_int('box-width')}px; height: ${Math.max(24, h)}px;`;
        } else {
            this.actor.style = tb.buttonStyle();
        }
        this.actor.connect('clicked', (_b, button) => {
            if (button === 3)
                ext.showButtonMenu(this.actor, bar);
            else
                ext.panel.toggle({tab: 'search', anchor: this.actor, bar});
        });
        this.actor.connect('destroy', () => ext.buttons.delete(this));
        ext.buttons.add(this);
    }
}

export default class SearchExtension extends Extension {
    enable() {
        this.settings = this.getSettings();
        this._iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this.buttons = new Set();
        this.ai = new AiClient({timeout: this.settings.get_int('ai-timeout')});
        this.localSearch = new LocalSearch();
        this.panel = new SearchPanel(this);
        this._busy = () => this.panel.isOpen;
        this.panel.connect('open-changed', () => this._syncBarsAutoHide());

        this._attach();
        this._applyTheme();

        this.settings.connectObject('changed', (_s, key) => {
            if (['bar-style', 'box-width'].includes(key))
                this._rebuildButtons();
            else if (['theme', 'accent'].includes(key))
                this._applyTheme();
            else if (['search-shortcut', 'chat-shortcut'].includes(key))
                this._bindKeys();
            else if (key === 'ai-timeout')
                this.ai.timeout = this.settings.get_int('ai-timeout');
        }, this);
        this._iface.connectObject('changed::color-scheme', () => this._applyTheme(), this);
        Main.extensionManager.connectObject('extension-state-changed', (_m, e) => {
            if (e.uuid !== TASKBAR_UUID)
                return;
            // espera a barra terminar de montar/desmontar
            if (this._reattachId)
                GLib.source_remove(this._reattachId);
            this._reattachId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._reattachId = 0;
                this._attach();
                this._applyTheme();
                return GLib.SOURCE_REMOVE;
            });
        }, this);
        Main.overview.connectObject('showing', () => this.panel.close(), this);
        this._bindKeys();
    }

    disable() {
        if (this._reattachId)
            GLib.source_remove(this._reattachId);
        this._reattachId = 0;
        this._unbindKeys();
        this._detach();
        this.settings.disconnectObject(this);
        this._iface.disconnectObject(this);
        Main.extensionManager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this.panel.destroy();
        this.panel = null;
        this.localSearch.destroy();
        this.localSearch = null;
        this.ai.destroy();
        this.ai = null;
        this.settings = null;
        this._iface = null;
        this.buttons = null;
    }

    // ---- barra -----------------------------------------------------------

    get taskbar() {
        const e = Main.extensionManager.lookup(TASKBAR_UUID);
        return e?.state === 1 /* ACTIVE */ ? e.stateObj?.taskbar ?? null : null;
    }

    _attach() {
        this._detach();
        const tb = this.taskbar;
        if (tb?.addSlotClient) {
            this._taskbar = tb;
            this._unregister = tb.addSlotClient(bar => this._addToBar(bar));
            tb.busyChecks.add(this._busy);
            tb.settings.connectObject('changed', (_s, key) => {
                if (['theme', 'accent'].includes(key))
                    this._applyTheme();
            }, this);
        } else if (tb) {
            // barra de tarefas antiga (sem o slot): o código novo dela só carrega
            // depois de sair e entrar; até lá não põe nada
            console.log('search@local: a barra de tarefas ainda não tem o slot de pesquisa (saia e entre na sessão)');
        } else if (this.settings.get_string('bar-style') !== 'hidden') {
            // sem a barra de tarefas: botão na barra superior do GNOME
            const btn = new PanelMenu.Button(0.5, 'search@local', true);
            btn.add_child(new St.Icon({icon_name: 'system-search-symbolic', style_class: 'system-status-icon'}));
            btn.connect('button-press-event', () => {
                this.panel.toggle({tab: 'search', anchor: btn});
                return Clutter.EVENT_PROPAGATE;
            });
            Main.panel.addToStatusArea('search@local', btn, 1, 'left');
            this._panelButton = btn;
        }
    }

    _detach() {
        this._unregister?.();
        this._unregister = null;
        if (this._taskbar) {
            this._taskbar.busyChecks?.delete(this._busy);
            this._taskbar.settings.disconnectObject(this);
            this._taskbar = null;
        }
        for (const b of [...this.buttons])
            b.actor.destroy();
        this._panelButton?.destroy();
        this._panelButton = null;
    }

    _addToBar(bar) {
        if (!bar.searchSlot || this.settings.get_string('bar-style') === 'hidden')
            return;
        bar.searchSlot.add_child(new BarButton(this, bar).actor);
    }

    _rebuildButtons() {
        this.panel.close();
        if (!this._taskbar) {
            this._attach();
            return;
        }
        for (const b of [...this.buttons])
            b.actor.destroy();
        this._taskbar.bars.forEach(bar => this._addToBar(bar));
    }

    _syncBarsAutoHide() {
        this._taskbar?.bars.forEach(b => b.syncAutoHide());
    }

    showButtonMenu(actor, bar) {
        const tb = this._taskbar;
        const items = [
            ['Abrir o chat', 'user-available-symbolic', () => this.panel.open({tab: 'chat', anchor: actor, bar})],
            ['Configurações da pesquisa', 'emblem-system-symbolic', () => this.openPreferences()],
        ];
        if (tb?.layer)
            tb.layer.showMenu(actor, items);
        else
            items[0][2]();
    }

    // barra principal (para os atalhos)
    _primaryTarget() {
        const bar = this._taskbar?.primaryBar ?? null;
        const btn = [...this.buttons].find(b => b.bar === bar)?.actor ?? null;
        return {bar, anchor: btn ?? this._panelButton ?? null};
    }

    // ---- tema ------------------------------------------------------------

    _applyTheme() {
        if (!this.panel)
            return;
        const info = this._taskbar?.themeInfo ?? null;
        const t = this.settings.get_string('theme');
        let theme;
        if (t === 'light' || t === 'dark')
            theme = t;
        else if (t === 'taskbar' && info)
            theme = info.theme;
        else
            theme = this._iface.get_string('color-scheme') === 'prefer-dark' ? 'dark' : 'light';
        const a = this.settings.get_string('accent');
        const blue = a === 'blue' || (a === 'taskbar' && !!info?.blue);
        this.theme = theme;
        this.panel.setTheme(`sr-${theme}${blue ? ' sr-accent-blue' : ''}`);
    }

    // ---- atalhos ---------------------------------------------------------

    _bindKeys() {
        this._unbindKeys();
        const add = (key, tab) => {
            if (!this.settings.get_strv(key).filter(Boolean).length)
                return;
            Main.wm.addKeybinding(key, this.settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
                () => {
                    if (Main.overview.visible)
                        Main.overview.hide();
                    this.panel.toggle({tab, ...this._primaryTarget()});
                });
            this._keys.push(key);
        };
        this._keys = [];
        add('search-shortcut', 'search');
        add('chat-shortcut', 'chat');
    }

    _unbindKeys() {
        for (const k of this._keys ?? [])
            Main.wm.removeKeybinding(k);
        this._keys = [];
    }
}
