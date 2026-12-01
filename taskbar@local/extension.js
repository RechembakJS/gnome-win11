// Barra de tarefas (estilo Windows 11) para GNOME Shell 50
//
// Uma barra por monitor, em qualquer borda (embaixo, em cima, à esquerda ou à
// direita), colada ou flutuante, reservando espaço (strut). Na barra
// principal entram os itens da barra superior do GNOME (botão Iniciar do
// start-menu@local, relógio, status, bandeja), que fica oculta enquanto a
// extensão estiver ativa. Ao desativar, tudo volta para o lugar original.

import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {WeatherService, summaryFor} from './weather.js';
import {TrayContrast} from './trayContrast.js';

const START_UUID = 'start-menu@local';
const START_ROLE = 'start-menu';
// Itens da barra superior que viram "ícones de status" (o resto vai para a bandeja)
const STATUS_ROLES = ['screenRecording', 'screenSharing', 'dwellClick', 'a11y', 'keyboard', 'quickSettings'];
const SKIP_ROLES = ['activities'];   // ficam na barra superior oculta

const THEME_BG = {dark: [36, 36, 38], light: [243, 243, 243]};
const AUTOHIDE_SLIVER = 2;          // px visíveis com a barra oculta
const PREVIEW_W = 220;              // tamanho máximo da miniatura (px lógicos)
const PREVIEW_H = 124;

function resolveTheme(setting, iface) {
    if (setting === 'light' || setting === 'dark')
        return setting;
    return iface.get_string('color-scheme') === 'prefer-dark' ? 'dark' : 'light';
}

function label(text, style_class, extra = {}) {
    const l = new St.Label({text, style_class, y_align: Clutter.ActorAlign.CENTER, ...extra});
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

function scaleFactor() {
    return St.ThemeContext.get_for_stage(global.stage).scale_factor;
}

function now() {
    return global.get_current_time() || GLib.get_monotonic_time() / 1000;
}

const SIDES = {
    bottom: St.Side.BOTTOM,
    top: St.Side.TOP,
    left: St.Side.LEFT,
    right: St.Side.RIGHT,
};

function barOf(actor) {
    for (let a = actor; a; a = a.get_parent()) {
        if (a instanceof TaskbarBar)
            return a;
    }
    return null;
}

// Posição de um popup de tamanho pw×ph junto da barra, do lado de dentro da
// tela, alinhado ao retângulo de origem [x, y, w, h].
function popupPosition(bar, src, pw, ph) {
    const gap = 8 * scaleFactor();
    const mon = Main.layoutManager.monitors[bar?.monitorIndex] ?? Main.layoutManager.primaryMonitor;
    const [sx, sy, sw, sh] = src;
    const [bx, by] = bar ? bar.get_transformed_position() : [sx, sy];
    const [bw, bh] = bar ? bar.get_transformed_size() : [sw, sh];
    const clampX = x => Math.max(mon.x + gap, Math.min(x, mon.x + mon.width - pw - gap));
    const clampY = y => Math.max(mon.y + gap, Math.min(y, mon.y + mon.height - ph - gap));
    let x, y;
    switch (bar?.side ?? 'bottom') {
    case 'top':
        x = clampX(sx + sw / 2 - pw / 2);
        y = by + bh + gap;
        break;
    case 'left':
        x = bx + bw + gap;
        y = clampY(sy + sh / 2 - ph / 2);
        break;
    case 'right':
        x = bx - pw - gap;
        y = clampY(sy + sh / 2 - ph / 2);
        break;
    default:
        x = clampX(sx + sw / 2 - pw / 2);
        y = by - ph - gap;
    }
    return [Math.round(x), Math.round(Math.max(mon.y + gap, y))];
}

// ---------------------------------------------------------------------------
// Camada de popups: menu de contexto (modal) e prévia de janelas (não modal).
// Leva as classes de tema, como o _overlay do menu Iniciar.

class PopupLayer {
    constructor(taskbar) {
        this._tb = taskbar;
        this._menu = null;
        this._grab = null;
        this.preview = null;
        this.actor = new St.Widget({
            reactive: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        // GNOME 50: não devolver EVENT_STOP para cliques dentro do popup,
        // senão o Clutter.ClickGesture dos St.Button filhos é cancelado.
        this.actor.connect('button-press-event', (_a, ev) => {
            if (!this._menu)
                return Clutter.EVENT_PROPAGATE;
            const target = global.stage.get_event_actor(ev);
            if (this._menu.contains(target))
                return Clutter.EVENT_PROPAGATE;
            this.closeMenu();
            return Clutter.EVENT_STOP;
        });
        this.actor.connect('key-press-event', (_a, ev) => this._onKeyPress(ev));
        Main.layoutManager.uiGroup.add_child(this.actor);
    }

    get menuOpen() { return this._menu !== null; }

    raise() {
        Main.layoutManager.uiGroup.set_child_above_sibling(this.actor, null);
    }

    setTheme(classes) {
        this.actor.style_class = `tb-layer ${classes}`;
    }

    // items: [[texto, ícone (nome ou Gio.Icon), função], ...]; null = separador.
    // Abre junto da barra, alinhado a `source` ou, se `point` = [x, y], ao ponto.
    showMenu(source, items, point = null) {
        this.closeMenu();
        this._tb.hidePreview(true);
        const popup = new St.BoxLayout({
            style_class: 'tb-popup',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
        });
        for (const item of items) {
            if (!item) {
                popup.add_child(new St.Widget({style_class: 'tb-popup-separator', x_expand: true}));
                continue;
            }
            const [text, icon, fn] = item;
            const content = new St.BoxLayout({style_class: 'tb-popup-content', x_expand: true, x_align: Clutter.ActorAlign.START});
            content.add_child(new St.Icon({
                ...(typeof icon === 'string' ? {icon_name: icon} : {gicon: icon}),
                style_class: 'tb-popup-icon',
            }));
            content.add_child(label(text, 'tb-popup-label'));
            const b = new St.Button({style_class: 'tb-popup-item', child: content, can_focus: true, x_expand: true});
            b.connect('clicked', () => {
                this.closeMenu();
                fn();
            });
            popup.add_child(b);
        }
        this._present(popup, source, point);
    }

    // Painel com conteúdo próprio (ex.: clima), com o mesmo comportamento do menu
    showPanel(source, content, extraClass = '') {
        this.closeMenu();
        this._tb.hidePreview(true);
        const popup = new St.BoxLayout({
            style_class: `tb-popup tb-panel ${extraClass}`,
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
        });
        popup.add_child(content);
        this._present(popup, source, null);
        return popup;
    }

    _present(popup, source, point) {
        this.actor.add_child(popup);
        this._menu = popup;

        // Do lado de dentro da barra, centralizado no item que abriu
        const [, pw] = popup.get_preferred_width(-1);
        const [, ph] = popup.get_preferred_height(pw);
        const src = point
            ? [point[0], point[1], 0, 0]
            : [...source.get_transformed_position(), ...source.get_transformed_size()];
        popup.set_position(...popupPosition(barOf(source), src, pw, ph));
        this._slide = barOf(source)?.side ?? 'bottom';

        this.actor.set_position(0, 0);
        this.actor.set_size(global.stage.width, global.stage.height);
        this.actor.reactive = true;
        this.raise();
        this._grab = Main.pushModal(this.actor, {actionMode: Shell.ActionMode.POPUP});
        popup.opacity = 0;
        const d = {bottom: [0, 6], top: [0, -6], left: [-6, 0], right: [6, 0]}[this._slide];
        [popup.translation_x, popup.translation_y] = d;
        popup.ease({opacity: 255, translation_x: 0, translation_y: 0, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        popup.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    closeMenu() {
        if (!this._menu)
            return;
        this._menu.destroy();
        this._menu = null;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this.actor.reactive = false;
        this.actor.set_size(-1, -1);
    }

    _onKeyPress(ev) {
        if (!this._menu)
            return Clutter.EVENT_PROPAGATE;
        const sym = ev.get_key_symbol();
        if (sym === Clutter.KEY_Escape) {
            this.closeMenu();
            return Clutter.EVENT_STOP;
        }
        const dirs = {
            [Clutter.KEY_Up]: St.DirectionType.UP,
            [Clutter.KEY_Down]: St.DirectionType.DOWN,
            [Clutter.KEY_Tab]: St.DirectionType.TAB_FORWARD,
            [Clutter.KEY_ISO_Left_Tab]: St.DirectionType.TAB_BACKWARD,
        };
        if (sym in dirs) {
            this._menu.navigate_focus(global.stage.get_key_focus(), dirs[sym], true);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    destroy() {
        this.closeMenu();
        this.actor.destroy();
    }
}

// ---------------------------------------------------------------------------
// Prévia das janelas (miniaturas ao passar o mouse)

class WindowPreview {
    constructor(taskbar, button) {
        this._tb = taskbar;
        this.button = button;
        this.actor = new St.BoxLayout({
            style_class: 'tb-preview',
            reactive: true,
            track_hover: true,
        });
        this.actor.connect('notify::hover', () => this._tb.previewHoverChanged());
        taskbar.layer.actor.add_child(this.actor);
        this.update();
    }

    update() {
        this.actor.destroy_all_children();
        const wins = this.button.windows;
        if (!wins.length) {
            this._tb.hidePreview(true);
            return;
        }
        const scale = scaleFactor();
        for (const win of wins)
            this.actor.add_child(this._item(win, scale));
        this._place();
    }

    _item(win, scale) {
        const item = new St.BoxLayout({
            style_class: 'tb-preview-item',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
        });
        if (win === global.display.focus_window)
            item.add_style_class_name('tb-preview-focused');

        // Cabeçalho: ícone + título (clicável) e o X para fechar
        const header = new St.BoxLayout({style_class: 'tb-preview-header', x_expand: true});
        const titleBox = new St.BoxLayout({style_class: 'tb-preview-title-box', x_expand: true, x_align: Clutter.ActorAlign.START});
        titleBox.add_child(this.button.app.create_icon_texture(16));
        const title = label(win.get_title() ?? '', 'tb-preview-title', {x_expand: true});
        titleBox.add_child(title);
        const titleBtn = new St.Button({child: titleBox, x_expand: true, button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO});
        header.add_child(titleBtn);
        const close = new St.Button({
            style_class: 'tb-preview-close',
            child: new St.Icon({icon_name: 'window-close-symbolic', style_class: 'tb-preview-close-icon'}),
            accessible_name: 'Fechar janela',
        });
        close.connect('clicked', () => win.delete(now()));
        header.add_child(close);
        item.add_child(header);

        // Miniatura (clone ao vivo da janela)
        const w = PREVIEW_W * scale, h = PREVIEW_H * scale;
        const thumbBin = new St.Widget({
            style_class: 'tb-preview-thumb',
            layout_manager: new Clutter.BinLayout(),
            width: w,
            height: h,
        });
        const actor = win.get_compositor_private();
        if (actor) {
            const rect = win.get_frame_rect();
            const buf = win.get_buffer_rect();
            const s = Math.min(w / rect.width, h / rect.height, 1);
            // recorta as sombras: o clone mostra o buffer inteiro, deslocado
            const clip = new St.Widget({
                width: Math.round(rect.width * s),
                height: Math.round(rect.height * s),
                clip_to_allocation: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                layout_manager: new Clutter.FixedLayout(),
            });
            const clone = new Clutter.Clone({source: actor});
            clone.set_size(buf.width * s, buf.height * s);
            clone.set_position((buf.x - rect.x) * s, (buf.y - rect.y) * s);
            clip.add_child(clone);
            thumbBin.add_child(clip);
        } else {
            thumbBin.add_child(this.button.app.create_icon_texture(48));
        }
        const thumbBtn = new St.Button({child: thumbBin, button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO});
        item.add_child(thumbBtn);

        const onClick = (_b, button) => {
            if (button === 2) {
                win.delete(now());
                return;
            }
            this._tb.hidePreview(true);
            Main.activateWindow(win);
        };
        titleBtn.connect('clicked', onClick);
        thumbBtn.connect('clicked', onClick);
        win.connectObject('notify::title', () => (title.text = win.get_title() ?? ''), item);
        item.connect('destroy', () => win.disconnectObject(item));
        return item;
    }

    _place() {
        const src = this.button.actor;
        if (!src.get_stage())
            return;
        const [, pw] = this.actor.get_preferred_width(-1);
        const [, ph] = this.actor.get_preferred_height(pw);
        const rect = [...src.get_transformed_position(), ...src.get_transformed_size()];
        this.actor.set_position(...popupPosition(this.button.bar, rect, pw, ph));
    }

    destroy() {
        this.actor.destroy();
    }
}

// ---------------------------------------------------------------------------
// Botão de app (agrupado) ou de janela (sem agrupar)

class AppButton {
    constructor(bar, app, {window = null, pinned = false} = {}) {
        this.bar = bar;
        this._tb = bar.taskbar;
        this.app = app;
        this.window = window;       // só no modo sem agrupar
        this.pinned = pinned;
        this.windows = [];

        const iconSize = this._tb.settings.get_int('icon-size');
        this._inner = new St.BoxLayout({style_class: 'tb-app-inner', x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        this._icon = app.create_icon_texture(iconSize);
        this._inner.add_child(this._icon);
        if (window && !bar.vertical) {
            this._label = label(window.get_title() ?? app.get_name(), 'tb-app-label');
            this._inner.add_child(this._label);
            this._inner.x_align = Clutter.ActorAlign.START;
            this._inner.x_expand = true;
            window.connectObject('notify::title', () => (this._label.text = window.get_title() ?? ''), this);
        }

        // indicador do lado da borda da tela
        const A = Clutter.ActorAlign;
        const [dx, dy] = {bottom: [A.CENTER, A.END], top: [A.CENTER, A.START],
            left: [A.START, A.CENTER], right: [A.END, A.CENTER]}[bar.side];
        this._dot = new St.Widget({
            style_class: 'tb-indicator',
            x_align: dx,
            y_align: dy,
            x_expand: true,     // o BinLayout só respeita o alinhamento com expand
            y_expand: true,
            visible: false,
        });
        const content = new St.Widget({layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true});
        content.add_child(this._inner);
        content.add_child(this._dot);

        this.actor = new St.Button({
            style_class: window && !bar.vertical ? 'tb-app tb-window' : 'tb-app',
            child: content,
            can_focus: true,
            reactive: true,
            accessible_name: app.get_name(),
            button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO | St.ButtonMask.THREE,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.actor._delegate = this;
        const h = this._tb.settings.get_int('bar-height') - 8;
        this.actor.style = window && !bar.vertical
            ? `height: ${h}px; max-width: 200px;`
            : this._tb.buttonStyle();
        this.actor.connect('clicked', (_b, button) => this._onClicked(button));
        this.actor.connect('notify::hover', () => this._tb.buttonHoverChanged(this));
        this.actor.connect('destroy', () => {
            window?.disconnectObject(this);
            this._tb.buttonDestroyed(this);
        });

        // Arrastar para reordenar (só fixados)
        if (pinned && !window) {
            this._draggable = DND.makeDraggable(this.actor);
            this._draggable.connect('drag-begin', () => this._tb.dragBegin(this));
            this._draggable.connect('drag-cancelled', () => this._tb.dragEnd(this));
            this._draggable.connect('drag-end', () => this._tb.dragEnd(this));
        }
    }

    // DND
    getDragActor() {
        return this.app.create_icon_texture(this._tb.settings.get_int('icon-size'));
    }

    getDragActorSource() {
        return this._icon;
    }

    setWindows(wins) {
        this.windows = wins;
        this.sync();
    }

    sync() {
        const focus = global.display.focus_window;
        const running = this.windows.length > 0;
        const focused = running && this.windows.some(w => w === focus ||
            (w.get_transient_for?.() && focus?.get_transient_for?.() === w) || focus?.find_root_ancestor?.() === w);
        const attention = this.windows.some(w => w.demands_attention || w.urgent);
        this._dot.visible = running;
        const set = (cls, on) => on ? this.actor.add_style_class_name(cls) : this.actor.remove_style_class_name(cls);
        set('tb-running', running);
        set('tb-focused', focused);
        set('tb-attention', attention && !focused);
        this.focused = focused;
    }

    _sortedWindows() {
        // a mais recente (no topo da pilha) primeiro
        return global.display.sort_windows_by_stacking(this.windows).reverse();
    }

    _onClicked(button) {
        this._tb.hidePreview(true);
        if (button === 3) {
            this._showContextMenu();
            return;
        }
        if (button === 2) {
            this._newWindow();
            return;
        }
        const wins = this._sortedWindows();
        if (!wins.length) {
            this.app.activate();
            this._bounce();
            return;
        }
        const focus = global.display.focus_window;
        if (wins.length === 1) {
            if (this.focused && !wins[0].minimized)
                wins[0].minimize();
            else
                Main.activateWindow(wins[0]);
            return;
        }
        // Várias janelas: se o app já está em foco, alterna para a próxima
        if (this.focused) {
            const byAge = [...this.windows].sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
            const i = byAge.findIndex(w => w === focus || focus?.find_root_ancestor?.() === w);
            Main.activateWindow(byAge[(i + 1) % byAge.length]);
        } else {
            Main.activateWindow(wins[0]);
        }
    }

    _newWindow() {
        if (this.app.can_open_new_window?.() || this.app.get_state() === Shell.AppState.STOPPED)
            this.app.open_new_window(-1);
        else
            this.app.activate();
        this._bounce();
    }

    _bounce() {
        this._icon.remove_all_transitions();
        this._icon.set_pivot_point(0.5, 0.5);
        this._icon.ease({
            scale_x: 0.85,
            scale_y: 0.85,
            duration: 90,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this._icon.ease({scale_x: 1, scale_y: 1, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_BACK}),
        });
    }

    _showContextMenu() {
        const id = this.app.get_id();
        const favs = AppFavorites.getAppFavorites();
        const wins = this.window ? [this.window] : this.windows;
        const items = [];
        if (wins.length && (this.app.can_open_new_window?.() ?? true))
            items.push(['Nova janela', 'window-new-symbolic', () => this._newWindow()]);
        else if (!wins.length)
            items.push(['Abrir', this.app.get_icon() ?? 'media-playback-start-symbolic', () => this.app.activate()]);
        // sem a notificação "fixado/desafixado do dash" do GNOME, como no Windows
        if (favs.isFavorite(id))
            items.push(['Desafixar da barra de tarefas', 'view-pin-symbolic', () => (favs._removeFavorite ?? favs.removeFavorite).call(favs, id)]);
        else
            items.push(['Fixar na barra de tarefas', 'view-pin-symbolic', () => (favs._addFavorite ?? favs.addFavorite).call(favs, id, -1)]);
        if (wins.length) {
            items.push(null);
            items.push([wins.length > 1 ? 'Fechar todas as janelas' : 'Fechar janela', 'window-close-symbolic',
                () => wins.forEach(w => w.delete(now()))]);
        }
        this._tb.layer.showMenu(this.actor, items);
    }

    destroy() {
        this.actor.destroy();
    }
}

// ---------------------------------------------------------------------------
// Relógio de duas linhas (hora / data), como no Windows 11

class Clock {
    constructor(taskbar) {
        this._tb = taskbar;
        this.actor = new St.BoxLayout({
            style_class: 'tb-clock',
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const align = taskbar.vertical ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.END;
        this._time = new St.Label({style_class: 'tb-clock-time', x_align: align});
        this._date = new St.Label({style_class: 'tb-clock-date', x_align: align});
        this.actor.add_child(this._time);
        this.actor.add_child(this._date);
        this.actor.connect('destroy', () => this._tb.clocks.delete(this));
        this._tb.clocks.add(this);
        this.update();
    }

    update() {
        const t = GLib.DateTime.new_now_local();
        const h12 = this._tb.iface.get_string('clock-format') === '12h';
        this._time.text = h12 ? t.format('%l:%M %p').trim() : t.format('%H:%M');
        // na barra vertical não cabe o ano
        this._date.text = t.format(this._tb.vertical ? '%d/%m' : '%d/%m/%Y');
        this._date.visible = this._tb.settings.get_boolean('show-date');
    }
}

// ---------------------------------------------------------------------------
// Widget de clima (como o do Windows 11): ícone, temperatura e condição

class WeatherWidget {
    constructor(taskbar, bar) {
        this._tb = taskbar;
        this._bar = bar;
        const service = taskbar.weather;
        this._service = service;

        this._icon = new St.Icon({icon_name: 'weather-few-clouds-symbolic', style_class: 'tb-weather-icon'});
        this._temp = new St.Label({style_class: 'tb-weather-temp', y_align: Clutter.ActorAlign.CENTER});
        this._summary = label('', 'tb-weather-summary');
        const texts = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
            x_align: bar.vertical ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START,
        });
        texts.add_child(this._temp);
        if (!bar.vertical)
            texts.add_child(this._summary);
        const box = new St.BoxLayout({
            style_class: 'tb-weather-box',
            orientation: bar.vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._icon);
        box.add_child(texts);

        this.actor = new St.Button({
            style_class: 'panel-button tb-weather',
            child: box,
            accessible_name: 'Clima',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
        });
        const across = taskbar.settings.get_int('bar-height') - 8;
        this.actor.style = bar.vertical ? `width: ${across}px;` : `height: ${across}px;`;
        this.actor.connect('clicked', (_b, button) => {
            if (button === 3)
                this._showMenu();
            else if (service.status === 'no-location')
                taskbar.openPreferences();
            else
                this._showPanel();
        });
        const unsubscribe = service.subscribe(() => this.sync());
        this.actor.connect('destroy', () => unsubscribe());
        this.sync();
    }

    sync() {
        const s = this._service;
        const cur = s.current;
        if (cur) {
            this._icon.icon_name = cur.icon;
            this._temp.text = cur.temp;
            this._summary.text = cur.summary;
        } else {
            const [icon, temp, summary] = {
                'no-location': ['weather-few-clouds-symbolic', 'Clima', 'Definir local'],
                'error': ['weather-severe-alert-symbolic', '--', 'Sem dados'],
            }[s.status] ?? ['weather-few-clouds-symbolic', '…', 'Carregando'];
            this._icon.icon_name = icon;
            this._temp.text = temp;
            this._summary.text = summary;
        }
        this.actor.accessible_name = `Clima: ${this._temp.text} ${this._summary.text}`;
        // o painel aberto acompanha a atualização
        if (this._panel?.get_stage())
            this._fillPanel(this._panelBox);
    }

    _showMenu() {
        this._tb.layer.showMenu(this.actor, [
            ['Atualizar', 'view-refresh-symbolic', () => this._service.update()],
            ['Configurações da barra de tarefas', 'preferences-system-symbolic', () => this._tb.openPreferences()],
        ]);
    }

    _showPanel() {
        this._panelBox = new St.BoxLayout({style_class: 'tb-wpanel', orientation: Clutter.Orientation.VERTICAL});
        this._fillPanel(this._panelBox);
        this._panel = this._tb.layer.showPanel(this.actor, this._panelBox, 'tb-weather-panel');
    }

    _fillPanel(box) {
        box.destroy_all_children();
        const s = this._service;
        const cur = s.current;
        if (!cur) {
            box.add_child(label(s.status === 'error' ? 'Não foi possível obter o clima agora.' : 'Carregando o clima…', 'tb-wpanel-msg'));
        } else {
            box.add_child(label(cur.city, 'tb-wpanel-city'));
            const now = new St.BoxLayout({style_class: 'tb-wpanel-now'});
            now.add_child(new St.Icon({icon_name: cur.icon, style_class: 'tb-wpanel-icon'}));
            now.add_child(new St.Label({text: `${cur.temp}${s.unitSymbol.slice(1)}`, style_class: 'tb-wpanel-temp', y_align: Clutter.ActorAlign.CENTER}));
            now.add_child(label(cur.summary, 'tb-wpanel-summary'));
            box.add_child(now);

            const fc = s.forecast();
            if (fc.length) {
                const row = new St.BoxLayout({style_class: 'tb-wpanel-forecast'});
                for (const f of fc) {
                    const col = new St.BoxLayout({style_class: 'tb-wpanel-hour', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                    col.add_child(new St.Label({text: f.time, style_class: 'tb-wpanel-hour-time', x_align: Clutter.ActorAlign.CENTER}));
                    col.add_child(new St.Icon({icon_name: f.icon, style_class: 'tb-wpanel-hour-icon', x_align: Clutter.ActorAlign.CENTER}));
                    col.add_child(new St.Label({text: f.temp, style_class: 'tb-wpanel-hour-temp', x_align: Clutter.ActorAlign.CENTER}));
                    col.accessible_name = `${f.time}: ${f.temp} ${summaryFor(f.icon)}`;
                    row.add_child(col);
                }
                box.add_child(row);
            }
        }
        const footer = new St.BoxLayout({style_class: 'tb-wpanel-footer', x_expand: true});
        const pill = (text, icon, fn) => {
            const c = new St.BoxLayout({style_class: 'tb-popup-content'});
            c.add_child(new St.Icon({icon_name: icon, style_class: 'tb-popup-icon'}));
            c.add_child(label(text, 'tb-popup-label'));
            const b = new St.Button({style_class: 'tb-popup-item tb-wpanel-btn', child: c, can_focus: true});
            b.connect('clicked', fn);
            footer.add_child(b);
        };
        pill('Atualizar', 'view-refresh-symbolic', () => s.update());
        footer.add_child(new St.Widget({x_expand: true}));
        pill('Local', 'find-location-symbolic', () => {
            this._tb.layer.closeMenu();
            this._tb.openPreferences();
        });
        box.add_child(footer);
    }
}

// ---------------------------------------------------------------------------
// Itens da barra superior do GNOME levados para a barra principal

class PanelHost {
    constructor(bar) {
        this._bar = bar;
        this._moved = [];       // {container, parent, index, role}
        this._pending = new Set();
        this._idle = 0;

        const pb = Main.layoutManager.panelBox;
        pb.hide();
        Main.layoutManager._untrackActor(pb);

        this._boxes = [Main.panel._leftBox, Main.panel._centerBox, Main.panel._rightBox];
        for (const box of this._boxes) {
            for (const child of box.get_children())
                this._adopt(child);
            // indicadores adicionados depois (extensões, troca de modo de sessão)
            box.connectObject('child-added', (_b, child) => this._queueAdopt(child), this);
        }
    }

    _roleOf(container) {
        for (const [role, ind] of Object.entries(Main.panel.statusArea)) {
            if (ind?.container === container)
                return [role, ind];
        }
        return [null, null];
    }

    _queueAdopt(child) {
        this._pending.add(child);
        if (this._idle)
            return;
        this._idle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idle = 0;
            const list = [...this._pending];
            this._pending.clear();
            for (const c of list) {
                if (this._boxes.includes(c.get_parent()))
                    this._adopt(c);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _adopt(container) {
        const [role, indicator] = this._roleOf(container);
        if (!role || SKIP_ROLES.includes(role))
            return;
        const bar = this._bar;
        let slot;
        if (role === START_ROLE)
            slot = bar.startSlot;
        else if (role === 'dateMenu')
            slot = bar.clockSlot;
        else if (STATUS_ROLES.includes(role))
            slot = bar.statusSlot;
        else
            slot = bar.traySlot;

        const parent = container.get_parent();
        const entry = {container, parent, index: parent.get_children().indexOf(container), role, indicator};
        parent.remove_child(container);
        if (slot === bar.statusSlot) {
            // mantém a ordem da barra original (quickSettings por último)
            const order = STATUS_ROLES.indexOf(role);
            const after = this._moved.filter(m => m.container.get_parent() === slot && STATUS_ROLES.indexOf(m.role) > order);
            const before = after.length ? after.map(m => slot.get_children().indexOf(m.container)).sort((a, b) => a - b)[0] : -1;
            slot.insert_child_at_index(container, before);
        } else {
            slot.add_child(container);
        }
        this._moved.push(entry);
        container.connectObject('destroy', () => {
            this._moved = this._moved.filter(m => m !== entry);
            entry.destroyed = true;
        }, this);

        if (role === 'dateMenu')
            this._injectClock(entry);
        if (role === START_ROLE)
            this._styleStart(entry);
        this._orient(entry);
        bar.taskbar.syncSlots();
        bar.queueFit();
    }

    // Menus abrem para dentro da tela; na barra vertical os ícones empilham
    _orient(entry) {
        const bar = this._bar;
        const bp = entry.indicator.menu?._boxPointer;
        if (bp) {
            entry.arrowSide = bp._userArrowSide;
            bp.updateArrowSide(SIDES[bar.side]);
        }
        entry.rotated = [];
        if (!bar.vertical)
            return;
        const walk = a => {
            if (a instanceof St.BoxLayout && a.has_style_class_name('panel-status-indicators-box') &&
                a.orientation === Clutter.Orientation.HORIZONTAL) {
                a.orientation = Clutter.Orientation.VERTICAL;
                entry.rotated.push(a);
            }
            a.get_children().forEach(walk);
        };
        walk(entry.container);
    }

    _injectClock(entry) {
        const dm = entry.indicator;
        const display = dm._clockDisplay;
        if (!display)
            return;
        entry.clock = new Clock(this._bar.taskbar);
        display.get_parent().insert_child_above(entry.clock.actor, display);
        display.hide();
        entry.indicator.add_style_class_name('tb-clock-button');
    }

    _styleStart(entry) {
        entry.indicator.add_style_class_name('tb-start');
        entry.yAlign = [entry.indicator.y_align, entry.container.y_align,
            entry.indicator.x_align, entry.container.x_align];
        this.styleStart();
    }

    styleStart() {
        const entry = this._moved.find(m => m.role === START_ROLE);
        if (!entry)
            return;
        entry.indicator.style = this._bar.taskbar.buttonStyle();
        entry.indicator.y_align = Clutter.ActorAlign.CENTER;
        entry.container.y_align = Clutter.ActorAlign.CENTER;
        entry.indicator.x_align = Clutter.ActorAlign.CENTER;
        entry.container.x_align = Clutter.ActorAlign.CENTER;
    }

    get startButton() {
        return this._moved.find(m => m.role === START_ROLE)?.indicator ?? null;
    }

    destroy() {
        if (this._idle)
            GLib.source_remove(this._idle);
        for (const box of this._boxes)
            box.disconnectObject(this);
        // devolve na ordem inversa, cada um à posição original
        for (const m of [...this._moved].reverse()) {
            m.container.disconnectObject(this);
            if (m.destroyed)
                continue;
            if (m.clock) {
                m.clock.actor.destroy();
                m.indicator._clockDisplay?.show();
                m.indicator.remove_style_class_name('tb-clock-button');
            }
            if (m.role === START_ROLE) {
                m.indicator.remove_style_class_name('tb-start');
                m.indicator.style = null;
                [m.indicator.y_align, m.container.y_align, m.indicator.x_align, m.container.x_align] = m.yAlign;
            }
            const bp = m.indicator.menu?._boxPointer;
            if (bp && m.arrowSide !== undefined)
                bp.updateArrowSide(m.arrowSide);
            for (const box of m.rotated ?? [])
                box.orientation = Clutter.Orientation.HORIZONTAL;
            m.container.get_parent()?.remove_child(m.container);
            m.parent.insert_child_at_index(m.container, Math.min(m.index, m.parent.get_n_children()));
        }
        this._moved = [];

        const pb = Main.layoutManager.panelBox;
        Main.layoutManager._trackActor(pb, {affectsStruts: true, trackFullscreen: true});
        pb.show();
    }
}

// ---------------------------------------------------------------------------
// A barra (uma por monitor)

const TaskbarBar = GObject.registerClass(
class TaskbarBar extends St.Widget {
    _init(taskbar, monitorIndex, isPrimary) {
        super._init({
            name: 'panel',          // herda o estilo dos botões da barra do GNOME
            style_class: 'tb-bar',
            reactive: true,
            track_hover: true,
        });
        this.taskbar = taskbar;
        this.monitorIndex = monitorIndex;
        this.isPrimary = isPrimary;
        this.side = taskbar.side;
        this.vertical = taskbar.vertical;
        this._buttons = new Map();
        this._hidden = false;
        this._hideTimeout = 0;
        this._fitIdle = 0;

        const orientation = this.vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL;
        const box = (style_class, extra = {}) => new St.BoxLayout({style_class, orientation, ...extra});

        this._mainBox = box('tb-main');
        this.startSlot = box('tb-start-slot');
        this._appsBox = box('tb-apps');
        this._appsBox._delegate = this;     // alvo do arrastar
        this.taskViewSlot = box('tb-taskview-slot');
        // Ponto de encaixe para outras extensões (ex.: search@local); só
        // aparece quando alguém coloca algo nele
        this.searchSlot = box('tb-search-slot', {visible: false});
        const syncSearch = () => {
            this.searchSlot.visible = this.searchSlot.get_n_children() > 0;
            this.queueFit();
        };
        this.searchSlot.connect('child-added', syncSearch);
        this.searchSlot.connect('child-removed', syncSearch);
        this._mainBox.add_child(this.startSlot);
        this._mainBox.add_child(this.searchSlot);
        this._mainBox.add_child(this.taskViewSlot);
        this._mainBox.add_child(this._appsBox);
        this.add_child(this._mainBox);
        this._buildTaskView();

        // Clima: no canto oposto aos ícones (só na barra principal)
        this.weatherSlot = box('tb-weather-slot');
        this.add_child(this.weatherSlot);

        this._rightBox = box('tb-right');
        this.traySlot = box('tb-tray');
        this.statusSlot = box('tb-status');
        this.clockSlot = box('tb-clock-slot');
        this._desktopBtn = new St.Button({
            style_class: 'tb-desktop',
            accessible_name: 'Mostrar área de trabalho',
            x_expand: this.vertical,
            y_expand: !this.vertical,
        });
        this._desktopBtn.connect('clicked', () => taskbar.toggleDesktop());
        for (const a of [this.traySlot, this.statusSlot, this.clockSlot, this._desktopBtn])
            this._rightBox.add_child(a);
        this.add_child(this._rightBox);

        // Reserva o espaço da tela (strut) num ator à parte, que vai da borda
        // até a barra: assim a barra pode flutuar longe da borda.
        this.strut = new St.Widget({reactive: false, opacity: 0});

        if (!isPrimary)
            this._buildSecondaryExtras();

        // Clique direito num espaço vazio: configurações. Só trata cliques cujo
        // alvo é a própria barra (ou caixas sem botão), sem atrapalhar os filhos.
        this.connect('button-press-event', (_a, ev) => {
            const target = global.stage.get_event_actor(ev);
            const empty = [this, this._mainBox, this._appsBox, this._rightBox, this.traySlot,
                this.statusSlot, this.clockSlot, this.startSlot, this.taskViewSlot,
                this.searchSlot, this.weatherSlot].includes(target);
            if (!empty || ev.get_button() !== 3)
                return Clutter.EVENT_PROPAGATE;
            taskbar.showBarMenu(this);
            return Clutter.EVENT_STOP;
        });

        this.connect('notify::hover', () => this.syncAutoHide());
        this.connect('destroy', () => {
            this._clearHideTimeout();
            if (this._fitIdle)
                GLib.source_remove(this._fitIdle);
            this.strut.destroy();
        });
    }

    // O menu Iniciar lê esta propriedade para abrir do lado certo
    get tbSide() { return this.side; }

    // Visão de tarefas (como o Win+Tab): abre a Visão geral do GNOME, com as
    // janelas e as áreas de trabalho
    _buildTaskView() {
        const path = `${this.taskbar.ext.path}/icons/taskview-symbolic.svg`;
        const b = new St.Button({
            style_class: 'panel-button tb-taskview',
            child: new St.Icon({gicon: Gio.FileIcon.new(Gio.File.new_for_path(path)), style_class: 'tb-taskview-icon'}),
            accessible_name: 'Visão de tarefas',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        b.style = this.taskbar.buttonStyle();
        b.connect('clicked', () => {
            this.taskbar.layer.closeMenu();
            this.taskbar.hidePreview(true);
            Main.overview.toggle();
        });
        this.taskViewButton = b;
        this.taskViewSlot.add_child(b);
    }

    _buildSecondaryExtras() {
        // Botão Iniciar espelhado (abre o menu neste monitor)
        this.syncStartMirror();
        // Relógio próprio (o calendário abre no monitor principal)
        const clock = new Clock(this.taskbar);
        const btn = new St.Button({style_class: 'panel-button tb-clock-button', child: clock.actor,
            x_expand: this.vertical, y_expand: !this.vertical});
        btn.connect('clicked', () => Main.panel.toggleCalendar());
        this.clockSlot.add_child(btn);
    }

    syncStartMirror() {
        if (this.isPrimary)
            return;
        this.startSlot.destroy_all_children();
        const ext = Main.extensionManager.lookup(START_UUID)?.stateObj;
        const primaryBtn = Main.panel.statusArea[START_ROLE];
        if (!ext?.startMenu || !primaryBtn)
            return;
        const src = primaryBtn._icon;
        const icon = new St.Icon({gicon: src.gicon, style_class: src.style_class, style: src.style});
        const b = new St.Button({
            style_class: 'panel-button tb-start tb-start-mirror',
            child: icon,
            accessible_name: 'Iniciar',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
        });
        b.style = this.taskbar.buttonStyle();
        b.connect('clicked', (_b, button) => {
            if (button === 3)
                (ext.startMenu.showButtonMenu ? ext.startMenu.showButtonMenu(b) : ext.startMenu.openPreferences());
            else
                ext.startMenu.toggle(this.monitorIndex, b);
        });
        this.startSlot.add_child(b);
    }

    // ---- layout ----------------------------------------------------------
    // Eixo principal: horizontal (embaixo/em cima) ou vertical (laterais).

    _mainAxis(actor, forCross) {
        return this.vertical ? actor.get_preferred_height(forCross) : actor.get_preferred_width(forCross);
    }

    // Comprimento natural do conteúdo (para "do tamanho do conteúdo")
    naturalLength() {
        const node = this.get_theme_node();
        const thick = this.taskbar.thickness;
        const [, mainN] = this._mainAxis(this._mainBox, thick);
        const [, rightN] = this._mainAxis(this._rightBox, thick);
        const weatherN = this.weatherSlot.visible ? this._mainAxis(this.weatherSlot, thick)[1] + 8 * scaleFactor() : 0;
        const pad = this.vertical
            ? node.get_padding(St.Side.TOP) + node.get_padding(St.Side.BOTTOM) + node.get_border_width(St.Side.TOP) + node.get_border_width(St.Side.BOTTOM)
            : node.get_padding(St.Side.LEFT) + node.get_padding(St.Side.RIGHT) + node.get_border_width(St.Side.LEFT) + node.get_border_width(St.Side.RIGHT);
        return Math.ceil(mainN + rightN + weatherN + pad + 16 * scaleFactor());
    }

    vfunc_get_preferred_width(forHeight) {
        if (this.vertical)
            return [this.taskbar.thickness, this.taskbar.thickness];
        const n = this.naturalLength();
        return [n, n];
    }

    vfunc_get_preferred_height(forWidth) {
        if (!this.vertical)
            return [this.taskbar.thickness, this.taskbar.thickness];
        const n = this.naturalLength();
        return [n, n];
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const c = this.get_theme_node().get_content_box(box);
        const V = this.vertical;
        const cross = V ? c.get_width() : c.get_height();
        const start = V ? c.y1 : c.x1;
        const end = V ? c.y2 : c.x2;
        const [, rightN] = this._mainAxis(this._rightBox, cross);
        const [, mainN] = this._mainAxis(this._mainBox, cross);
        const total = V ? box.get_height() : box.get_width();

        const put = (actor, pos, len) => {
            const b = new Clutter.ActorBox();
            if (V) {
                b.set_origin(c.x1, pos);
                b.set_size(cross, len);
            } else {
                b.set_origin(pos, c.y1);
                b.set_size(len, cross);
            }
            actor.allocate(b);
        };
        put(this._rightBox, end - rightN, rightN);

        // Clima no canto oposto aos ícones: à esquerda (ou no topo) com os
        // ícones centralizados; junto da área da direita com os ícones no início.
        const gap = 8 * scaleFactor();
        const weatherN = this.weatherSlot.visible ? this._mainAxis(this.weatherSlot, cross)[1] : 0;
        const atStart = this.taskbar.settings.get_string('alignment') === 'left' || this.taskbar.fitContent;

        let pos;
        if (atStart) {
            pos = start;
        } else {
            const minPos = start + (weatherN ? weatherN + gap : 0);
            pos = Math.round((total - mainN) / 2);
            pos = Math.max(minPos, Math.min(pos, end - rightN - mainN));
        }
        const mainLen = Math.max(0, Math.min(mainN, end - rightN - pos - (atStart && weatherN ? weatherN + gap : 0)));
        put(this._mainBox, pos, mainLen);

        if (weatherN) {
            let wpos;
            if (!atStart)
                wpos = start;
            else if (this.taskbar.fitContent)
                wpos = pos + mainLen + gap;
            else
                wpos = end - rightN - gap - weatherN;
            put(this.weatherSlot, wpos, weatherN);
        } else {
            put(this.weatherSlot, start, 0);
        }

        // no modo "tamanho do conteúdo", acompanha o conteúdo
        if (this.taskbar.fitContent)
            this.queueFit();
    }

    queueFit() {
        if (!this.taskbar.fitContent || this._fitIdle)
            return;
        this._fitIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._fitIdle = 0;
            const [w, h] = this.get_size();
            const want = this._length();
            if (Math.abs((this.vertical ? h : w) - want) > 1)
                this.place();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- apps ------------------------------------------------------------

    refreshApps(entries) {
        const keep = new Set();
        let i = 0;
        for (const e of entries) {
            keep.add(e.key);
            let btn = this._buttons.get(e.key);
            if (btn && btn.pinned !== e.pinned) {
                btn.destroy();
                btn = null;
            }
            if (!btn) {
                btn = new AppButton(this, e.app, {window: e.window, pinned: e.pinned});
                this._buttons.set(e.key, btn);
                this._appsBox.insert_child_at_index(btn.actor, i);
            } else if (this._appsBox.get_child_at_index(i) !== btn.actor) {
                this._appsBox.set_child_at_index(btn.actor, i);
            }
            btn.setWindows(e.windows);
            i++;
        }
        for (const [key, btn] of this._buttons) {
            if (!keep.has(key)) {
                this._buttons.delete(key);
                btn.destroy();
            }
        }
        this.queueFit();
    }

    syncFocus() {
        for (const btn of this._buttons.values())
            btn.sync();
    }

    // na ordem em que aparecem na barra
    get buttons() {
        return this._appsBox.get_children().map(a => a._delegate).filter(b => b instanceof AppButton);
    }

    // ---- arrastar para reordenar ----------------------------------------

    handleDragOver(source, _actor, x, y) {
        if (!(source instanceof AppButton) || source.bar !== this || !source.pinned)
            return DND.DragMotionResult.NO_DROP;
        const V = this.vertical;
        const p = V ? y : x;
        const mid = a => V ? a.y + a.height / 2 : a.x + a.width / 2;
        const pinned = this._appsBox.get_children()
            .map(a => a._delegate)
            .filter(b => b instanceof AppButton && b.pinned);
        // posição dentro dos fixados conforme o ponteiro
        let target = pinned.length - 1;
        for (let i = 0; i < pinned.length; i++) {
            if (pinned[i] === source)
                continue;
            if (p < mid(pinned[i].actor)) {
                target = i;
                break;
            }
        }
        const cur = pinned.indexOf(source);
        if (target > cur && p < mid(pinned[target].actor))
            target--;
        if (target !== cur && target >= 0) {
            const ref = pinned[target].actor;
            this._appsBox.set_child_at_index(source.actor, this._appsBox.get_children().indexOf(ref));
        }
        return DND.DragMotionResult.MOVE_DROP;
    }

    acceptDrop(source) {
        if (!(source instanceof AppButton) || source.bar !== this || !source.pinned)
            return false;
        const pinned = this._appsBox.get_children()
            .map(a => a._delegate)
            .filter(b => b instanceof AppButton && b.pinned);
        const pos = pinned.indexOf(source);
        const favs = AppFavorites.getAppFavorites();
        const id = source.app.get_id();
        if (pos >= 0 && favs.getFavorites().findIndex(a => a.get_id() === id) !== pos)
            favs.moveFavoriteToPos(id, pos);
        return true;
    }

    // ---- visibilidade das áreas -----------------------------------------

    syncSlots() {
        const s = this.taskbar.settings;
        this.traySlot.visible = s.get_boolean('show-tray') && this.traySlot.get_n_children() > 0;
        this.statusSlot.visible = s.get_boolean('show-status') && this.statusSlot.get_n_children() > 0;
        this.clockSlot.visible = s.get_boolean('show-clock');
        this._desktopBtn.visible = s.get_boolean('show-desktop-button');
        this.taskViewSlot.visible = s.get_boolean('show-task-view');
        this.weatherSlot.visible = s.get_boolean('show-weather') && this.weatherSlot.get_n_children() > 0;
        this.queueFit();
    }

    // ---- posição / auto-ocultar -----------------------------------------

    get monitor() {
        return Main.layoutManager.monitors[this.monitorIndex];
    }

    _length() {
        const mon = this.monitor;
        const scale = scaleFactor();
        const edge = this.vertical ? mon.height : mon.width;
        const margin = this.taskbar.settings.get_int('edge-margin') * scale;
        // flutuando, a barra também se afasta dos cantos
        const max = edge - (margin > 0 ? 2 * margin : 0);
        if (this.taskbar.fitContent)
            return Math.min(max, this.naturalLength());
        return Math.min(max, Math.round(edge * this.taskbar.settings.get_int('length') / 100));
    }

    place() {
        const mon = this.monitor;
        if (!mon)
            return;
        const scale = scaleFactor();
        const T = this.taskbar.thickness;
        const M = this.taskbar.settings.get_int('edge-margin') * scale;
        const L = this._length();
        let x, y, w, h;
        switch (this.side) {
        case 'top':
            [x, y, w, h] = [mon.x + (mon.width - L) / 2, mon.y + M, L, T];
            break;
        case 'left':
            [x, y, w, h] = [mon.x + M, mon.y + (mon.height - L) / 2, T, L];
            break;
        case 'right':
            [x, y, w, h] = [mon.x + mon.width - M - T, mon.y + (mon.height - L) / 2, T, L];
            break;
        default:
            [x, y, w, h] = [mon.x + (mon.width - L) / 2, mon.y + mon.height - M - T, L, T];
        }
        this.set_position(Math.round(x), Math.round(y));
        this.set_size(Math.round(w), Math.round(h));

        // strut: da borda até a barra, em toda a extensão do monitor
        const S = M + T;
        const strut = {
            top: [mon.x, mon.y, mon.width, S],
            left: [mon.x, mon.y, S, mon.height],
            right: [mon.x + mon.width - S, mon.y, S, mon.height],
            bottom: [mon.x, mon.y + mon.height - S, mon.width, S],
        }[this.side];
        this.strut.set_position(strut[0], strut[1]);
        this.strut.set_size(strut[2], strut[3]);
    }

    visibleTop() {
        const [, y] = this.get_transformed_position();
        return y;
    }

    _busy() {
        const tb = this.taskbar;
        return tb.layer.menuOpen || tb.previewOpen || tb.dragging ||
            [...tb.busyChecks].some(f => f()) ||
            Main.panel.menuManager.activeMenu ||
            Main.extensionManager.lookup(START_UUID)?.stateObj?.startMenu?.isOpen;
    }

    syncAutoHide() {
        if (!this.taskbar.settings.get_boolean('auto-hide'))
            return;
        if (this.hover || this._busy()) {
            this._clearHideTimeout();
            this._setHidden(false);
            // re-checa até o menu/popup fechar
            if (!this.hover)
                this._scheduleHide(500);
        } else {
            this._scheduleHide(600);
        }
    }

    _scheduleHide(ms) {
        this._clearHideTimeout();
        this._hideTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._hideTimeout = 0;
            if (this.hover || this._busy())
                this.syncAutoHide();
            else
                this._setHidden(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearHideTimeout() {
        if (this._hideTimeout) {
            GLib.source_remove(this._hideTimeout);
            this._hideTimeout = 0;
        }
    }

    _setHidden(hidden) {
        if (this._hidden === hidden)
            return;
        this._hidden = hidden;
        // desliza para fora da tela, deixando uma fresta na borda
        const scale = scaleFactor();
        const dist = this.taskbar.thickness + this.taskbar.settings.get_int('edge-margin') * scale -
            AUTOHIDE_SLIVER * scale;
        const sign = this.side === 'top' || this.side === 'left' ? -1 : 1;
        const prop = this.vertical ? 'translation_x' : 'translation_y';
        this.remove_transition(this.vertical ? 'translation-x' : 'translation-y');
        this.ease({
            [prop]: hidden ? sign * dist : 0,
            duration: hidden ? 200 : 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    get isHidden() { return this._hidden; }
});

// ---------------------------------------------------------------------------
// Gerenciador: monta as barras, acompanha apps/janelas e configurações

class Taskbar {
    constructor(ext) {
        this.ext = ext;
        this.settings = ext.getSettings();
        this.iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this.clocks = new Set();
        this.bars = [];
        this.dragging = false;
        this._runOrder = [];
        this._refreshIdle = 0;
        this._preview = null;
        this._previewShowId = 0;
        this._previewHideId = 0;
        this._desktopMinimized = null;
        this._appSys = Shell.AppSystem.get_default();
        this._favs = AppFavorites.getAppFavorites();
        this._remapTag = {};
        this._remapMenu = null;
        // Integração com outras extensões (ex.: search@local)
        this.busyChecks = new Set();      // funções: true = não ocultar a barra
        this._slotClients = new Set();    // funções chamadas para cada barra criada

        this.layer = new PopupLayer(this);
        this.weather = new WeatherService(this.settings);
        this.trayContrast = new TrayContrast(this);
        this._trayScanId = 0;

        this._buildBars();
        this._applyStyle();

        // Configurações
        const rebuild = ['bar-height', 'icon-size', 'auto-hide', 'all-monitors',
            'position', 'edge-margin', 'length', 'fit-content'];
        const style = ['theme', 'accent', 'opacity', 'corner-radius'];
        const slots = ['show-tray', 'show-status', 'show-clock', 'show-desktop-button',
            'show-task-view', 'show-weather'];
        const apps = ['group-windows', 'isolate-workspaces', 'isolate-monitors'];
        this.settings.connectObject('changed', (_s, key) => {
            if (rebuild.includes(key))
                this._rebuild();
            else if (style.includes(key))
                this._applyStyle();
            else if (slots.includes(key))
                this.syncSlots();
            else if (apps.includes(key))
                this.queueRefresh();
            else if (key === 'alignment')
                this.bars.forEach(b => b.queue_relayout());
            else if (key === 'show-date')
                this._tickClocks();
            else if (key === 'window-previews')
                this.hidePreview(true);
            else if (key === 'tray-contrast')
                this.trayContrast.refresh();
        }, this);
        this.iface.connectObject('changed::color-scheme', () => this._applyStyle(),
            'changed::clock-format', () => this._tickClocks(), this);

        // Apps e janelas
        this._appSys.connectObject('app-state-changed', () => this.queueRefresh(), this);
        this._favs.connectObject('changed', () => this.queueRefresh(), this);
        Shell.WindowTracker.get_default().connectObject('tracked-windows-changed', () => this.queueRefresh(), this);
        global.display.connectObject(
            'notify::focus-window', () => this._syncFocus(),
            'window-created', () => this.queueRefresh(),
            'window-entered-monitor', () => this.queueRefresh(),
            'window-left-monitor', () => this.queueRefresh(),
            'window-demands-attention', () => this._syncFocus(),
            'window-marked-urgent', () => this._syncFocus(),
            this);
        global.workspace_manager.connectObject('active-workspace-changed', () => this.queueRefresh(), this);
        global.window_manager.connectObject('switch-workspace', () => this.queueRefresh(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._rebuild(), this);
        St.ThemeContext.get_for_stage(global.stage).connectObject('notify::scale-factor', () => this._rebuild(), this);
        Main.extensionManager.connectObject('extension-state-changed', (_m, ext2) => {
            if (ext2.uuid === START_UUID)
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    this.bars.forEach(b => b.syncStartMirror());
                    this._host?.styleStart();
                    return GLib.SOURCE_REMOVE;
                });
        }, this);
        Main.overview.connectObject('showing', () => {
            this.layer.closeMenu();
            this.hidePreview(true);
        }, this);

        // Relógio: atualiza na virada do minuto
        this._clockTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            const m = GLib.DateTime.new_now_local().get_minute();
            if (m !== this._lastMinute) {
                this._lastMinute = m;
                this._tickClocks();
            }
            return GLib.SOURCE_CONTINUE;
        });

        this.queueRefresh();
    }

    // ---- barras ----------------------------------------------------------

    get side() {
        const p = this.settings.get_string('position');
        return p in SIDES ? p : 'bottom';
    }

    get vertical() {
        return this.side === 'left' || this.side === 'right';
    }

    // espessura da barra em px físicos
    get thickness() {
        return this.settings.get_int('bar-height') * scaleFactor();
    }

    get fitContent() {
        return this.settings.get_boolean('fit-content');
    }

    // tamanho dos botões quadrados (apps, Iniciar), em px lógicos
    buttonStyle() {
        const along = this.settings.get_int('icon-size') + 20;
        const across = this.settings.get_int('bar-height') - 8;
        return this.vertical
            ? `width: ${across}px; height: ${along}px;`
            : `width: ${along}px; height: ${across}px;`;
    }

    _buildBars() {
        const lm = Main.layoutManager;
        const autoHide = this.settings.get_boolean('auto-hide');
        const all = this.settings.get_boolean('all-monitors');
        for (const mon of lm.monitors) {
            const primary = mon.index === lm.primaryIndex;
            if (!primary && !all)
                continue;
            const bar = new TaskbarBar(this, mon.index, primary);
            // a barra em si não reserva espaço; o ator bar.strut faz isso
            lm.addChrome(bar.strut, {affectsStruts: !autoHide, trackFullscreen: true});
            lm.addChrome(bar, {affectsStruts: false, trackFullscreen: true});
            bar.place();
            this.bars.push(bar);
            if (primary) {
                this._host = new PanelHost(bar);
                bar.weatherSlot.add_child(new WeatherWidget(this, bar).actor);
            }
        }
        this.syncSlots();
        if (autoHide)
            this.bars.forEach(b => b.syncAutoHide());
        for (const fn of this._slotClients)
            this.bars.forEach(b => this._callSlotClient(fn, b));
    }

    _callSlotClient(fn, bar) {
        try {
            fn(bar);
        } catch (e) {
            logError(e, 'taskbar: cliente de slot');
        }
    }

    // Outra extensão quer pôr algo nas barras (agora e a cada reconstrução).
    // Devolve a função que desfaz o registro.
    addSlotClient(fn) {
        this._slotClients.add(fn);
        this.bars.forEach(b => this._callSlotClient(fn, b));
        return () => this._slotClients.delete(fn);
    }

    // Tema atual da barra: {theme: 'dark'|'light', blue: bool}
    get themeInfo() {
        return {
            theme: resolveTheme(this.settings.get_string('theme'), this.iface),
            blue: this.settings.get_string('accent') === 'blue',
        };
    }

    _destroyBars() {
        this.hidePreview(true);
        this.layer.closeMenu();
        this._host?.destroy();
        this._host = null;
        for (const bar of this.bars)
            bar.destroy();
        this.bars = [];
    }

    _rebuild() {
        this._destroyBars();
        this._buildBars();
        this._applyStyle();
        this.queueRefresh();
    }

    syncSlots() {
        this.bars.forEach(b => b.syncSlots());
        this.queueTrayScan();
    }

    // ícones da bandeja aparecem aos poucos (o app cria o ícone depois do botão)
    queueTrayScan() {
        if (this._trayScanId)
            return;
        let runs = 0;
        this._trayScanId = GLib.timeout_add(GLib.PRIORITY_LOW, 500, () => {
            this.trayContrast?.scan();
            if (++runs < 4)
                return GLib.SOURCE_CONTINUE;
            this._trayScanId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    get primaryBar() {
        return this.bars.find(b => b.isPrimary) ?? null;
    }

    _themeClasses() {
        const theme = resolveTheme(this.settings.get_string('theme'), this.iface);
        const blue = this.settings.get_string('accent') === 'blue';
        return [theme, `tb-${theme}${blue ? ' tb-accent-blue' : ''}`];
    }

    _applyStyle() {
        const [theme, classes] = this._themeClasses();
        const [r, g, b] = THEME_BG[theme];
        const alpha = this.settings.get_int('opacity') / 100;
        const radius = this.settings.get_int('corner-radius');
        const floating = this.settings.get_int('edge-margin') > 0 || this.fitContent ||
            this.settings.get_int('length') < 100;
        const layout = `tb-pos-${this.side}${this.vertical ? ' tb-vertical' : ''}${floating ? ' tb-floating' : ''}`;
        for (const bar of this.bars) {
            bar.style_class = `tb-bar ${layout} ${classes}`;
            bar.style = `background-color: rgba(${r}, ${g}, ${b}, ${alpha}); border-radius: ${radius}px;`;
            bar.queueFit();
        }
        this.layer.setTheme(classes);
        this._host?.styleStart();
        this._remapSlots();
        // ícones de outros apps: remede o contraste com o fundo novo
        this.trayContrast?.refresh();
    }

    // Os ícones simbólicos trazidos da barra do GNOME só pegam a cor nova ao
    // serem remapeados. Um slot com o botão de um menu aberto (ex.: o Modo
    // escuro das Configurações rápidas) não pode ser escondido, senão o GNOME
    // fecha o menu; ele é remapeado quando o menu fechar.
    _remapSlots() {
        const active = Main.panel.menuManager.activeMenu;
        const busy = slot => active?.isOpen && active.sourceActor && slot.contains(active.sourceActor);
        let deferred = false;
        for (const bar of this.bars) {
            for (const slot of [bar.startSlot, bar.traySlot, bar.statusSlot, bar.clockSlot]) {
                if (!slot.visible)
                    continue;
                if (busy(slot)) {
                    deferred = true;
                    continue;
                }
                slot.hide();
                slot.show();
            }
        }
        if (!deferred || this._remapMenu === active)
            return;
        this._remapMenu?.disconnectObject(this._remapTag);
        this._remapMenu = active;
        active.connectObject('open-state-changed', (_m, open) => {
            if (open)
                return;
            active.disconnectObject(this._remapTag);
            this._remapMenu = null;
            this._remapSlots();
        }, this._remapTag);
    }

    _tickClocks() {
        for (const c of this.clocks)
            c.update();
    }

    // ---- apps e janelas -------------------------------------------------

    queueRefresh() {
        if (this._refreshIdle)
            return;
        this._refreshIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._refreshIdle = 0;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _windowsFor(app, bar) {
        const isolateWs = this.settings.get_boolean('isolate-workspaces');
        const isolateMon = this.bars.length > 1 && this.settings.get_boolean('isolate-monitors');
        const ws = global.workspace_manager.get_active_workspace();
        return app.get_windows().filter(w =>
            !w.is_skip_taskbar() &&
            (!isolateWs || w.located_on_workspace(ws)) &&
            (!isolateMon || w.get_monitor() === bar.monitorIndex ||
                (w.get_monitor() < 0 && bar.isPrimary)))
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
    }

    _refresh() {
        if (this.dragging)
            return;     // reordena depois de soltar
        const running = this._appSys.get_running();
        const runIds = new Set(running.map(a => a.get_id()));
        this._runOrder = this._runOrder.filter(id => runIds.has(id));
        // apps novos entram no fim, como no Windows
        const known = new Set(this._runOrder);
        const fresh = running.filter(a => !known.has(a.get_id()))
            .sort((a, b) => Math.min(...a.get_windows().map(w => w.get_stable_sequence()), 1e9) -
                Math.min(...b.get_windows().map(w => w.get_stable_sequence()), 1e9));
        this._runOrder.push(...fresh.map(a => a.get_id()));

        const favs = this._favs.getFavorites();
        const favIds = new Set(favs.map(a => a.get_id()));
        const grouped = this.settings.get_boolean('group-windows');

        for (const bar of this.bars) {
            const groups = [];
            for (const app of favs)
                groups.push({app, pinned: true, windows: this._windowsFor(app, bar)});
            for (const id of this._runOrder) {
                if (favIds.has(id))
                    continue;
                const app = this._appSys.lookup_app(id) ?? running.find(a => a.get_id() === id);
                if (!app)
                    continue;
                const windows = this._windowsFor(app, bar);
                if (windows.length)
                    groups.push({app, pinned: false, windows});
            }
            const entries = [];
            for (const g of groups) {
                if (grouped || !g.windows.length) {
                    entries.push({key: `app:${g.app.get_id()}`, ...g});
                } else {
                    for (const w of g.windows)
                        entries.push({key: `win:${w.get_stable_sequence()}`, app: g.app, pinned: false, window: w, windows: [w]});
                }
            }
            bar.refreshApps(entries);
        }
        if (this._preview)
            this._preview.update();
    }

    _syncFocus() {
        this.bars.forEach(b => b.syncFocus());
        // janela nova recebe foco antes de aparecer na lista
        this.queueRefresh();
    }

    // ---- prévia ----------------------------------------------------------

    get previewOpen() { return this._preview !== null; }

    buttonHoverChanged(button) {
        if (!this.settings.get_boolean('window-previews') || this.dragging || this.layer.menuOpen)
            return;
        if (button.actor.hover) {
            this._cancelPreviewHide();
            if (!button.windows.length) {
                if (this._preview)
                    this._schedulePreviewHide(200);
                return;
            }
            if (this._preview) {
                // já aberta: troca na hora para o botão sob o ponteiro
                this._showPreview(button);
            } else {
                this._cancelPreviewShow();
                this._previewShowId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                    this._previewShowId = 0;
                    if (button.actor.hover)
                        this._showPreview(button);
                    return GLib.SOURCE_REMOVE;
                });
            }
        } else {
            this._cancelPreviewShow();
            if (this._preview)
                this._schedulePreviewHide(300);
        }
    }

    previewHoverChanged() {
        if (this._preview?.actor.hover)
            this._cancelPreviewHide();
        else if (this._preview)
            this._schedulePreviewHide(300);
    }

    buttonDestroyed(button) {
        if (this._preview?.button === button)
            this.hidePreview(true);
    }

    _showPreview(button) {
        if (this._preview?.button === button)
            return;
        this._preview?.destroy();
        this._preview = null;
        this.layer.raise();
        this._preview = new WindowPreview(this, button);
        if (this._preview && !this._preview.actor.get_parent())
            this._preview = null;
    }

    _schedulePreviewHide(ms) {
        this._cancelPreviewHide();
        this._previewHideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._previewHideId = 0;
            if (this._preview && !this._preview.actor.hover && !this._preview.button.actor.hover)
                this.hidePreview(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelPreviewShow() {
        if (this._previewShowId) {
            GLib.source_remove(this._previewShowId);
            this._previewShowId = 0;
        }
    }

    _cancelPreviewHide() {
        if (this._previewHideId) {
            GLib.source_remove(this._previewHideId);
            this._previewHideId = 0;
        }
    }

    hidePreview() {
        this._cancelPreviewShow();
        this._cancelPreviewHide();
        const p = this._preview;
        this._preview = null;
        p?.destroy();
        this.bars.forEach(b => b.syncAutoHide());
    }

    // ---- arrastar --------------------------------------------------------

    dragBegin(button) {
        this.dragging = true;
        this.hidePreview(true);
        button.actor.opacity = 0;
    }

    dragEnd(button) {
        if (!this.dragging)
            return;
        this.dragging = false;
        if (button.actor.get_stage())
            button.actor.opacity = 255;
        this.queueRefresh();
        this.bars.forEach(b => b.syncAutoHide());
    }

    // ---- ações -----------------------------------------------------------

    toggleDesktop() {
        const ws = global.workspace_manager.get_active_workspace();
        const wins = ws.list_windows().filter(w =>
            !w.minimized && !w.is_skip_taskbar() && w.get_window_type() === Meta.WindowType.NORMAL);
        if (wins.length) {
            this._desktopMinimized = wins;
            wins.forEach(w => w.minimize());
        } else if (this._desktopMinimized) {
            const list = this._desktopMinimized.filter(w => w.get_compositor_private());
            this._desktopMinimized = null;
            list.forEach(w => w.unminimize());
            if (list.length)
                Main.activateWindow(list[list.length - 1]);
        }
    }

    showBarMenu(bar) {
        const [px, py] = global.get_pointer();
        const items = [];
        const monitor = ['org.gnome.SystemMonitor.desktop', 'gnome-system-monitor.desktop', 'gnome-system-monitor_gnome-system-monitor.desktop']
            .map(id => this._appSys.lookup_app(id)).find(Boolean);
        if (monitor)
            items.push(['Gerenciador de tarefas', 'utilities-system-monitor-symbolic', () => monitor.activate()]);
        items.push(['Configurações da barra de tarefas', 'preferences-system-symbolic', () => this.openPreferences()]);
        this.layer.showMenu(bar, items, [px, py]);
    }

    openPreferences() {
        try {
            this.ext.openPreferences();
        } catch (e) {
            Main.notifyError('Não foi possível abrir as configurações', e.message);
        }
    }

    destroy() {
        if (this._refreshIdle)
            GLib.source_remove(this._refreshIdle);
        if (this._clockTimer)
            GLib.source_remove(this._clockTimer);
        this.settings.disconnectObject(this);
        this.iface.disconnectObject(this);
        this._appSys.disconnectObject(this);
        this._favs.disconnectObject(this);
        Shell.WindowTracker.get_default().disconnectObject(this);
        global.display.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        Main.extensionManager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this._remapMenu?.disconnectObject(this._remapTag);
        this._remapMenu = null;
        if (this._trayScanId)
            GLib.source_remove(this._trayScanId);
        this.trayContrast.destroy();
        this._destroyBars();
        this.weather.destroy();
        this.layer.destroy();
    }
}

// ---------------------------------------------------------------------------

export default class TaskbarExtension extends Extension {
    get taskbar() { return this._taskbar; }

    enable() {
        this._taskbar = new Taskbar(this);
    }

    disable() {
        this._taskbar?.destroy();
        this._taskbar = null;
    }
}
