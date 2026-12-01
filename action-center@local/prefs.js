// Janela de configurações da Central de ações (GTK4 + libadwaita)

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

// Botões de alternar que podem ser ocultados (ids de hidden-toggles)
const TOGGLES = [
    ['wifi', 'Wi-Fi'],
    ['wired', 'Rede cabeada'],
    ['vpn', 'VPN'],
    ['bluetooth', 'Bluetooth'],
    ['airplane', 'Modo avião'],
    ['dnd', 'Não perturbe'],
    ['dark', 'Modo escuro'],
    ['night-light', 'Luz noturna'],
    ['power-mode', 'Modo de energia'],
    ['keyboard', 'Luz do teclado'],
    ['rotation', 'Rotação automática'],
    ['location', 'Localização'],
];

export default class ActionCenterPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(620, 720);
        window.set_search_enabled(true);

        window.add(this._quickPage(settings));
        window.add(this._notificationsPage(settings));
        window.add(this._appearancePage(settings));
    }

    // ---- helpers (iguais aos da barra de tarefas) -------------------------

    _switch(settings, key, title, subtitle = '') {
        const row = new Adw.SwitchRow({title, subtitle});
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _spin(settings, key, title, min, max, step = 1, subtitle = '') {
        const row = Adw.SpinRow.new_with_range(min, max, step);
        row.set_title(title);
        if (subtitle)
            row.set_subtitle(subtitle);
        settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _combo(settings, key, title, options, subtitle = '') {
        const row = new Adw.ComboRow({
            title,
            subtitle,
            model: Gtk.StringList.new(options.map(o => o[1])),
        });
        const sync = () => {
            const i = options.findIndex(o => o[0] === settings.get_string(key));
            row.selected = i < 0 ? 0 : i;
        };
        sync();
        row.connect('notify::selected', () => {
            const v = options[row.selected]?.[0];
            if (v && v !== settings.get_string(key))
                settings.set_string(key, v);
        });
        settings.connect(`changed::${key}`, sync);
        return row;
    }

    // Atalho: um combo com opções prontas (strv com uma tecla ou vazio)
    _shortcut(settings, key, title, options, subtitle = '') {
        const row = new Adw.ComboRow({
            title,
            subtitle,
            model: Gtk.StringList.new(options.map(o => o[1])),
        });
        const sync = () => {
            const cur = settings.get_strv(key)[0] ?? '';
            const i = options.findIndex(o => o[0] === cur);
            row.selected = i < 0 ? 0 : i;
        };
        sync();
        row.connect('notify::selected', () => {
            const v = options[row.selected]?.[0];
            if (v === undefined)
                return;
            if ((settings.get_strv(key)[0] ?? '') !== v)
                settings.set_strv(key, v ? [v] : []);
        });
        settings.connect(`changed::${key}`, sync);
        return row;
    }

    _resetButton(settings, keys) {
        const btn = new Gtk.Button({
            label: 'Restaurar padrões',
            halign: Gtk.Align.CENTER,
            css_classes: ['pill'],
            margin_top: 12,
        });
        btn.connect('clicked', () => keys.forEach(k => settings.reset(k)));
        const group = new Adw.PreferencesGroup();
        group.add(btn);
        return group;
    }

    // ---- páginas ---------------------------------------------------------

    _quickPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Rápidas', icon_name: 'emblem-system-symbolic'});

        const layout = new Adw.PreferencesGroup({
            title: 'Layout',
            description: 'Abre ao clicar nos ícones de rede, som e bateria da barra.',
        });
        layout.add(this._spin(settings, 'qs-columns', 'Colunas de botões', 2, 4, 1,
            'O Windows 11 usa 3'));
        page.add(layout);

        const toggles = new Adw.PreferencesGroup({
            title: 'Botões',
            description: 'Botões desligados aqui ficam ocultos. Botões que dependem do hardware (Bluetooth, VPN…) só aparecem quando existem.',
        });
        for (const [id, title] of TOGGLES) {
            const row = new Adw.SwitchRow({title});
            const sync = () => (row.active = !settings.get_strv('hidden-toggles').includes(id));
            sync();
            row.connect('notify::active', () => {
                const hidden = settings.get_strv('hidden-toggles');
                const has = hidden.includes(id);
                if (row.active && has)
                    settings.set_strv('hidden-toggles', hidden.filter(x => x !== id));
                else if (!row.active && !has)
                    settings.set_strv('hidden-toggles', [...hidden, id]);
            });
            settings.connect('changed::hidden-toggles', sync);
            toggles.add(row);
        }
        page.add(toggles);

        const keys = new Adw.PreferencesGroup({title: 'Atalho'});
        keys.add(this._shortcut(settings, 'quick-settings-shortcut', 'Abrir as Configurações rápidas', [
            ['<Super>a', 'Super+A'],
            ['<Super><Shift>a', 'Super+Shift+A'],
            ['', 'Nenhum'],
        ], 'Como no Windows. Super+A substitui a grade de aplicativos do GNOME enquanto a extensão estiver ativa; Super+S continua funcionando.'));
        page.add(keys);

        page.add(this._resetButton(settings, ['qs-columns', 'hidden-toggles', 'quick-settings-shortcut']));
        return page;
    }

    _notificationsPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Notificações', icon_name: 'preferences-system-notifications-symbolic'});

        const group = new Adw.PreferencesGroup({
            title: 'Central de notificações',
            description: 'Abre ao clicar no relógio da barra. "Não perturbe" e "Limpar tudo" ficam no topo.',
        });
        const cal = this._switch(settings, 'show-calendar', 'Calendário', 'Data e calendário do mês abaixo das notificações');
        group.add(cal);
        const events = this._switch(settings, 'show-events', 'Eventos, relógios mundiais e clima',
            'Seção do GNOME abaixo do calendário');
        cal.bind_property('active', events, 'sensitive', 2 /* SYNC_CREATE */);
        group.add(events);
        page.add(group);

        const keys = new Adw.PreferencesGroup({title: 'Atalho'});
        keys.add(this._shortcut(settings, 'notifications-shortcut', 'Abrir a Central de notificações', [
            ['<Super>n', 'Super+N'],
            ['<Super><Shift>n', 'Super+Shift+N'],
            ['', 'Nenhum'],
        ], 'Como no Windows. Substitui o "focar notificação" do GNOME; Super+V continua funcionando.'));
        page.add(keys);

        page.add(this._resetButton(settings, ['show-calendar', 'show-events', 'notifications-shortcut']));
        return page;
    }

    _appearancePage(settings) {
        const page = new Adw.PreferencesPage({title: 'Aparência', icon_name: 'applications-graphics-symbolic'});

        const theme = new Adw.PreferencesGroup({title: 'Tema'});
        theme.add(this._combo(settings, 'theme', 'Modo', [
            ['system', 'Seguir o sistema'],
            ['light', 'Claro'],
            ['dark', 'Escuro'],
        ]));
        theme.add(this._combo(settings, 'accent', 'Cor de destaque', [
            ['system', 'Cor de destaque do sistema'],
            ['blue', 'Azul (estilo Windows)'],
        ], 'Usada nos botões ligados, nos controles deslizantes e no dia de hoje'));
        page.add(theme);

        const look = new Adw.PreferencesGroup({title: 'Painéis'});
        look.add(this._spin(settings, 'opacity', 'Opacidade do fundo', 60, 100, 1, 'Em %'));
        look.add(this._spin(settings, 'corner-radius', 'Arredondamento dos cantos', 0, 24, 1, 'Em pixels'));
        look.add(this._spin(settings, 'gap', 'Distância da barra', 0, 48, 1,
            'Em pixels; também é a distância da borda da tela'));
        look.add(this._switch(settings, 'animations', 'Animação ao abrir', 'Os painéis deslizam a partir da barra'));
        page.add(look);

        page.add(this._resetButton(settings, ['theme', 'accent', 'opacity', 'corner-radius', 'gap', 'animations']));
        return page;
    }
}
