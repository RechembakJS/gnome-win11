// Contraste dos ícones de outros apps na bandeja.
//
// Ícones de terceiros (AppIndicator / StatusNotifier, ex.: Claude, Discord,
// Steam) chegam como imagem pronta, muitas vezes brancos porque foram feitos
// para a barra do Ubuntu, que é sempre escura. A cor do CSS não os afeta.
// Aqui medimos o ícone já desenhado contra o fundo da barra (captura da área)
// e, se ele some no tema atual (claro sobre claro ou escuro sobre escuro),
// aplicamos um efeito de GPU que repinta o ícone na cor do texto da barra.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Shell from 'gi://Shell';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot_area');
Gio._promisify(GdkPixbuf.Pixbuf, 'new_from_stream_async');

const EFFECT = 'tb-tray-contrast';
const TINT = {light: '#1b1b1b', dark: '#f2f2f2'};
const PAD = 3;              // px de fundo capturados em volta do ícone
const DIFF = 10;            // diferença mínima de luminância para contar como "ícone"

function color(hex) {
    const res = Cogl.Color.from_string(hex);
    return Array.isArray(res) ? res[1] : res;
}

function luminance(r, g, b) {
    return 0.299 * r + 0.587 * g + 0.114 * b;
}

export class TrayContrast {
    constructor(taskbar) {
        this._tb = taskbar;
        this._icons = new Map();    // St.Icon → {timer, verdict}
        this._shooter = new Shell.Screenshot();
        this._busy = false;
        this._queue = new Set();
    }

    get enabled() {
        return this._tb.settings.get_boolean('tray-contrast');
    }

    // Ícones que a CSS não recolore: tudo na bandeja que não é simbólico
    _isCandidate(icon) {
        if (!(icon instanceof St.Icon))
            return false;
        const gicon = icon.gicon?.get_icon?.() ?? icon.gicon;
        const names = gicon?.get_names?.() ?? (icon.icon_name ? [icon.icon_name] : []);
        if (names.length && names.every(n => n.endsWith('-symbolic')))
            return false;
        return true;
    }

    // Procura ícones novos nos slots da bandeja (chamado quando algo muda)
    scan() {
        const seen = new Set();
        for (const bar of this._tb.bars) {
            const walk = a => {
                if (a instanceof St.Icon) {
                    if (this._isCandidate(a))
                        seen.add(a);
                    return;
                }
                a.get_children().forEach(walk);
            };
            walk(bar.traySlot);
        }
        for (const icon of seen) {
            if (this._icons.has(icon))
                continue;
            this._icons.set(icon, {timer: 0, verdict: null});
            icon.connectObject(
                'notify::gicon', () => this.queue(icon),
                'notify::content', () => this.queue(icon),
                'notify::mapped', () => icon.mapped && this.queue(icon),
                'destroy', () => this._forget(icon), this);
            this.queue(icon);
        }
        for (const icon of [...this._icons.keys()]) {
            if (!seen.has(icon))
                this._forget(icon, true);
        }
    }

    // Reavalia tudo (troca de tema)
    refresh() {
        for (const icon of this._icons.keys())
            this.queue(icon);
    }

    queue(icon, ms = 400) {
        const st = this._icons.get(icon);
        if (!st)
            return;
        if (st.timer)
            GLib.source_remove(st.timer);
        st.timer = GLib.timeout_add(GLib.PRIORITY_LOW, ms, () => {
            st.timer = 0;
            this._queue.add(icon);
            this._drain();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _drain() {
        if (this._busy)
            return;
        this._busy = true;
        try {
            while (this._queue.size) {
                const icon = this._queue.values().next().value;
                this._queue.delete(icon);
                if (this._icons.has(icon))
                    await this._analyze(icon).catch(e => console.log(`taskbar: contraste da bandeja: ${e.message}`));
            }
        } finally {
            this._busy = false;
        }
    }

    _setEffect(icon, tint) {
        let effect = icon.get_effect(EFFECT);
        if (!tint) {
            if (effect)
                icon.remove_effect(effect);
            return;
        }
        if (!effect) {
            effect = new Clutter.ColorizeEffect();
            icon.add_effect_with_name(EFFECT, effect);
        }
        effect.tint = color(tint);
        effect.enabled = true;
    }

    async _analyze(icon) {
        const st = this._icons.get(icon);
        if (!this.enabled) {
            this._setEffect(icon, null);
            st.verdict = null;
            return;
        }
        if (!icon.mapped || icon.opacity === 0)
            return;
        const bar = this._tb.bars.find(b => b.contains(icon));
        if (!bar || bar.isHidden)
            return;

        // mede o ícone como o app o desenhou, sem o efeito
        const effect = icon.get_effect(EFFECT);
        if (effect?.enabled) {
            effect.enabled = false;
            await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => r() ?? GLib.SOURCE_REMOVE));
        }
        if (!this._icons.has(icon) || !icon.mapped)
            return;

        const [ix, iy] = icon.get_transformed_position();
        const [iw, ih] = icon.get_transformed_size();
        const x = Math.max(0, Math.floor(ix) - PAD), y = Math.max(0, Math.floor(iy) - PAD);
        const w = Math.ceil(iw) + 2 * PAD, h = Math.ceil(ih) + 2 * PAD;
        if (w <= 2 * PAD || h <= 2 * PAD)
            return;

        const stream = Gio.MemoryOutputStream.new_resizable();
        await this._shooter.screenshot_area(x, y, w, h, stream);
        stream.close(null);
        const bytes = stream.steal_as_bytes();
        const pixbuf = await GdkPixbuf.Pixbuf.new_from_stream_async(Gio.MemoryInputStream.new_from_bytes(bytes), null);
        const theme = bar.has_style_class_name('tb-light') ? 'light' : 'dark';
        const verdict = this._verdict(pixbuf, theme);
        st.verdict = verdict;
        this._setEffect(icon, verdict ? TINT[theme] : null);
    }

    // true = o ícone some no tema atual e precisa ser repintado
    _verdict(pixbuf, theme) {
        const W = pixbuf.get_width(), H = pixbuf.get_height();
        const n = pixbuf.get_n_channels(), rs = pixbuf.get_rowstride();
        const px = pixbuf.get_pixels();
        const lum = (x, y) => {
            const i = y * rs + x * n;
            return luminance(px[i], px[i + 1], px[i + 2]);
        };
        // fundo = mediana da borda capturada
        const border = [];
        for (let x = 0; x < W; x++)
            border.push(lum(x, 0), lum(x, H - 1));
        for (let y = 0; y < H; y++)
            border.push(lum(0, y), lum(W - 1, y));
        border.sort((a, b) => a - b);
        const bg = border[Math.floor(border.length / 2)];

        let lighter = 0, darker = 0;
        for (let y = PAD; y < H - PAD; y++) {
            for (let x = PAD; x < W - PAD; x++) {
                const d = lum(x, y) - bg;
                if (d > DIFF)
                    lighter++;
                else if (d < -DIFF)
                    darker++;
            }
        }
        if (lighter + darker < 4)
            return theme === 'light' ? bg > 128 : bg <= 128;   // quase invisível: repinta
        return theme === 'light'
            ? lighter > darker * 1.5
            : darker > lighter * 1.5;
    }

    _forget(icon, removeEffect = false) {
        const st = this._icons.get(icon);
        if (!st)
            return;
        if (st.timer)
            GLib.source_remove(st.timer);
        this._icons.delete(icon);
        this._queue.delete(icon);
        icon.disconnectObject(this);
        if (removeEffect && icon.get_stage?.() !== undefined)
            this._setEffect(icon, null);
    }

    destroy() {
        for (const icon of [...this._icons.keys()])
            this._forget(icon, true);
    }
}
