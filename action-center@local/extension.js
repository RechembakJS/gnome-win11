// Central de ações (estilo Windows 11) para GNOME Shell 50
//
// Reaproveita os próprios menus do GNOME, reorganizados e reestilizados:
//  - Configurações rápidas = Main.panel.statusArea.quickSettings.menu
//    (grade de blocos em 3 colunas, controles deslizantes embaixo e a linha
//    do sistema – bateria, configurações, bloquear, desligar – como rodapé);
//  - Central de notificações = Main.panel.statusArea.dateMenu.menu
//    (cartão de notificações com "Limpar tudo" e "Não perturbe" em cima,
//    cartão do calendário embaixo).
// Os painéis abrem colados na barra de tarefas (taskbar@local), do lado de
// dentro da tela, em qualquer borda; sem ela, no canto inferior direito.
// Ao desativar, tudo volta ao original.

import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {QuickToggle, QuickMenuToggle} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const THEME_BG = {dark: [36, 36, 38], light: [243, 243, 243]};
const SLIDE = 40;                   // distância da animação de abrir (px lógicos)
const QS_WIDTH = 360;               // largura das Configurações rápidas (px lógicos)
const NC_WIDTH = 360;               // largura da Central de notificações
const SHELL_KEYBINDINGS = 'org.gnome.shell.keybindings';

// Botões de alternar conhecidos: id (configuração hidden-toggles) ← nome da classe
const TOGGLE_IDS = [
    [/Wireless|Wifi/i, 'wifi'],
    [/Wired/i, 'wired'],
    [/Vpn/i, 'vpn'],
    [/Modem|Bluetooth.*Device|Wwan/i, 'mobile'],
    [/Bluetooth/i, 'bluetooth'],
    [/Rfkill/i, 'airplane'],
    [/DoNotDisturb/i, 'dnd'],
    [/DarkMode/i, 'dark'],
    [/NightLight/i, 'night-light'],
    [/PowerProfiles/i, 'power-mode'],
    [/KeyboardBrightness/i, 'keyboard'],
    [/Rotation/i, 'rotation'],
    [/Location/i, 'location'],
    [/BackgroundApps/i, 'background-apps'],
];

export function toggleId(item) {
    const name = item.constructor?.name ?? '';
    for (const [re, id] of TOGGLE_IDS) {
        if (re.test(name))
            return id;
    }
    return name || null;
}

function resolveTheme(setting, iface) {
    if (setting === 'light' || setting === 'dark')
        return setting;
    return iface.get_string('color-scheme') === 'prefer-dark' ? 'dark' : 'light';
}

function scaleFactor() {
    return St.ThemeContext.get_for_stage(global.stage).scale_factor;
}

// Barra do taskbar@local que contém o ator (expõe tbSide)
function barOf(actor) {
    for (let a = actor; a; a = a.get_parent()) {
        if (a.tbSide)
            return a;
    }
    return null;
}

function setClass(actor, cls, on) {
    if (on)
        actor.add_style_class_name(cls);
    else
        actor.remove_style_class_name(cls);
}

// ---------------------------------------------------------------------------
// Base: um menu do GNOME com posição, animação e tema próprios

class MenuSkin {
    constructor(ac, indicator, kind) {
        this.ac = ac;
        this.indicator = indicator;
        this.menu = indicator.menu;
        this.kind = kind;                   // 'qs' | 'nc'
        this._bp = this.menu._boxPointer;
        this._themeActor = this.menu.actor; // QS: widget com bp + overlay; NC: o próprio bp
        this._classes = [];
        this._side = 'bottom';
        this._anchored = false;

        // Posição própria (instância sobrepõe o método do protótipo)
        const bp = this._bp;
        bp._reposition = box => this._reposition(box);
        bp._updateFlip = () => {};

        this.menu.connectObject('open-state-changed', (_m, open) => {
            if (open)
                this._onOpened();
            else
                this._onClosed();
        }, this);

        this._themeActor.add_style_class_name('ac-panel');
        this._themeActor.add_style_class_name(`ac-${kind}`);
        this.menu.box.add_style_class_name('ac-box');
    }

    get isOpen() { return this.menu.isOpen; }

    // Lado de onde o painel desliza (o lado da barra, ou de baixo)
    _sideFor(source) {
        const bar = barOf(source);
        if (bar && source.mapped)
            return bar.tbSide;
        if (source?.mapped) {
            const mon = Main.layoutManager.findMonitorForActor(source) ?? Main.layoutManager.primaryMonitor;
            const [, sy] = source.get_transformed_position();
            return sy < mon.y + mon.height / 2 ? 'top' : 'bottom';
        }
        return 'bottom';
    }

    // Posição em coordenadas do palco para um painel w×h
    position(w, h) {
        const gap = this.ac.settings.get_int('gap') * scaleFactor();
        const src = this.menu.sourceActor;
        const mapped = src?.mapped && src !== this.ac.anchor;
        const bar = mapped ? barOf(src) : null;
        const mon = (mapped && Main.layoutManager.findMonitorForActor(src)) || Main.layoutManager.primaryMonitor;
        const clampX = x => Math.max(mon.x + gap, Math.min(x, mon.x + mon.width - w - gap));
        const clampY = y => Math.max(mon.y + gap, Math.min(y, mon.y + mon.height - h - gap));
        const right = mon.x + mon.width - w - gap;
        let x, y;
        if (bar) {
            const [bx, by] = bar.get_transformed_position();
            const [bw, bh] = bar.get_transformed_size();
            const [sx, sy] = src.get_transformed_position();
            const [, sh] = src.get_transformed_size();
            switch (bar.tbSide) {
            case 'top':
                [x, y] = [right, by + bh + gap];
                break;
            case 'left':
                [x, y] = [bx + bw + gap, clampY(sy + sh / 2 - h / 2)];
                break;
            case 'right':
                [x, y] = [bx - w - gap, clampY(sy + sh / 2 - h / 2)];
                break;
            default:
                [x, y] = [right, by - h - gap];
            }
            if (bar.tbSide === 'top' || bar.tbSide === 'bottom')
                x = clampX(Math.max(x, Math.min(sx, right)));
        } else if (mapped) {
            // barra superior do GNOME (sem a barra de tarefas): canto superior direito
            const [, sy] = src.get_transformed_position();
            const [, sh] = src.get_transformed_size();
            x = right;
            y = sy < mon.y + mon.height / 2 ? sy + sh + gap : sy - h - gap;
        } else {
            // sem barra visível: canto inferior direito, como no Windows 11
            const wa = Main.layoutManager.getWorkAreaForMonitor(mon.index);
            x = right;
            y = wa.y + wa.height - h - gap;
        }
        return [Math.round(x), Math.round(clampY(y))];
    }

    _reposition(box) {
        const bp = this._bp;
        // tamanho que está sendo alocado (o natural pode diferir quando o
        // texto das notificações quebra linha)
        const [w, h] = [box.get_width(), box.get_height()];
        const [sx, sy] = this.position(w, h);
        let parent = bp.get_parent();
        let ok = false, x = sx, y = sy;
        while (!ok && parent) {
            [ok, x, y] = parent.transform_stage_point(sx, sy);
            parent = parent.get_parent();
        }
        box.set_origin(Math.floor(x), Math.floor(y));
    }

    // Abrir pelo teclado sem o botão visível: usa a âncora invisível
    toggle() {
        if (this.menu.isOpen) {
            this.menu.close();
            return;
        }
        if (Main.overview.visible)
            Main.overview.hide();
        const src = this.menu.sourceActor;
        if (!src?.mapped) {
            this._anchored = true;
            this._origSource = src;
            this._bp.setPosition(this.ac.anchor, this._bp._arrowAlignment ?? 0.5);
        }
        this.menu.open(true);
        this.menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    _onOpened() {
        this.prepare();
        this.applyStyle();
        const src = this._anchored ? null : this.menu.sourceActor;
        this._side = this._sideFor(src);
        this._bp.queue_relayout();
        if (!this.ac.settings.get_boolean('animations'))
            return;
        // Desliza a partir da barra, como no Windows 11
        const d = SLIDE * scaleFactor();
        const [tx, ty] = {bottom: [0, d], top: [0, -d], left: [-d, 0], right: [d, 0]}[this._side];
        const box = this.menu.box;
        box.remove_all_transitions();
        box.translation_x = tx;
        box.translation_y = ty;
        box.ease({
            translation_x: 0,
            translation_y: 0,
            duration: 250,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _onClosed() {
        this.menu.box.remove_all_transitions();
        this.menu.box.translation_x = 0;
        this.menu.box.translation_y = 0;
        if (this._anchored) {
            this._anchored = false;
            if (this._origSource)
                this._bp.setPosition(this._origSource, this._bp._arrowAlignment ?? 0.5);
            this._origSource = null;
        }
    }

    // Conteúdo atualizado antes de abrir (subclasses)
    prepare() {}

    setTheme(classes) {
        for (const c of this._classes)
            this._themeActor.remove_style_class_name(c);
        this._classes = classes;
        for (const c of classes)
            this._themeActor.add_style_class_name(c);
    }

    // fundo com opacidade e cantos: "background-color: …; border-radius: …"
    cardStyle(extra = '') {
        const [theme] = this.ac.theme();
        const [r, g, b] = THEME_BG[theme];
        const alpha = this.ac.settings.get_int('opacity') / 100;
        const radius = this.ac.settings.get_int('corner-radius');
        return `background-color: rgba(${r}, ${g}, ${b}, ${alpha}); border-radius: ${radius}px; ${extra}`;
    }

    applyStyle() {}

    destroy() {
        if (this.menu.isOpen)
            this.menu.close();
        this.menu.disconnectObject(this);
        this._onClosed();
        delete this._bp._reposition;
        delete this._bp._updateFlip;
        this.setTheme([]);
        this._themeActor.remove_style_class_name('ac-panel');
        this._themeActor.remove_style_class_name(`ac-${this.kind}`);
        this.menu.box.remove_style_class_name('ac-box');
        this._bp.queue_relayout();
    }
}

// ---------------------------------------------------------------------------
// Configurações rápidas

class QuickSettingsSkin extends MenuSkin {
    constructor(ac) {
        const qs = Main.panel.statusArea.quickSettings;
        super(ac, qs, 'qs');
        this._grid = this.menu._grid;
        this._layout = this._grid.layout_manager;
        this._placeholder = this._layout._overlay;
        this._origColumns = this._layout.nColumns;
        this._spans = new Map();        // item → column-span original
        this._tiles = new Map();        // item → registro do bloco
        this._stash = new St.Widget({visible: false});
        this._stashed = [];
        this._boxStyle = this.menu.box.style;
        this._idle = 0;
        this._moving = false;

        this._grid.connectObject('child-added', (_g, child) => {
            if (!this._moving)
                this._queueArrange();
        }, this);
        this.arrange();
    }

    _items() {
        return this._grid.get_children().filter(c => c !== this._placeholder);
    }

    _span(item) {
        if (!this._spans.has(item)) {
            this._spans.set(item, this._layout.get_child_meta(this._grid, item).columnSpan);
            item.connectObject('destroy', () => {
                this._spans.delete(item);
                this._tiles.delete(item);
                this._stashed = this._stashed.filter(s => s.item !== item);
            }, this);
        }
        return this._spans.get(item);
    }

    _isSystem(item) {
        return item.has_style_class_name?.('quick-settings-system-item');
    }

    _queueArrange() {
        if (this._idle)
            return;
        this._idle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idle = 0;
            this.arrange();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Ordem do Windows 11: botões, depois os controles deslizantes, e o
    // rodapé (bateria, configurações, bloquear, desligar) por último.
    arrange() {
        const cols = this.ac.settings.get_int('qs-columns');
        const hidden = this.ac.settings.get_strv('hidden-toggles');
        this._moving = true;

        // botões ocultos ficam guardados fora da grade
        for (const s of [...this._stashed]) {
            if (!hidden.includes(toggleId(s.item))) {
                this._stash.remove_child(s.item);
                this._grid.add_child(s.item);
                this._layout.child_set_property(this._grid, s.item, 'column-span', s.span);
                this._stashed = this._stashed.filter(x => x !== s);
            }
        }
        for (const item of this._items()) {
            const span = this._span(item);
            const small = span < this._origColumns;
            if (small && hidden.includes(toggleId(item))) {
                item.menu?.close?.(false);
                this._grid.remove_child(item);
                this._stash.add_child(item);
                this._stashed.push({item, span});
            }
        }

        const items = this._items();
        const small = items.filter(i => this._span(i) < this._origColumns);
        const wide = items.filter(i => this._span(i) >= this._origColumns && !this._isSystem(i));
        const system = items.filter(i => this._isSystem(i));
        const order = [...small, ...wide, ...system];
        order.forEach((item, i) => this._grid.set_child_at_index(item, i));

        this._layout.nColumns = cols;
        for (const item of [...wide, ...system])
            this._layout.child_set_property(this._grid, item, 'column-span', cols);
        for (const item of small) {
            if (item instanceof QuickToggle || item instanceof QuickMenuToggle)
                this._tileize(item);
        }
        for (const item of system) {
            item.add_style_class_name('ac-footer');
            this._addEditButton(item);
            this._detachPowerMenu(item);
        }
        this._moving = false;
        this._layout.layout_changed();
        this.applyStyle();
    }

    // Menu de energia: no GNOME ele abre embaixo da linha do sistema, dentro
    // da grade (a altura dela soma o submenu). Como o rodapé é a última linha,
    // o painel cresceria. Aqui ele vira um popup sobreposto, logo acima do
    // rodapé, sem mudar o tamanho do painel (como no Windows 11).
    _detachPowerMenu(system) {
        if (this._power)
            return;
        const shutdown = system.child?.get_children?.().find(c => c.constructor.name === 'ShutdownItem');
        const pm = shutdown?.menu;
        if (!pm?.actor || pm.actor.get_parent() !== this.menu._overlay)
            return;
        const actor = pm.actor;
        const constraints = actor.get_constraints();
        constraints.forEach(c => actor.remove_constraint(c));
        this.menu._overlay.remove_child(actor);
        this.menu.actor.add_child(actor);
        actor.add_style_class_name('ac-power-menu');
        this._power = {menu: pm, actor, constraints, system};

        let placing = false;
        const place = () => {
            if (!actor.visible || placing)
                return;
            placing = true;
            try {
                doPlace();
            } finally {
                placing = false;
            }
        };
        const doPlace = () => {
            const box = this.menu.box;
            const [bx] = box.get_transformed_position();
            const [, fy] = system.get_transformed_position();
            const margin = 12 * scaleFactor();
            // o pai (menu.actor) tem tamanho 0×0: converte pela posição dele
            const [ox, oy] = actor.get_parent().get_transformed_position();
            const w = Math.round(box.width - 2 * margin);
            if (actor.width !== w)
                actor.width = w;
            const x = Math.round(bx + margin - ox);
            const y = Math.round(fy - actor.height - margin / 2 - oy);
            if (actor.x !== x || actor.y !== y)
                actor.set_position(x, y);
        };
        actor.connectObject('notify::height', place, 'notify::visible', place, this);
        pm.connectObject('open-state-changed', (_m, open) => {
            if (open) {
                this.menu.actor.set_child_above_sibling(actor, null);
                place();
            }
        }, this);
    }

    _attachPowerMenu() {
        const p = this._power;
        if (!p)
            return;
        this._power = null;
        p.menu.close(false);
        p.actor.disconnectObject(this);
        p.menu.disconnectObject(this);
        p.actor.remove_style_class_name('ac-power-menu');
        p.actor.get_parent()?.remove_child(p.actor);
        this.menu._overlay.add_child(p.actor);
        p.actor.fixed_position_set = false;
        p.actor.width = -1;
        p.constraints.forEach(c => p.actor.add_constraint(c));
    }

    // Lápis do Windows 11 ("editar"): abre as configurações da Central
    _addEditButton(system) {
        if (this._edit?.get_parent())
            return;
        const box = system.child;
        if (!(box instanceof St.BoxLayout))
            return;
        this._edit = new St.Button({
            style_class: 'icon-button ac-edit-button',
            child: new St.Icon({icon_name: 'document-edit-symbolic'}),
            can_focus: true,
            accessible_name: 'Editar configurações rápidas',
        });
        this._edit.connect('clicked', () => {
            this.menu.close();
            this.ac.openPreferences();
        });
        const settingsBtn = box.get_children().find(c => c.constructor.name === 'SettingsItem');
        if (settingsBtn)
            box.insert_child_below(this._edit, settingsBtn);
        else
            box.add_child(this._edit);
    }

    // Bloco do Windows 11: placa arredondada com o ícone (e a seta do
    // submenu, se houver) e o nome embaixo.
    _tileize(item) {
        if (this._tiles.has(item))
            return;
        const inner = item.child;
        if (!(inner instanceof St.BoxLayout))
            return;
        const isMenu = item instanceof QuickMenuToggle;
        const contents = isMenu ? inner.get_first_child() : item;
        const titleBox = contents?._title?.get_parent();
        if (!titleBox)
            return;

        const plate = new St.BoxLayout({style_class: 'ac-tile-plate', x_align: Clutter.ActorAlign.CENTER});
        const children = inner.get_children();
        const moved = isMenu ? children : children.filter(c => c !== titleBox);
        for (const c of moved) {
            inner.remove_child(c);
            plate.add_child(c);
        }
        titleBox.hide();
        const name = new St.Label({style_class: 'ac-tile-label', x_align: Clutter.ActorAlign.CENTER});
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        name.clutter_text.line_alignment = Pango.Alignment.CENTER;
        const syncName = () => (name.text = item.title ?? contents._title.text ?? '');
        item.connectObject('notify::title', syncName, this);
        syncName();
        const syncState = () => {
            setClass(plate, 'ac-on', item.checked);
            setClass(plate, 'ac-hover', item.hover);
            setClass(plate, 'ac-insensitive', !item.reactive);
        };
        item.connectObject('notify::checked', syncState, 'notify::hover', syncState,
            'notify::reactive', syncState, this);
        syncState();

        // ícone centralizado na placa (ou na parte esquerda, se tiver seta)
        const icon = contents._icon;
        const iconAlign = [icon.x_expand, icon.x_align];
        icon.x_expand = true;
        icon.x_align = Clutter.ActorAlign.CENTER;

        const orientation = inner.orientation;
        inner.orientation = Clutter.Orientation.VERTICAL;
        inner.insert_child_at_index(plate, 0);
        inner.add_child(name);
        item.add_style_class_name('ac-tile');
        if (isMenu)
            plate.add_style_class_name('ac-tile-split');
        this._tiles.set(item, {inner, plate, name, moved, titleBox, orientation, icon, iconAlign});
    }

    _untileize(item, rec) {
        item.disconnectObject(this);
        rec.plate.remove_all_transitions();
        for (const c of rec.moved) {
            rec.plate.remove_child(c);
            rec.inner.add_child(c);
        }
        if (!rec.moved.includes(rec.titleBox) && rec.titleBox.get_parent() === rec.inner)
            rec.inner.set_child_above_sibling(rec.titleBox, null);
        rec.titleBox.show();
        rec.plate.destroy();
        rec.name.destroy();
        rec.inner.orientation = rec.orientation;
        [rec.icon.x_expand, rec.icon.x_align] = rec.iconAlign;
        item.remove_style_class_name('ac-tile');
    }

    applyStyle() {
        const radius = this.ac.settings.get_int('corner-radius');
        const cols = this.ac.settings.get_int('qs-columns');
        const width = Math.round(QS_WIDTH * cols / 3);
        this.menu.box.style = this.cardStyle(`width: ${width}px;`);
        for (const item of this._items()) {
            if (this._isSystem(item))
                item.style = `border-radius: 0 0 ${radius}px ${radius}px;`;
        }
    }

    destroy() {
        super.destroy();
        if (this._idle)
            GLib.source_remove(this._idle);
        this._grid.disconnectObject(this);
        this._moving = true;
        this._edit?.destroy();
        this._edit = null;
        this._attachPowerMenu();

        for (const [item, rec] of this._tiles)
            this._untileize(item, rec);
        this._tiles.clear();
        for (const s of this._stashed) {
            this._stash.remove_child(s.item);
            this._grid.add_child(s.item);
        }
        this._stashed = [];

        // ordem, colunas e larguras originais
        this._layout.nColumns = this._origColumns;
        for (const [item, span] of this._spans) {
            item.disconnectObject(this);
            if (item.get_parent() === this._grid)
                this._layout.child_set_property(this._grid, item, 'column-span', span);
            if (this._isSystem(item)) {
                item.remove_style_class_name('ac-footer');
                item.style = null;
            }
        }
        // Ordem do GNOME: sistema, deslizantes, botões, (placeholder), apps em
        // segundo plano. O placeholder fica fora do layout; só define onde o
        // GNOME insere itens novos.
        const seen = [...this._spans.keys()].filter(i => i.get_parent() === this._grid);
        const isBg = i => /BackgroundApps/.test(i.constructor.name);
        const wide = seen.filter(i => this._spans.get(i) >= this._origColumns);
        const order = [
            ...wide.filter(i => this._isSystem(i)),
            ...wide.filter(i => !this._isSystem(i) && !isBg(i)),
            ...seen.filter(i => this._spans.get(i) < this._origColumns),
            this._placeholder,
            ...wide.filter(isBg),
        ];
        order.forEach((item, i) => this._grid.set_child_at_index(item, i));
        this._layout.layout_changed();
        this.menu.box.style = this._boxStyle;
        this._stash.destroy();
    }
}

// ---------------------------------------------------------------------------
// Central de notificações + calendário

class NotificationsSkin extends MenuSkin {
    constructor(ac) {
        const dm = Main.panel.statusArea.dateMenu;
        super(ac, dm, 'nc');
        this._dm = dm;
        const list = dm._messageList;
        this._list = list;
        this._area = list.get_parent();                  // #calendarArea (horizontal)
        this._column = dm._calendar.get_parent();        // coluna do calendário
        this._listBox = list._scrollView.get_parent();   // rolagem + controles
        this._controls = list._clearButton.get_parent(); // botão "Limpar" original

        this._saved = {
            orientation: this._area.orientation,
            areaStyle: this._area.style,
            listStyle: list.style,
            columnStyle: this._column.style,
            boxStyle: this.menu.box.style,
            displays: dm._displaysSection.visible,
            controls: this._controls.visible,
        };

        this._area.orientation = Clutter.Orientation.VERTICAL;
        this._area.add_style_class_name('ac-nc-area');
        list.add_style_class_name('ac-card');
        list.add_style_class_name('ac-nc-list');
        this._column.add_style_class_name('ac-card');
        this._column.add_style_class_name('ac-nc-calendar');
        this._controls.hide();
        this._buildHeader();
        this.applyStyle();
        this.syncSections();
    }

    _buildHeader() {
        const header = new St.BoxLayout({style_class: 'ac-nc-header', x_expand: true});
        const title = new St.Label({text: 'Notificações', style_class: 'ac-nc-title', y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        header.add_child(title);

        // Não perturbe (mesma chave do botão do GNOME)
        this._notif = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        this._dnd = new St.Button({
            style_class: 'ac-nc-button ac-nc-dnd',
            child: new St.Icon({icon_name: 'notifications-disabled-symbolic', style_class: 'ac-nc-icon'}),
            can_focus: true,
            toggle_mode: true,
            accessible_name: 'Não perturbe',
        });
        const syncDnd = () => (this._dnd.checked = !this._notif.get_boolean('show-banners'));
        this._notif.connectObject('changed::show-banners', syncDnd, this);
        syncDnd();
        this._dnd.connect('clicked', () => this._notif.set_boolean('show-banners', !this._dnd.checked));
        header.add_child(this._dnd);

        this._clear = new St.Button({
            style_class: 'ac-nc-button ac-nc-clear',
            label: 'Limpar tudo',
            can_focus: true,
            accessible_name: 'Limpar todas as notificações',
        });
        this._clear.connect('clicked', () => this._list._messageView.clear());
        const syncClear = () => {
            this._clear.visible = !this._list._placeholder.visible;
            this._clear.reactive = this._list._messageView.canClear ?? true;
        };
        this._list._placeholder.connectObject('notify::visible', syncClear, this);
        this._list._messageView.connectObject('notify::can-clear', syncClear, this);
        syncClear();
        header.add_child(this._clear);

        this._header = header;
        this._listBox.insert_child_at_index(header, 0);
    }

    syncSections() {
        const s = this.ac.settings;
        this._column.visible = s.get_boolean('show-calendar');
        this._dm._displaysSection.visible = s.get_boolean('show-events');
    }

    // altura máxima da lista: o que sobra da tela depois do calendário
    prepare() {
        const scale = scaleFactor();
        const gap = this.ac.settings.get_int('gap') * scale;
        const src = this.menu.sourceActor;
        const mon = (src?.mapped && Main.layoutManager.findMonitorForActor(src)) || Main.layoutManager.primaryMonitor;
        const wa = Main.layoutManager.getWorkAreaForMonitor(mon.index);
        let colH = 0;
        if (this._column.visible)
            [, colH] = this._column.get_preferred_height(NC_WIDTH * scale);
        const max = Math.max(160 * scale, wa.height - colH - 4 * gap - 12 * scale);
        this._maxListHeight = Math.floor(max / scale);
        this.applyStyle();
    }

    applyStyle() {
        const width = NC_WIDTH;
        const maxH = this._maxListHeight ?? 520;
        this._area.style = `width: ${width}px;`;
        this._list.style = this.cardStyle(`max-height: ${maxH}px;`);
        this._column.style = this.cardStyle();
    }

    destroy() {
        super.destroy();
        const s = this._saved;
        this._header.destroy();
        this._notif.disconnectObject(this);
        this._list._placeholder.disconnectObject(this);
        this._list._messageView.disconnectObject(this);
        this._controls.visible = s.controls;
        this._area.orientation = s.orientation;
        this._area.remove_style_class_name('ac-nc-area');
        this._area.style = s.areaStyle;
        for (const [a, cls] of [[this._list, 'ac-nc-list'], [this._column, 'ac-nc-calendar']]) {
            a.remove_style_class_name('ac-card');
            a.remove_style_class_name(cls);
        }
        this._list.style = s.listStyle;
        this._column.style = s.columnStyle;
        this._column.visible = true;
        this._dm._displaysSection.visible = s.displays;
        this.menu.box.style = s.boxStyle;
    }
}

// ---------------------------------------------------------------------------
// Atalhos (Super+N / Super+A). Atalhos do GNOME com a mesma tecla saem do
// caminho enquanto a extensão estiver ativa e voltam ao desativar.

class Shortcuts {
    constructor(ac) {
        this._ac = ac;
        this._shellKeys = new Gio.Settings({schema_id: SHELL_KEYBINDINGS});
        this._removed = [];
        this._added = [];
        this._enable();
        ac.settings.connectObject(
            'changed::notifications-shortcut', () => this._reset(),
            'changed::quick-settings-shortcut', () => this._reset(), this);
    }

    // Atalhos do GNOME que podem conflitar e como recriá-los
    _gnomeBindings() {
        const modes = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;
        const controls = Main.overview._overview?._controls;
        return {
            'toggle-application-view': [Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, modes,
                () => controls ? controls._toggleAppsPage() : Main.overview.showApps()],
            'focus-active-notification': [Meta.KeyBindingFlags.NONE, modes,
                () => Main.messageTray._expandActiveNotification?.()],
            'toggle-message-tray': [Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, modes | Shell.ActionMode.POPUP,
                () => Main.panel.toggleCalendar()],
            'toggle-quick-settings': [Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, modes | Shell.ActionMode.POPUP,
                () => Main.panel.toggleQuickSettings()],
        };
    }

    _norm(accel) {
        return accel.toLowerCase().replace(/<(mod4|super)>/g, '<super>').replace(/\s/g, '');
    }

    _enable() {
        const s = this._ac.settings;
        const ours = [...s.get_strv('notifications-shortcut'), ...s.get_strv('quick-settings-shortcut')]
            .filter(Boolean).map(a => this._norm(a));
        const known = this._gnomeBindings();
        for (const name of Object.keys(known)) {
            let accels;
            try {
                accels = this._shellKeys.get_strv(name);
            } catch {
                continue;
            }
            if (accels.some(a => ours.includes(this._norm(a)))) {
                Main.wm.removeKeybinding(name);
                this._removed.push(name);
            }
        }
        const modes = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP;
        const add = (key, fn) => {
            if (!s.get_strv(key).filter(Boolean).length)
                return;
            Main.wm.addKeybinding(key, s, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, modes, fn);
            this._added.push(key);
        };
        add('notifications-shortcut', () => this._ac.toggle('nc'));
        add('quick-settings-shortcut', () => this._ac.toggle('qs'));
    }

    _disable() {
        for (const key of this._added)
            Main.wm.removeKeybinding(key);
        this._added = [];
        const known = this._gnomeBindings();
        for (const name of this._removed) {
            const [flags, modes, fn] = known[name];
            Main.wm.addKeybinding(name, this._shellKeys, flags, modes, fn);
        }
        this._removed = [];
    }

    _reset() {
        this._disable();
        this._enable();
    }

    get removed() { return [...this._removed]; }

    destroy() {
        this._ac.settings.disconnectObject(this);
        this._disable();
    }
}

// ---------------------------------------------------------------------------

class ActionCenter {
    constructor(ext) {
        this.ext = ext;
        this.settings = ext.getSettings();
        this.iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});

        // âncora invisível para abrir pelo teclado sem botão visível
        this.anchor = new St.Widget({width: 1, height: 1, opacity: 0, reactive: false});
        Main.layoutManager.uiGroup.add_child(this.anchor);
        this._placeAnchor();

        this.skins = {};
        this._build();
        this.shortcuts = new Shortcuts(this);

        this.settings.connectObject('changed', (_s, key) => {
            if (['theme', 'accent', 'opacity', 'corner-radius'].includes(key))
                this.applyStyle();
            else if (['qs-columns', 'hidden-toggles'].includes(key))
                this.skins.qs?.arrange();
            else if (['show-calendar', 'show-events'].includes(key))
                this.skins.nc?.syncSections();
        }, this);
        this.iface.connectObject('changed::color-scheme', () => this.applyStyle(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._placeAnchor(), this);
    }

    _build() {
        const area = Main.panel.statusArea;
        if (area.quickSettings?.menu?._grid)
            this.skins.qs = new QuickSettingsSkin(this);
        if (area.dateMenu?._messageList)
            this.skins.nc = new NotificationsSkin(this);
        this.applyStyle();
    }

    _placeAnchor() {
        const mon = Main.layoutManager.primaryMonitor;
        if (mon)
            this.anchor.set_position(mon.x + mon.width - 1, mon.y + mon.height - 1);
    }

    theme() {
        const theme = resolveTheme(this.settings.get_string('theme'), this.iface);
        const blue = this.settings.get_string('accent') === 'blue';
        return [theme, blue];
    }

    applyStyle() {
        const [theme, blue] = this.theme();
        const classes = [`ac-${theme}`];
        if (blue)
            classes.push('ac-accent-blue');
        for (const skin of Object.values(this.skins)) {
            skin.setTheme(classes);
            skin.applyStyle();
        }
    }

    toggle(kind) {
        const skin = this.skins[kind];
        if (!skin)
            return;
        // fecha o outro painel (e qualquer menu da barra)
        for (const [k, s] of Object.entries(this.skins)) {
            if (k !== kind && s.isOpen)
                s.menu.close();
        }
        skin.toggle();
    }

    openPreferences() {
        try {
            this.ext.openPreferences();
        } catch (e) {
            Main.notifyError('Não foi possível abrir as configurações', e.message);
        }
    }

    destroy() {
        this.settings.disconnectObject(this);
        this.iface.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this.shortcuts.destroy();
        for (const skin of Object.values(this.skins))
            skin.destroy();
        this.skins = {};
        this.anchor.destroy();
    }
}

// ---------------------------------------------------------------------------

export default class ActionCenterExtension extends Extension {
    get actionCenter() { return this._ac; }

    enable() {
        this._ac = new ActionCenter(this);
    }

    disable() {
        this._ac?.destroy();
        this._ac = null;
    }
}
