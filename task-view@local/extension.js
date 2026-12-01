// Visão de tarefas (estilo Windows 11) para GNOME Shell 50
//
// Ajusta a Visão geral do próprio GNOME em vez de reescrevê-la:
//  - troca o gerenciador de layout do ControlsManager por uma subclasse que
//    respeita a barra de tarefas (taskbar@local, em qualquer borda), esconde o
//    dock e a fileira de miniaturas do GNOME e põe a nossa faixa de áreas de
//    trabalho embaixo;
//  - fundo de papel de parede desfocado e escurecido; os "cartões" de área de
//    trabalho do GNOME ficam transparentes no seletor de janelas;
//  - as prévias de janelas viram cartões (ícone + título em cima, X ao passar
//    o mouse).
// Ao desativar, tudo volta ao original.

import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

const TASKBAR_UUID = 'taskbar@local';
const WM_PREFS = 'org.gnome.desktop.wm.preferences';

const CARD_HEADER = 32;     // altura do cabeçalho dos cartões de janela (px lógicos)
const CARD_PAD = 8;         // borda do cartão em volta da janela
const HOVER_DELAY = 250;    // ms parado sobre uma miniatura até mostrar a área
const LEAVE_DELAY = 200;    // ms fora da faixa até voltar para a área atual

function scaleFactor() {
    return St.ThemeContext.get_for_stage(global.stage).scale_factor;
}

function now() {
    return global.display.get_current_time_roundtrip();
}

function lerp(a, b, t) {
    return a + (b - a) * t;
}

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

// 0 no estado oculto e na grade de apps, 1 no seletor de janelas
function pickerProgress(value) {
    return value <= ControlsState.WINDOW_PICKER
        ? value
        : Math.max(0, ControlsState.APP_GRID - value);
}

// Área de trabalho "vazia" pelas regras das áreas dinâmicas do GNOME
function isEmpty(ws) {
    return !ws.list_windows().some(w => !w.is_on_all_workspaces());
}

// ---------------------------------------------------------------------------
// Layout da Visão geral: subclasse do ControlsManagerLayout do GNOME (a classe
// não é exportada; vem do próprio objeto). Registrada uma vez por carga.

let TaskViewLayout = null;

function layoutClassFor(Base) {
    if (TaskViewLayout && Object.getPrototypeOf(TaskViewLayout.prototype) === Base.prototype)
        return TaskViewLayout;

    TaskViewLayout = GObject.registerClass(
    class TaskViewLayout extends Base {
        _init(tv, ...args) {
            super._init(...args);
            this._tv = tv;
        }

        vfunc_allocate(container, box) {
            const tv = this._tv;
            const area = tv.freeArea(this._workAreaBox);
            const x0 = area.x1, y0 = area.y1;
            const width = area.get_width(), height = area.get_height();
            const spacing = Math.round(height * 0.02);
            const sf = scaleFactor();
            const cb = new Clutter.ActorBox();
            const alloc = (actor, x, y, w, h) => {
                cb.set_origin(Math.round(x), Math.round(y));
                cb.set_size(Math.max(0, Math.round(w)), Math.max(0, Math.round(h)));
                actor.allocate(cb);
            };

            // Fundo clicável (fecha a visão)
            alloc(tv.catcher, 0, 0, box.get_width(), box.get_height());

            // Busca
            const [searchH] = this._searchEntry.get_preferred_height(width);
            alloc(this._searchEntry, x0, y0 + spacing, width, searchH);
            const searchSpace = tv.searchMode === 'show' ? searchH + spacing : 0;
            const top = y0 + spacing + searchSpace;

            // Dock do GNOME (só se pedido), colado na barra
            let bottom = area.y2;
            let dashH = 0;
            if (this._dash.visible) {
                const maxDashH = Math.round(box.get_height() * 0.16);
                this._dash.setMaxSize(width, maxDashH);
                [, dashH] = this._dash.get_preferred_height(width);
                dashH = Math.min(dashH, maxDashH);
                alloc(this._dash, x0, bottom - dashH, width, dashH);
                bottom -= dashH;
            }

            // Faixa de áreas de trabalho
            if (tv.strip.actor.visible) {
                const [, stripH] = tv.strip.actor.get_preferred_height(width);
                alloc(tv.strip.actor, x0, bottom - spacing - stripH, width, stripH);
                bottom -= stripH + spacing;
            }
            tv.strip.setAvailableWidth(width);

            // Áreas de trabalho (janelas) em cada estado
            const header = tv.cards ? (CARD_HEADER + CARD_PAD) * sf : 0;
            const side = Math.round(width * 0.03);
            const gridTop = y0 + spacing + (tv.searchMode === 'off' ? 0 : searchH + spacing);
            const boxes = new Map();
            const mk = (x, y, w, h) => {
                const b = new Clutter.ActorBox();
                b.set_origin(Math.round(x), Math.round(y));
                b.set_size(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
                return b;
            };
            boxes.set(ControlsState.HIDDEN, this._workAreaBox.copy());
            boxes.set(ControlsState.WINDOW_PICKER,
                mk(x0 + side, top + header, width - 2 * side, bottom - spacing - top - header));
            boxes.set(ControlsState.APP_GRID, mk(x0, gridTop, width, height * 0.15));
            this._cachedWorkspaceBoxes = boxes;

            const params = this._stateAdjustment.getStateTransitionParams();
            const pick = (fn, ...rest) => params.transitioning
                ? fn(params.initialState, ...rest).interpolate(fn(params.finalState, ...rest), params.progress)
                : fn(params.currentState, ...rest);
            this._workspacesDisplay.allocate(pick(s => boxes.get(s)));

            // Grade de apps (Super+A)
            if (this._appDisplay.visible) {
                const g = boxes.get(ControlsState.APP_GRID);
                const appBox = s => {
                    const y = s === ControlsState.APP_GRID ? g.y2 + spacing : box.y2;
                    return mk(x0, y, width, area.y2 - dashH - spacing - (g.y2 + spacing));
                };
                this._appDisplay.allocate(pick(appBox));
            }

            // Resultados da busca
            const sTop = y0 + spacing + searchH + spacing;
            alloc(this._searchController, x0, sTop, width, area.y2 - dashH - spacing - sTop);

            this._runPostAllocation();
        }
    });
    return TaskViewLayout;
}

// ---------------------------------------------------------------------------
// Fundo: papel de parede de cada monitor, desfocado, com um véu por cima.
// Fica no fundo do overviewGroup; o desfoque (modo ACTOR) é calculado uma vez
// e reaproveitado enquanto o papel de parede não muda.

class Backdrop {
    constructor(tv) {
        this._tv = tv;
        this.actor = new Clutter.Actor({name: 'tv-backdrop'});
        this._monitors = [];
        Main.layoutManager.overviewGroup.insert_child_below(this.actor, null);
        this._build();
    }

    _build() {
        this.actor.destroy_all_children();
        this._monitors.forEach(m => m.bgManager.destroy());
        this._monitors = [];
        for (const mon of Main.layoutManager.monitors) {
            const group = new St.Widget({
                x: mon.x, y: mon.y, width: mon.width, height: mon.height,
                clip_to_allocation: true,
            });
            const wall = new Meta.BackgroundGroup({x_expand: true, y_expand: true, width: mon.width, height: mon.height});
            group.add_child(wall);
            const bgManager = new Background.BackgroundManager({
                container: wall,
                monitorIndex: mon.index,
                controlPosition: false,
                useContentSize: false,
            });
            const sizeBg = () => bgManager.backgroundActor?.set_size(mon.width, mon.height);
            sizeBg();
            bgManager.connect('changed', sizeBg);
            const dark = new St.Widget({style_class: 'tv-veil tv-veil-dark', width: mon.width, height: mon.height});
            const light = new St.Widget({style_class: 'tv-veil tv-veil-light', width: mon.width, height: mon.height});
            group.add_child(dark);
            group.add_child(light);
            this.actor.add_child(group);
            this._monitors.push({group, wall, bgManager, dark, light});
        }
        this.sync();
    }

    rebuild() {
        this._build();
    }

    // Aplica modo, desfoque e véu
    sync() {
        const tv = this._tv;
        const mode = tv.bgMode;
        this.actor.visible = mode !== 'gnome';
        const radius = mode === 'blur' ? tv.settings.get_int('blur-radius') : 0;
        const dim = tv.settings.get_int('dim') / 100;
        for (const m of this._monitors) {
            let fx = m.wall.get_effect('tv-blur');
            if (radius > 0) {
                if (!fx) {
                    fx = new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR});
                    m.wall.add_effect_with_name('tv-blur', fx);
                }
                fx.radius = radius * scaleFactor();
                fx.brightness = 1.0;
            } else if (fx) {
                m.wall.remove_effect(fx);
            }
            m.dark.style = `background-color: rgba(16, 16, 18, ${dim.toFixed(2)});`;
            m.light.style = `background-color: rgba(243, 243, 243, ${Math.min(0.9, dim * 1.4).toFixed(2)});`;
        }
        this.syncState();
    }

    // Véu claro só no seletor de janelas: a grade de apps e a busca do GNOME
    // têm texto branco, então ali o véu passa a ser escuro.
    syncState() {
        const tv = this._tv;
        const light = tv.theme === 'light';
        const p = light && !tv.searchActive ? pickerProgress(tv.stateValue) : 0;
        for (const m of this._monitors) {
            m.light.opacity = Math.round(255 * p);
            m.dark.opacity = light ? Math.round(255 * (1 - p)) : 255;
        }
    }

    destroy() {
        this._monitors.forEach(m => m.bgManager.destroy());
        this._monitors = [];
        this.actor.destroy();
    }
}

// ---------------------------------------------------------------------------
// Cartões de janela: cabeçalho (ícone, título, X) em cima de cada prévia.

function decorateWindowPreview(tv, clone) {
    const sf = scaleFactor();
    const H = CARD_HEADER * sf, P = CARD_PAD * sf;
    const wc = clone.window_container;
    const app = Shell.WindowTracker.get_default().get_window_app(clone.metaWindow);

    // Cartão atrás da janela, do tamanho dela mais a borda e o cabeçalho
    const card = new St.BoxLayout({
        style_class: 'tv-card',
        orientation: Clutter.Orientation.VERTICAL,
        reactive: true,
        track_hover: true,
    });
    const bind = (coordinate, offset) =>
        card.add_constraint(new Clutter.BindConstraint({source: wc, coordinate, offset}));
    bind(Clutter.BindCoordinate.X, -P);
    bind(Clutter.BindCoordinate.Y, -(P + H));
    bind(Clutter.BindCoordinate.WIDTH, 2 * P);
    bind(Clutter.BindCoordinate.HEIGHT, 2 * P + H);

    const header = new St.BoxLayout({style_class: 'tv-card-header', x_expand: true, height: H});
    if (app)
        header.add_child(app.create_icon_texture(16));
    const title = label(clone._getCaption(), 'tv-card-title', {x_expand: true});
    header.add_child(title);
    const close = new St.Button({
        style_class: 'tv-card-close',
        child: new St.Icon({icon_name: 'window-close-symbolic', style_class: 'tv-card-close-icon'}),
        accessible_name: 'Fechar janela',
        y_align: Clutter.ActorAlign.CENTER,
        opacity: 0,
        visible: false,
    });
    close.connect('clicked', () => clone._deleteAll());
    header.add_child(close);
    card.add_child(header);
    clone.insert_child_below(card, null);

    // O GNOME atualiza o título em this._title e testa o ponteiro em
    // this._closeButton; os nossos fazem esse papel.
    clone._icon.visible = false;
    clone._title.visible = false;
    clone._closeButton.visible = false;
    clone._title = title;
    clone._closeButton = close;
    clone.label_actor = title;

    // Espaço que o layout do GNOME reserva em volta de cada janela
    clone.chromeHeights = () => [P + H, P];
    clone.chromeWidths = () => [P, P];
    clone.overlapHeights = () => [0, 0];

    // Destaque ao passar o mouse, sem aumentar a janela
    clone.showOverlay = function (animate) {
        if (!this._overlayEnabled || this._overlayShown)
            return;
        this._overlayShown = true;
        this._restack();
        card.add_style_pseudo_class('hover');
        if (this._windowCanClose()) {
            close.show();
            close.ease({opacity: 255, duration: animate ? 150 : 0, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
        this.emit('show-chrome');
    };
    clone.hideOverlay = function (animate) {
        if (!this._overlayShown || (this._overlayEnabled && (card.hover || close.hover) && !this.inDrag))
            return;
        this._overlayShown = false;
        this._restack();
        card.remove_style_pseudo_class('hover');
        close.ease({
            opacity: 0,
            duration: animate ? 150 : 0,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => close.hide(),
        });
    };
    let leaveId = 0;
    card.connect('notify::hover', () => {
        if (card.hover) {
            clone.showOverlay(true);
            return;
        }
        if (leaveId)
            GLib.source_remove(leaveId);
        leaveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            leaveId = 0;
            if (!clone['has-pointer'] && !card.hover)
                clone.hideOverlay(true);
            return GLib.SOURCE_REMOVE;
        });
    });
    // O GNOME dá o foco à janela sob o mouse; o anel de foco é só para o teclado
    clone.connect('key-focus-in', () => {
        if (!clone['has-pointer'] && !card.hover)
            card.add_style_pseudo_class('focus');
    });
    clone.connect('key-focus-out', () => card.remove_style_pseudo_class('focus'));

    // O cartão vem antes da janela na ordem dos filhos (para ficar atrás dela)
    // e por isso é alocado antes: sem isto, ao fim de uma animação ele ficaria
    // com o tamanho do quadro anterior.
    let later = 0;
    const laters = global.compositor.get_laters();
    wc.connectObject('notify::allocation', () => {
        if (later)
            return;
        later = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            later = 0;
            card.queue_relayout();
            return GLib.SOURCE_REMOVE;
        });
    }, card);
    clone.connect('destroy', () => {
        if (leaveId)
            GLib.source_remove(leaveId);
        if (later)
            laters.remove(later);
    });
    clone._tvCard = card;
}

// ---------------------------------------------------------------------------
// Faixa de áreas de trabalho

class WorkspaceStrip {
    constructor(tv) {
        this._tv = tv;
        this._items = [];
        this._hoverId = 0;
        this._leaveId = 0;
        this._menu = null;
        this._menuManager = null;
        this._availWidth = 0;
        this._built = false;

        // A raiz ocupa a largura toda; o painel fica centralizado nela
        this.actor = new St.Widget({
            name: 'tvStripRoot',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
        });
        this.panel = new St.BoxLayout({
            style_class: 'tv-strip',
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            x_expand: true,
            y_expand: true,
        });
        this.actor.add_child(this.panel);
        this.panel.connect('notify::hover', () => this._onPanelHover());
    }

    get items() { return this._items; }

    get hovered() { return this.panel.hover; }

    setAvailableWidth(w) {
        if (Math.abs(w - this._availWidth) < 1)
            return;
        this._availWidth = w;
        if (this._built)
            this._queueRebuild();
    }

    _queueRebuild() {
        if (this._rebuildId)
            return;
        this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._rebuildId = 0;
            if (this._built)
                this.build();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Áreas mostradas: com áreas dinâmicas, a última vazia (que o GNOME
    // sempre mantém) é o "+ Nova área de trabalho".
    visibleWorkspaces() {
        const wm = global.workspace_manager;
        const list = [];
        for (let i = 0; i < wm.n_workspaces; i++)
            list.push(wm.get_workspace_by_index(i));
        const last = list[list.length - 1];
        if (Meta.prefs_get_dynamic_workspaces() && list.length > 1 && last && !last.active &&
            last !== this._tv.committed && isEmpty(last))
            list.pop();
        return list;
    }

    _thumbSize(count) {
        const sf = scaleFactor();
        const mon = Main.layoutManager.primaryMonitor;
        let h = this._tv.settings.get_int('strip-size') * sf;
        let w = h * mon.width / mon.height;
        // não passar da largura disponível (itens + "Nova área")
        const extra = 28 * sf;      // padding + espaçamento de cada item
        const avail = (this._availWidth || mon.width) * 0.94 - 24 * sf;
        const need = (count + 1) * (w + extra);
        if (need > avail) {
            const k = Math.max(0.4, avail / need);
            w *= k;
            h *= k;
        }
        return [Math.round(w), Math.round(h)];
    }

    build() {
        this.clear();
        this._built = true;
        const list = this.visibleWorkspaces();
        const [w, h] = this._thumbSize(list.length);
        list.forEach((ws, i) => {
            const item = this._makeItem(ws, i, w, h);
            this.panel.add_child(item.actor);
            this._items.push(item);
        });
        const add = this._makeNewItem(w, h);
        this.panel.add_child(add.actor);
        this._newItem = add;
        this.syncActive();
    }

    clear() {
        this._closeMenu();
        this._clearHover();
        this._clearLeave();
        if (this._rebuildId) {
            GLib.source_remove(this._rebuildId);
            this._rebuildId = 0;
        }
        this._items = [];
        this._newItem = null;
        this.panel.destroy_all_children();
        this._built = false;
    }

    get built() { return this._built; }

    rebuild() {
        if (this._built)
            this.build();
    }

    syncActive() {
        for (const item of this._items) {
            const active = item.ws.active;
            if (active)
                item.actor.add_style_class_name('tv-ws-current');
            else
                item.actor.remove_style_class_name('tv-ws-current');
        }
    }

    syncNames() {
        this._items.forEach(item => {
            if (!item.editing)
                item.name.text = this._tv.workspaceName(item.ws.index());
        });
    }

    _thumbFrame(w, h) {
        return new St.Widget({
            style_class: 'tv-ws-thumb',
            width: w,
            height: h,
            clip_to_allocation: true,
            layout_manager: new Clutter.FixedLayout(),
        });
    }

    _makeItem(ws, index, w, h) {
        const tv = this._tv;
        const mon = Main.layoutManager.primaryMonitor;
        const actor = new St.BoxLayout({
            style_class: 'tv-ws',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
        });
        const item = {ws, actor, editing: false};

        // Nome + X
        const header = new St.BoxLayout({style_class: 'tv-ws-header', x_expand: true});
        item.name = label(tv.workspaceName(index), 'tv-ws-name', {x_expand: true});
        header.add_child(item.name);
        item.close = new St.Button({
            style_class: 'tv-ws-close',
            child: new St.Icon({icon_name: 'window-close-symbolic', style_class: 'tv-ws-close-icon'}),
            accessible_name: 'Fechar área de trabalho',
            opacity: 0,
            y_align: Clutter.ActorAlign.CENTER,
        });
        item.close.connect('clicked', () => tv.closeWorkspace(ws));
        header.add_child(item.close);
        actor.add_child(header);
        item.header = header;

        // Miniatura: papel de parede + janelas (miniatura do próprio GNOME)
        const frame = this._thumbFrame(w, h);
        const wall = new Meta.BackgroundGroup({width: w, height: h});
        frame.add_child(wall);
        item.bgManager = new Background.BackgroundManager({
            container: wall,
            monitorIndex: mon.index,
            controlPosition: false,
            useContentSize: false,
        });
        // o conteúdo do papel de parede é desenhado no tamanho do monitor;
        // a miniatura é o mesmo ator em escala
        const sizeBg = () => {
            const bg = item.bgManager.backgroundActor;
            if (!bg)
                return;
            bg.set_size(mon.width, mon.height);
            bg.set_scale(w / mon.width, h / mon.height);
            const rect = new Graphene.Rect();
            rect.init(0, 0, mon.width, mon.height);
            bg.content.set_rounded_clip_bounds(rect);
            bg.content.rounded_clip_radius = 4 * scaleFactor() * mon.width / w;
        };
        sizeBg();
        item.bgManager.connect('changed', sizeBg);

        const thumb = new WorkspaceThumbnail.WorkspaceThumbnail(ws, mon.index);
        thumb.setPorthole(mon.x, mon.y, mon.width, mon.height);
        thumb.set_size(w, h);
        thumb.setScale(w / mon.width, h / mon.height);
        // os cliques e o arrastar ficam com o botão; a miniatura só desenha
        Shell.util_set_hidden_from_pick(thumb, true);
        frame.add_child(thumb);
        item.thumb = thumb;

        const ring = new St.Widget({style_class: 'tv-ws-ring', width: w, height: h});
        frame.add_child(ring);

        const button = new St.Button({
            style_class: 'tv-ws-button',
            child: frame,
            can_focus: true,
            accessible_name: tv.workspaceName(index),
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
        });
        button.connect('clicked', (_b, b) => {
            if (b === 3)
                this._showMenu(item);
            else
                tv.switchTo(ws, true);
        });
        // soltar janelas na miniatura move para essa área
        button._delegate = {
            handleDragOver: (source, a, _x, _y, time) => thumb.handleDragOverInternal(source, a, time),
            acceptDrop: (source, a, _x, _y, time) => thumb.acceptDropInternal(source, a, time),
        };
        actor.add_child(button);
        item.button = button;

        // Clique direito no nome também abre o menu
        actor.connect('button-press-event', (_a, ev) => {
            const target = global.stage.get_event_actor(ev);
            if (ev.get_button() !== 3 || ![actor, header, item.name].includes(target))
                return Clutter.EVENT_PROPAGATE;
            this._showMenu(item);
            return Clutter.EVENT_STOP;
        });

        actor.connect('notify::hover', () => this._onItemHover(item));
        actor.connect('destroy', () => {
            item.bgManager.destroy();
            item.bgManager = null;
        });
        return item;
    }

    _makeNewItem(w, h) {
        const tv = this._tv;
        const actor = new St.BoxLayout({
            style_class: 'tv-ws tv-ws-new',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
        });
        const header = new St.BoxLayout({style_class: 'tv-ws-header', x_expand: true});
        header.add_child(label('', 'tv-ws-name', {x_expand: true}));
        // mantém a altura igual à dos outros (X invisível)
        header.add_child(new St.Widget({style_class: 'tv-ws-close', opacity: 0}));
        actor.add_child(header);

        const frame = this._thumbFrame(w, h);
        frame.layout_manager = new Clutter.BinLayout();
        const box = new St.BoxLayout({
            style_class: 'tv-ws-new-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        box.add_child(new St.Icon({icon_name: 'list-add-symbolic', style_class: 'tv-ws-new-icon', x_align: Clutter.ActorAlign.CENTER}));
        const text = label('Nova área de trabalho', 'tv-ws-new-label', {x_align: Clutter.ActorAlign.CENTER});
        text.clutter_text.line_wrap = true;
        text.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        text.clutter_text.line_alignment = Pango.Alignment.CENTER;
        box.add_child(text);
        frame.add_child(box);

        const button = new St.Button({
            style_class: 'tv-ws-button',
            child: frame,
            can_focus: true,
            accessible_name: 'Nova área de trabalho',
        });
        button.connect('clicked', () => tv.addWorkspace());
        // soltar uma janela aqui cria uma área nova com ela
        button._delegate = {
            handleDragOver: source => source.metaWindow ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.CONTINUE,
            acceptDrop: source => {
                if (!source.metaWindow)
                    return false;
                const ws = tv.addWorkspace(false);
                if (!ws)
                    return false;
                Main.moveWindowToMonitorAndWorkspace(source.metaWindow,
                    Main.layoutManager.primaryIndex, ws.index());
                return true;
            },
        };
        actor.add_child(button);
        return {actor, button};
    }

    // ---- passar o mouse: mostra as janelas da área -----------------------

    _onItemHover(item) {
        item.close.ease({
            opacity: item.actor.hover && this._tv.canClose() ? 255 : 0,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        item.close.reactive = item.actor.hover && this._tv.canClose();
        if (!item.actor.hover || !this._tv.settings.get_boolean('hover-switch'))
            return;
        this._clearHover();
        this._clearLeave();
        this._hoverId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_DELAY, () => {
            this._hoverId = 0;
            if (item.actor.hover && !item.ws.active && this._items.includes(item))
                this._tv.switchTo(item.ws, false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _onPanelHover() {
        if (this.panel.hover) {
            this._clearLeave();
            return;
        }
        this._clearHover();
        this._clearLeave();
        this._leaveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LEAVE_DELAY, () => {
            this._leaveId = 0;
            if (!this.panel.hover && !this._menu)
                this._tv.revertPreview();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearHover() {
        if (this._hoverId) {
            GLib.source_remove(this._hoverId);
            this._hoverId = 0;
        }
    }

    _clearLeave() {
        if (this._leaveId) {
            GLib.source_remove(this._leaveId);
            this._leaveId = 0;
        }
    }

    // ---- menu (clique direito) e renomear ---------------------------------

    _showMenu(item) {
        this._closeMenu();
        const tv = this._tv;
        const menu = new PopupMenu.PopupMenu(item.button, 0.5, St.Side.BOTTOM);
        menu.actor.add_style_class_name(`tv-menu ${tv.themeClasses}`);
        // a edição começa depois que o menu fecha (ele devolve o foco ao fechar)
        menu.addAction('Renomear', () => (this._renameAfterMenu = item));
        const i = item.ws.index();
        const n = global.workspace_manager.n_workspaces;
        const left = menu.addAction('Mover para a esquerda', () => tv.moveWorkspace(item.ws, -1));
        left.setSensitive(i > 0);
        const right = menu.addAction('Mover para a direita', () => tv.moveWorkspace(item.ws, 1));
        right.setSensitive(i < this._items.length - 1 && i < n - 1);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const close = menu.addAction('Fechar', () => tv.closeWorkspace(item.ws));
        close.setSensitive(tv.canClose());

        Main.uiGroup.add_child(menu.actor);
        this._menuManager = new PopupMenu.PopupMenuManager(item.button);
        this._menuManager.addMenu(menu);
        this._menu = menu;
        menu.connect('open-state-changed', (_m, open) => {
            if (open)
                return;
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                if (this._menu === menu)
                    this._closeMenu();
                const rename = this._renameAfterMenu;
                this._renameAfterMenu = null;
                if (rename)
                    this.startRename(rename);
                return GLib.SOURCE_REMOVE;
            });
        });
        menu.open(true);
    }

    _closeMenu() {
        const menu = this._menu;
        if (!menu)
            return;
        this._menu = null;
        this._menuManager?.removeMenu(menu);
        this._menuManager = null;
        menu.destroy();
    }

    get menu() { return this._menu; }

    startRename(item) {
        if (item.editing || !this._items.includes(item))
            return;
        item.editing = true;
        const entry = new St.Entry({
            style_class: 'tv-ws-entry',
            text: item.name.text,
            x_expand: true,
            can_focus: true,
        });
        item.name.hide();
        item.header.insert_child_above(entry, item.name);
        item.entry = entry;
        const finish = save => {
            if (!item.editing)
                return;
            item.editing = false;
            const text = entry.get_text().trim();
            item.entry = null;
            entry.destroy();
            item.name.show();
            if (save)
                this._tv.renameWorkspace(item.ws.index(), text);
        };
        entry.clutter_text.connect('activate', () => finish(true));
        entry.clutter_text.connect('key-press-event', (_t, ev) => {
            if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                finish(false);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        entry.grab_key_focus();
        entry.clutter_text.set_selection(0, -1);
        // clicar fora também salva
        entry.clutter_text.connect('key-focus-out', () => finish(true));
    }

    destroy() {
        this.clear();
        this.actor.destroy();
    }
}

// ---------------------------------------------------------------------------

class TaskView {
    constructor(ext) {
        this.ext = ext;
        this.settings = ext.getSettings();
        this.iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this.wmPrefs = new Gio.Settings({schema_id: WM_PREFS});
        this._inj = new InjectionManager();
        this._appliedClasses = [];
        this._committed = null;

        const controls = Main.overview._overview.controls;
        this._controls = controls;
        this._stateAdj = controls._stateAdjustment;
        this._search = controls._searchController;

        // Elementos nossos dentro do ControlsManager
        this.catcher = new St.Widget({name: 'tvCatcher', reactive: true});
        const click = new Clutter.ClickGesture({required_button: Clutter.BUTTON_PRIMARY});
        click.connect('recognize', () => {
            if (Math.abs(this.stateValue - ControlsState.WINDOW_PICKER) < 0.01 && !this.searchActive)
                Main.overview.hide();
        });
        this.catcher.add_action(click);
        controls.insert_child_below(this.catcher, null);

        this.strip = new WorkspaceStrip(this);
        this.strip.actor.visible = this.settings.get_boolean('show-strip');
        controls.add_child(this.strip.actor);

        // Layout próprio no lugar do original
        this._origLayout = controls.layout_manager;
        const Cls = layoutClassFor(this._origLayout.constructor);
        this._layout = new Cls(this,
            controls._searchEntryBin, controls._appDisplay, controls._workspacesDisplay,
            controls._thumbnailsBox, controls._searchController, controls.dash, this._stateAdj);
        controls.layout_manager = this._layout;

        this.backdrop = new Backdrop(this);

        // Dock e miniaturas do GNOME: ocultos enquanto estivermos ativos
        this._dashWasVisible = controls.dash.visible;
        controls.dash.connectObject('notify::visible', () => this._syncDash(), this);
        controls._thumbnailsBox.connectObject('notify::visible', () => {
            if (controls._thumbnailsBox.visible)
                controls._thumbnailsBox.hide();
        }, this);
        controls._thumbnailsBox.hide();

        this._patch();
        this._applySearch();
        this._syncDash();
        this._applyTheme();

        // Sinais
        this.settings.connectObject('changed', (_s, key) => this._onSetting(key), this);
        this.iface.connectObject('changed::color-scheme', () => this._applyTheme(), this);
        this.wmPrefs.connectObject('changed::workspace-names', () => this.strip.syncNames(), this);
        this._stateAdj.connectObject('notify::value', () => this._syncState(), this);
        this._search.connectObject('notify::search-active', () => this._onSearchActive(), this);
        Main.overview.connectObject(
            'showing', () => this._onShowing(),
            'hiding', () => this._onHiding(),
            'hidden', () => this._onHidden(),
            this);
        const wm = global.workspace_manager;
        wm.connectObject(
            'notify::n-workspaces', () => this._onWorkspacesChanged(),
            'workspaces-reordered', () => this._onWorkspacesChanged(),
            'active-workspace-changed', () => this._onActiveChanged(),
            this);
        global.display.connectObject('workareas-changed', () => this._layout.layout_changed(), this);
        Main.layoutManager.connectObject('monitors-changed', () => {
            this.backdrop.rebuild();
            this.strip.rebuild();
        }, this);
        St.ThemeContext.get_for_stage(global.stage).connectObject('notify::scale-factor', () => {
            this.backdrop.rebuild();
            this.strip.rebuild();
        }, this);

        if (Main.overview.visible) {
            this._onShowing();
            this._refreshViews();
        }
        this._syncState();
    }

    // ---- estado ------------------------------------------------------------

    get stateValue() { return this._stateAdj.value; }

    // área escolhida (a que fica ao tirar o mouse da faixa)
    get committed() { return this._committed; }

    get searchActive() { return this._search.searchActive; }

    get searchMode() {
        const m = this.settings.get_string('search');
        return ['off', 'type', 'show'].includes(m) ? m : 'off';
    }

    get bgMode() {
        const m = this.settings.get_string('background');
        return ['blur', 'dim', 'gnome'].includes(m) ? m : 'blur';
    }

    get cards() { return this.settings.get_boolean('window-cards'); }

    get theme() { return resolveTheme(this.settings.get_string('theme'), this.iface); }

    get themeClasses() {
        const blue = this.settings.get_string('accent') === 'blue';
        return `tv-${this.theme}${blue ? ' tv-accent-blue' : ''}`;
    }

    // Área livre do monitor principal (relativa a ele): a área de trabalho
    // do GNOME menos a barra de tarefas, mesmo se ela se ocultar sozinha.
    freeArea(workAreaBox) {
        const a = workAreaBox.copy();
        const bar = Main.extensionManager.lookup(TASKBAR_UUID)?.stateObj?.taskbar?.primaryBar;
        const mon = Main.layoutManager.primaryMonitor;
        if (!bar || !mon || !bar.visible || !bar.get_stage() || bar.monitorIndex !== mon.index)
            return a;
        const [bx, by] = bar.get_transformed_position();
        const [bw, bh] = bar.get_transformed_size();
        const x = bx - mon.x, y = by - mon.y;
        switch (bar.tbSide) {
        case 'top':
            a.y1 = Math.max(a.y1, Math.min(y + bh, mon.height / 3));
            break;
        case 'left':
            a.x1 = Math.max(a.x1, Math.min(x + bw, mon.width / 3));
            break;
        case 'right':
            a.x2 = Math.min(a.x2, Math.max(x, mon.width * 2 / 3));
            break;
        default:
            a.y2 = Math.min(a.y2, Math.max(y, mon.height * 2 / 3));
        }
        return a;
    }

    _syncState() {
        const p = pickerProgress(this.stateValue);
        const strip = this.strip.actor;
        if (!strip.get_transition('opacity'))
            strip.opacity = this.searchActive ? 0 : Math.round(255 * p);
        strip.translation_y = Math.round((1 - p) * strip.height * 0.6);
        strip.reactive = p > 0.5;
        this.backdrop.syncState();
    }

    _onSearchActive() {
        const active = this.searchActive;
        if (this.searchMode === 'type') {
            this._controls._searchEntryBin.ease({
                opacity: active ? 255 : 0,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        this.strip.actor.ease({
            opacity: active ? 0 : Math.round(255 * pickerProgress(this.stateValue)),
            duration: 200,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this.backdrop.syncState();
    }

    _onShowing() {
        this._committed = global.workspace_manager.get_active_workspace();
        if (this.settings.get_boolean('show-strip'))
            this.strip.build();
        this.strip.actor.visible = this.settings.get_boolean('show-strip');
        this._syncState();
    }

    _onHiding() {
        // Esc com o mouse na faixa: volta para a área em que estava
        if (this.strip.hovered)
            this.revertPreview();
    }

    _onHidden() {
        this.strip.clear();
        this._committed = null;
    }

    // As views do GNOME reordenam as áreas depois de nós; a opacidade das
    // vizinhas é recalculada em seguida.
    _onWorkspacesChanged() {
        this.strip.rebuild();
        if (this._wsIdle)
            return;
        this._wsIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._wsIdle = 0;
            this._syncWorkspaceBackgrounds();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onActiveChanged() {
        this.strip.syncActive();
        // Áreas dinâmicas: a última vazia aparece/some conforme a área ativa
        if (this.strip.built && this.strip.items.length !== this.strip.visibleWorkspaces().length)
            this.strip.rebuild();
    }

    // ---- áreas de trabalho ---------------------------------------------------

    workspaceName(index) {
        const names = this.wmPrefs.get_strv('workspace-names');
        return names[index]?.trim() || `Área de trabalho ${index + 1}`;
    }

    renameWorkspace(index, text) {
        const names = this.wmPrefs.get_strv('workspace-names');
        while (names.length <= index)
            names.push('');
        names[index] = text === `Área de trabalho ${index + 1}` ? '' : text;
        while (names.length && !names[names.length - 1])
            names.pop();
        this.wmPrefs.set_strv('workspace-names', names);
    }

    // commit = escolha definitiva (clique); senão é só a prévia do hover
    switchTo(ws, commit) {
        if (commit)
            this._committed = ws;
        if (!ws.active)
            ws.activate(now());
        if (commit)
            Main.overview.hide();
    }

    revertPreview() {
        const c = this._committed;
        if (!c || !Main.overview.visible)
            return;
        const wm = global.workspace_manager;
        const still = c.index() >= 0 && c.index() < wm.n_workspaces && wm.get_workspace_by_index(c.index()) === c;
        if (still && !c.active)
            c.activate(now());
    }

    commitActive() {
        this._committed = global.workspace_manager.get_active_workspace();
    }

    _setStaticCount() {
        if (!Meta.prefs_get_dynamic_workspaces())
            this.wmPrefs.set_int('num-workspaces', global.workspace_manager.n_workspaces);
    }

    // Cria uma área. Com áreas dinâmicas o GNOME só mantém uma área vazia se
    // ela for a última ou a atual, então a nova vira a atual.
    addWorkspace(activate = true) {
        const wm = global.workspace_manager;
        const n = wm.n_workspaces;
        const last = wm.get_workspace_by_index(n - 1);
        let ws;
        if (Meta.prefs_get_dynamic_workspaces() && last && isEmpty(last) && !last.active) {
            ws = last;
        } else {
            ws = wm.append_new_workspace(false, now());
            this._setStaticCount();
        }
        if (activate || Meta.prefs_get_dynamic_workspaces()) {
            if (activate)
                this._committed = ws;
            if (activate && !ws.active)
                ws.activate(now());
        }
        this.strip.rebuild();
        return ws;
    }

    canClose() {
        return this.strip.visibleWorkspaces().length > 1;
    }

    // Fecha a área; as janelas dela vão para a vizinha (à esquerda, se houver)
    closeWorkspace(ws) {
        if (!this.canClose())
            return;
        const wm = global.workspace_manager;
        const idx = ws.index();
        if (idx < 0)
            return;
        const target = wm.get_workspace_by_index(idx > 0 ? idx - 1 : idx + 1);
        for (const w of ws.list_windows()) {
            if (!w.is_on_all_workspaces())
                w.change_workspace(target);
        }
        if (ws.active || this._committed === ws) {
            this._committed = target;
            target.activate(now());
        }
        // nomes acompanham as áreas
        const names = this.wmPrefs.get_strv('workspace-names');
        if (idx < names.length) {
            names.splice(idx, 1);
            while (names.length && !names[names.length - 1])
                names.pop();
            this.wmPrefs.set_strv('workspace-names', names);
        }
        wm.remove_workspace(ws, now());
        this._setStaticCount();
        this.strip.rebuild();
    }

    moveWorkspace(ws, delta) {
        const wm = global.workspace_manager;
        const from = ws.index();
        const to = from + delta;
        if (to < 0 || to >= wm.n_workspaces)
            return;
        const names = this.wmPrefs.get_strv('workspace-names');
        while (names.length <= Math.max(from, to))
            names.push('');
        [names[from], names[to]] = [names[to], names[from]];
        while (names.length && !names[names.length - 1])
            names.pop();
        this.wmPrefs.set_strv('workspace-names', names);
        wm.reorder_workspace(ws, to);
    }

    // ---- injeções no GNOME ---------------------------------------------------

    _patch() {
        const tv = this;

        // Cartões de área do GNOME transparentes no seletor de janelas (o nosso
        // fundo aparece por trás); na grade de apps eles voltam ao normal.
        this._inj.overrideMethod(Workspace.WorkspaceBackground.prototype, '_updateBorderRadius',
            orig => function (...args) {
                orig.call(this, ...args);
                this.opacity = tv.bgMode === 'gnome'
                    ? 255 : Math.round(255 * (1 - this._stateAdjustment.value));
            });

        // Só a área atual aparece; as vizinhas somem em vez de espiar dos lados
        this._inj.overrideMethod(WorkspacesView.WorkspacesView.prototype, '_updateWorkspacesState',
            orig => function (...args) {
                orig.call(this, ...args);
                tv._syncNeighbors(this);
            });

        // Prévias de janela: cartões e "clique numa janela confirma a área"
        this._inj.overrideMethod(Workspace.Workspace.prototype, '_addWindowClone',
            orig => function (metaWindow) {
                const clone = orig.call(this, metaWindow);
                clone.connect('selected', () => tv.commitActive());
                if (tv.cards)
                    decorateWindowPreview(tv, clone);
                return clone;
            });
    }

    _syncNeighbors(view) {
        const adj = view._scrollAdjustment;
        const fade = this.bgMode !== 'gnome';
        view._workspaces.forEach((w, i) => {
            const d = Math.min(1, Math.abs(adj.value - i));
            const mode = w.stateAdjustment.value;
            w.opacity = fade ? Math.round(255 * (1 - d * mode)) : 255;
            w._container.reactive = !fade || d < 0.5 || mode < 0.5;
        });
    }

    // Recria as áreas da Visão geral aberta (para aplicar/remover os cartões)
    _refreshViews() {
        if (Main.overview.visible)
            this._controls._workspacesDisplay._updateWorkspacesViews();
    }

    _forEachWorkspaceActor(fn) {
        for (const v of this._controls._workspacesDisplay._workspacesViews ?? []) {
            const view = v._workspacesView ?? v;
            for (const w of view._workspaces ?? (view._workspace ? [view._workspace] : []))
                fn(w);
            if (view instanceof WorkspacesView.WorkspacesView)
                this._syncNeighbors(view);
        }
    }

    _syncWorkspaceBackgrounds() {
        this._forEachWorkspaceActor(w => w._background?._updateBorderRadius());
    }

    // ---- configurações -----------------------------------------------------

    _onSetting(key) {
        switch (key) {
        case 'theme':
        case 'accent':
            this._applyTheme();
            break;
        case 'background':
        case 'blur-radius':
        case 'dim':
            this.backdrop.sync();
            this._syncWorkspaceBackgrounds();
            break;
        case 'window-cards':
            this._applyTheme();
            this._refreshViews();
            this._layout.layout_changed();
            break;
        case 'search':
            this._applySearch();
            break;
        case 'show-dash':
            this._syncDash();
            break;
        case 'show-strip':
            if (Main.overview.visible)
                this._onShowing();
            this._layout.layout_changed();
            break;
        case 'strip-size':
            this.strip.rebuild();
            break;
        }
    }

    _applyTheme() {
        const group = Main.layoutManager.overviewGroup;
        this._appliedClasses.forEach(c => group.remove_style_class_name(c));
        const classes = ['tv-overview', ...this.themeClasses.split(' ')];
        if (this.cards)
            classes.push('tv-cards');
        classes.forEach(c => group.add_style_class_name(c));
        this._appliedClasses = classes;
        this.backdrop.syncState();
        this.strip.rebuild();
    }

    _applySearch() {
        const mode = this.searchMode;
        const bin = this._controls._searchEntryBin;
        if (mode === 'off')
            this._search._shouldTriggerSearch = () => false;
        else
            delete this._search._shouldTriggerSearch;
        if (mode !== 'show' && this.searchActive)
            this._search.reset();
        bin.visible = mode !== 'off';
        bin.opacity = mode === 'type' && !this.searchActive ? 0 : 255;
        this._layout.layout_changed();
    }

    _syncDash() {
        const dash = this._controls.dash;
        const want = this.settings.get_boolean('show-dash');
        if (dash.visible !== want)
            dash.visible = want;
        this._layout?.layout_changed();
    }

    // ---- desativar ---------------------------------------------------------

    destroy() {
        const controls = this._controls;
        this.settings.disconnectObject(this);
        this.iface.disconnectObject(this);
        this.wmPrefs.disconnectObject(this);
        this._stateAdj.disconnectObject(this);
        this._search.disconnectObject(this);
        Main.overview.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        global.display.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        controls.dash.disconnectObject(this);
        controls._thumbnailsBox.disconnectObject(this);

        this._inj.clear();
        if (this._wsIdle)
            GLib.source_remove(this._wsIdle);

        // layout original de volta (e sem os sinais do nosso)
        controls.layout_manager = this._origLayout;
        for (const obj of [this._stateAdj, global.display, Main.layoutManager])
            obj.disconnectObject(this._layout);
        this._layout._tv = null;
        this._layout = null;
        this._origLayout.layout_changed();

        this.strip.destroy();
        this.catcher.destroy();
        this.backdrop.destroy();

        // busca, dock e miniaturas como antes
        delete this._search._shouldTriggerSearch;
        controls._searchEntryBin.remove_all_transitions();
        controls._searchEntryBin.visible = true;
        controls._searchEntryBin.opacity = 255;
        controls.dash.visible = this._dashWasVisible;
        controls._updateThumbnailsBox();

        const group = Main.layoutManager.overviewGroup;
        this._appliedClasses.forEach(c => group.remove_style_class_name(c));
        this._appliedClasses = [];

        // Visão geral aberta: recria as áreas sem as nossas mudanças
        if (Main.overview.visible) {
            controls._workspacesDisplay._updateWorkspacesViews();
            controls._update();
        }
    }
}

// ---------------------------------------------------------------------------

export default class TaskViewExtension extends Extension {
    get taskView() { return this._tv; }

    enable() {
        this._tv = new TaskView(this);
    }

    disable() {
        this._tv?.destroy();
        this._tv = null;
    }
}
