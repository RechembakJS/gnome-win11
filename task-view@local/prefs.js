// Janela de configurações da Visão de tarefas (GTK4 + libadwaita)

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class TaskViewPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(700, 680);
        window.set_search_enabled(true);

        window.add(this._windowsPage(settings));
        window.add(this._workspacesPage(settings));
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

    _windowsPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Janelas', icon_name: 'focus-windows-symbolic'});

        const windows = new Adw.PreferencesGroup({
            title: 'Janelas',
            description: 'A Visão de tarefas abre pelo botão da barra, pela tecla Super e pelo gesto. Clique numa janela para ir até ela; Esc ou um clique no fundo fecham.',
        });
        windows.add(this._switch(settings, 'window-cards', 'Janelas em cartões',
            'Ícone e título em cima de cada janela, com o X para fechar ao passar o mouse'));
        page.add(windows);

        const search = new Adw.PreferencesGroup({title: 'Busca'});
        search.add(this._combo(settings, 'search', 'Busca na Visão de tarefas', [
            ['off', 'Desligada'],
            ['type', 'Aparece ao digitar'],
            ['show', 'Sempre visível'],
        ], 'Desligada, digitar não faz nada; a busca fica no menu Iniciar'));
        page.add(search);

        const dock = new Adw.PreferencesGroup({title: 'Dock'});
        dock.add(this._switch(settings, 'show-dash', 'Mostrar o dock do GNOME',
            'Os apps já estão na barra de tarefas e no menu Iniciar'));
        page.add(dock);

        page.add(this._resetButton(settings, ['window-cards', 'search', 'show-dash']));
        return page;
    }

    _workspacesPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Áreas de trabalho', icon_name: 'view-grid-symbolic'});

        const group = new Adw.PreferencesGroup({
            title: 'Faixa de áreas de trabalho',
            description: 'Fica embaixo, acima da barra. Clique numa área para ir até ela, arraste janelas para movê-las e use o clique direito para renomear, mover ou fechar.',
        });
        const show = this._switch(settings, 'show-strip', 'Mostrar a faixa');
        group.add(show);
        const size = this._spin(settings, 'strip-size', 'Altura das miniaturas', 56, 180, 2, 'Em pixels');
        const hover = this._switch(settings, 'hover-switch', 'Mostrar a área ao passar o mouse',
            'As janelas da área aparecem no centro; ao tirar o mouse da faixa, volta para a atual');
        show.bind_property('active', size, 'sensitive', 2 /* SYNC_CREATE */);
        show.bind_property('active', hover, 'sensitive', 2);
        group.add(size);
        group.add(hover);
        page.add(group);

        page.add(this._resetButton(settings, ['show-strip', 'strip-size', 'hover-switch']));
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
        ], 'Usada na área atual e na janela selecionada pelo teclado'));
        page.add(theme);

        const bg = new Adw.PreferencesGroup({
            title: 'Fundo',
            description: 'O desfoque é calculado uma vez ao abrir e reaproveitado, então pesa pouco. "Só escurecido" é a opção mais leve.',
        });
        const mode = this._combo(settings, 'background', 'Fundo', [
            ['blur', 'Papel de parede desfocado'],
            ['dim', 'Papel de parede escurecido'],
            ['gnome', 'Fundo original do GNOME'],
        ]);
        bg.add(mode);
        const radius = this._spin(settings, 'blur-radius', 'Intensidade do desfoque', 0, 100, 1, 'Em pixels');
        const dim = this._spin(settings, 'dim', 'Intensidade do véu', 0, 90, 1,
            'Em %; escurece (ou clareia, no tema claro) o papel de parede');
        const syncSens = () => {
            const m = settings.get_string('background');
            radius.sensitive = m === 'blur';
            dim.sensitive = m !== 'gnome';
        };
        syncSens();
        settings.connect('changed::background', syncSens);
        bg.add(radius);
        bg.add(dim);
        page.add(bg);

        page.add(this._resetButton(settings, ['theme', 'accent', 'background', 'blur-radius', 'dim']));
        return page;
    }
}
