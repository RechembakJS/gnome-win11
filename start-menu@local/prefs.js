// Janela de configurações do Start Menu (GTK4 + libadwaita)

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

// Mesmo mapa de extension.js (não dá para importar de lá: prefs roda em outro processo)
const BUTTON_ICONS = [
    ['squares', 'Quadrados', 'file:start-symbolic.svg'],
    ['dots', 'Pontos', 'file:dots-symbolic.svg'],
    ['circle', 'Círculo', 'file:circle-symbolic.svg'],
    ['distro', 'Logo da distribuição', 'start-here-symbolic'],
    ['grid', 'Grade de apps', 'view-app-grid-symbolic'],
];

export default class StartMenuPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(640, 760);
        window.set_search_enabled(true);

        window.add(this._buttonPage(settings));
        window.add(this._appearancePage(settings));
        window.add(this._contentPage(settings));
    }

    // ---- helpers ---------------------------------------------------------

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
        // options: [[valor, rótulo], ...]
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

    _iconWidget(spec) {
        if (spec.startsWith('file:'))
            return Gtk.Image.new_from_gicon(Gio.FileIcon.new(Gio.File.new_for_path(`${this.path}/icons/${spec.slice(5)}`)));
        if (spec.startsWith('/'))
            return Gtk.Image.new_from_gicon(Gio.FileIcon.new(Gio.File.new_for_path(spec)));
        return Gtk.Image.new_from_icon_name(spec);
    }

    // ---- páginas ---------------------------------------------------------

    _buttonPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Botão', icon_name: 'input-mouse-symbolic'});

        // Escolha do ícone: grade de botões com prévia
        const iconGroup = new Adw.PreferencesGroup({
            title: 'Ícone do botão Iniciar',
            description: 'Escolha um ícone pronto ou use uma imagem sua (SVG ou PNG).',
        });
        const flow = new Gtk.FlowBox({
            selection_mode: Gtk.SelectionMode.NONE,
            max_children_per_line: 6,
            min_children_per_line: 3,
            column_spacing: 8,
            row_spacing: 8,
            homogeneous: true,
            margin_top: 6,
            margin_bottom: 6,
        });
        const toggles = {};
        let first = null;
        const addChoice = (id, label, widget) => {
            const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 6, margin_top: 10, margin_bottom: 8});
            widget.set_pixel_size(28);
            box.append(widget);
            box.append(new Gtk.Label({label, css_classes: ['caption'], wrap: true, justify: Gtk.Justification.CENTER}));
            const t = new Gtk.ToggleButton({child: box, css_classes: ['flat'], tooltip_text: label});
            if (first)
                t.set_group(first);
            else
                first = t;
            t.connect('toggled', () => {
                if (t.active && settings.get_string('icon') !== id)
                    settings.set_string('icon', id);
            });
            toggles[id] = t;
            flow.append(t);
        };
        for (const [id, label, spec] of BUTTON_ICONS)
            addChoice(id, label, this._iconWidget(spec));
        const customPath = settings.get_string('custom-icon');
        this._customImage = customPath ? this._iconWidget(customPath) : Gtk.Image.new_from_icon_name('document-open-symbolic');
        addChoice('custom', 'Personalizado', this._customImage);
        const syncIcon = () => {
            const t = toggles[settings.get_string('icon')] ?? toggles.squares;
            t.active = true;
        };
        syncIcon();
        settings.connect('changed::icon', syncIcon);
        iconGroup.add(flow);
        page.add(iconGroup);
        const optGroup = new Adw.PreferencesGroup();

        // Arquivo personalizado
        const fileRow = new Adw.ActionRow({
            title: 'Imagem personalizada',
            subtitle: customPath || 'Nenhuma imagem escolhida',
        });
        const chooseBtn = new Gtk.Button({label: 'Escolher…', valign: Gtk.Align.CENTER});
        chooseBtn.connect('clicked', () => {
            const filter = new Gtk.FileFilter({name: 'Imagens'});
            for (const t of ['image/svg+xml', 'image/png', 'image/jpeg'])
                filter.add_mime_type(t);
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter);
            const dialog = new Gtk.FileDialog({title: 'Escolha o ícone', filters, default_filter: filter});
            dialog.open(fileRow.get_root(), null, (d, res) => {
                try {
                    const file = d.open_finish(res);
                    if (!file)
                        return;
                    const path = file.get_path();
                    settings.set_string('custom-icon', path);
                    settings.set_string('icon', 'custom');
                    fileRow.subtitle = path;
                    this._customImage.set_from_gicon(Gio.FileIcon.new(file));
                } catch (e) {
                    if (!e.matches?.(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                        console.error(e);
                }
            });
        });
        fileRow.add_suffix(chooseBtn);
        optGroup.add(fileRow);

        optGroup.add(this._combo(settings, 'icon-color', 'Cor do ícone', [
            ['accent', 'Cor de destaque do sistema'],
            ['blue', 'Azul (estilo Windows)'],
            ['theme', 'Mesma cor do texto da barra'],
        ], 'Vale para ícones simbólicos (monocromáticos)'));
        optGroup.add(this._spin(settings, 'icon-size', 'Tamanho do ícone', 12, 32, 1, 'Em pixels'));
        page.add(optGroup);

        const behavior = new Adw.PreferencesGroup({title: 'Comportamento'});
        behavior.add(this._switch(settings, 'show-button', 'Mostrar botão na barra'));
        behavior.add(this._switch(settings, 'super-key', 'Abrir com a tecla Super',
            'Desligado, a tecla Super volta a abrir a Visão geral do GNOME'));
        page.add(behavior);

        const tip = new Adw.PreferencesGroup({
            description: 'Dica: clique com o botão direito no botão Iniciar para ver atalhos do sistema e abrir estas configurações.',
        });
        page.add(tip);
        page.add(this._resetButton(settings, ['icon', 'custom-icon', 'icon-color', 'icon-size', 'show-button', 'super-key']));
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
        ], 'Usada na linha da busca'));
        page.add(theme);

        const look = new Adw.PreferencesGroup({title: 'Janela do menu'});
        look.add(this._spin(settings, 'opacity', 'Opacidade do fundo', 60, 100, 1, 'Em %; valores menores deixam o fundo transparecer'));
        look.add(this._spin(settings, 'corner-radius', 'Arredondamento dos cantos', 0, 24, 1, 'Em pixels'));
        look.add(this._spin(settings, 'gap', 'Distância da barra de tarefas', 0, 64, 1, 'Em pixels'));
        look.add(this._switch(settings, 'animations', 'Animação ao abrir e fechar'));
        page.add(look);

        page.add(this._resetButton(settings, ['theme', 'accent', 'opacity', 'corner-radius', 'gap', 'animations']));
        return page;
    }

    _contentPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Conteúdo', icon_name: 'view-grid-symbolic'});

        const pinned = new Adw.PreferencesGroup({
            title: 'Fixados',
            description: 'O menu fica mais largo ou mais estreito conforme o número de colunas.',
        });
        pinned.add(this._spin(settings, 'pinned-columns', 'Colunas', 4, 8));
        pinned.add(this._spin(settings, 'pinned-rows', 'Linhas visíveis', 1, 6, 1, 'Além disso, a lista rola'));

        const resetPinned = new Adw.ActionRow({
            title: 'Restaurar lista de fixados',
            subtitle: 'Volta para os favoritos da barra de tarefas mais alguns apps padrão',
        });
        const resetBtn = new Gtk.Button({label: 'Restaurar', valign: Gtk.Align.CENTER, css_classes: ['destructive-action']});
        resetBtn.connect('clicked', () => {
            const f = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_config_dir(), 'start-menu', 'pinned.json']));
            try {
                f.delete(null);
            } catch {}
            // força a extensão a recarregar a lista
            settings.set_int('pinned-columns', settings.get_int('pinned-columns') === 8 ? 7 : settings.get_int('pinned-columns') + 1);
            settings.reset('pinned-columns');
            resetBtn.sensitive = false;
            resetPinned.subtitle = 'Lista restaurada';
        });
        resetPinned.add_suffix(resetBtn);
        pinned.add(resetPinned);
        page.add(pinned);

        const rec = new Adw.PreferencesGroup({title: 'Recomendado'});
        const showRec = this._switch(settings, 'show-recommended', 'Mostrar Recomendado e Arquivos recentes',
            'Desligado, os fixados ocupam o espaço todo');
        rec.add(showRec);
        const mode = this._combo(settings, 'recommended-mode', 'Aba aberta primeiro', [
            ['apps', 'Recomendado (apps novos e mais usados)'],
            ['files', 'Arquivos recentes'],
        ]);
        showRec.bind_property('active', mode, 'sensitive', 2 /* GObject.BindingFlags.SYNC_CREATE */);
        rec.add(mode);
        page.add(rec);

        const footer = new Adw.PreferencesGroup({title: 'Rodapé'});
        footer.add(this._switch(settings, 'show-user-name', 'Mostrar nome do usuário'));
        footer.add(this._switch(settings, 'show-files-shortcut', 'Atalho para Arquivos'));
        footer.add(this._switch(settings, 'show-settings-shortcut', 'Atalho para Configurações'));
        page.add(footer);

        page.add(this._resetButton(settings, ['pinned-columns', 'pinned-rows', 'show-recommended',
            'recommended-mode', 'show-user-name', 'show-files-shortcut', 'show-settings-shortcut']));
        return page;
    }
}
