// Janela de configurações da barra de tarefas (GTK4 + libadwaita)

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GWeather from 'gi://GWeather?version=4.0';
import Soup from 'gi://Soup?version=3.0';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class TaskbarPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(760, 780);
        window.set_search_enabled(true);

        window.add(this._barPage(settings));
        window.add(this._appsPage(settings));
        window.add(this._rightPage(settings));
        window.add(this._weatherPage(settings));
        window.add(this._appearancePage(settings));
    }

    // ---- helpers (iguais aos do menu Iniciar) ----------------------------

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

    _barPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Barra', icon_name: 'preferences-desktop-display-symbolic'});

        const pos = new Adw.PreferencesGroup({
            title: 'Posição',
            description: 'Com distância da borda, comprimento menor ou "do tamanho do conteúdo", a barra flutua; arredonde os cantos para o visual de doca.',
        });
        pos.add(this._combo(settings, 'position', 'Borda da tela', [
            ['bottom', 'Embaixo'],
            ['top', 'Em cima'],
            ['left', 'À esquerda'],
            ['right', 'À direita'],
        ]));
        pos.add(this._spin(settings, 'edge-margin', 'Distância da borda', 0, 64, 1,
            'Em pixels; acima de 0 a barra desgruda da borda e dos cantos'));
        const fit = this._switch(settings, 'fit-content', 'Do tamanho do conteúdo',
            'A barra cresce e encolhe conforme os ícones');
        const length = this._spin(settings, 'length', 'Comprimento', 30, 100, 1,
            'Em % da borda da tela');
        fit.bind_property('active', length, 'sensitive', 2 | 4 /* SYNC_CREATE | INVERT_BOOLEAN */);
        pos.add(fit);
        pos.add(length);
        pos.add(this._spin(settings, 'corner-radius', 'Arredondamento dos cantos', 0, 32, 1, 'Em pixels'));
        page.add(pos);

        const layout = new Adw.PreferencesGroup({title: 'Layout'});
        layout.add(this._combo(settings, 'alignment', 'Alinhamento dos ícones', [
            ['center', 'Centralizado'],
            ['left', 'No início (esquerda ou topo)'],
        ], 'O botão Iniciar acompanha os ícones'));
        layout.add(this._spin(settings, 'bar-height', 'Espessura da barra', 32, 72, 1,
            'Em pixels; é a altura, ou a largura se a barra estiver na lateral'));
        layout.add(this._spin(settings, 'icon-size', 'Tamanho dos ícones', 16, 48, 1, 'Em pixels'));
        layout.add(this._switch(settings, 'show-task-view', 'Botão Visão de tarefas',
            'Ao lado do Iniciar; abre as janelas e as áreas de trabalho'));
        page.add(layout);

        const behavior = new Adw.PreferencesGroup({title: 'Comportamento'});
        behavior.add(this._switch(settings, 'auto-hide', 'Ocultar automaticamente',
            'A barra some e volta quando o mouse encosta na borda da tela'));
        behavior.add(this._switch(settings, 'all-monitors', 'Mostrar em todos os monitores'));
        page.add(behavior);

        page.add(new Adw.PreferencesGroup({
            description: 'Dica: clique com o botão direito num espaço vazio da barra para abrir estas configurações.',
        }));
        page.add(this._resetButton(settings, ['position', 'edge-margin', 'fit-content', 'length', 'corner-radius',
            'alignment', 'bar-height', 'icon-size', 'show-task-view', 'auto-hide', 'all-monitors']));
        return page;
    }

    _appsPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Apps', icon_name: 'view-app-grid-symbolic'});

        const group = new Adw.PreferencesGroup({
            title: 'Janelas',
            description: 'Os apps fixados são os favoritos do GNOME. Use "Fixar na barra de tarefas" no menu Iniciar ou o clique direito num ícone da barra, e arraste para mudar a ordem.',
        });
        group.add(this._switch(settings, 'group-windows', 'Agrupar janelas do mesmo app',
            'Desligado, cada janela ganha seu próprio botão com o título'));
        group.add(this._switch(settings, 'window-previews', 'Prévia das janelas ao passar o mouse'));
        group.add(this._switch(settings, 'isolate-workspaces', 'Só janelas da área de trabalho atual'));
        group.add(this._switch(settings, 'isolate-monitors', 'Cada monitor mostra só as suas janelas',
            'Vale quando a barra aparece em vários monitores'));
        page.add(group);

        page.add(this._resetButton(settings, ['group-windows', 'window-previews', 'isolate-workspaces', 'isolate-monitors']));
        return page;
    }

    _rightPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Direita', icon_name: 'preferences-system-time-symbolic'});

        const group = new Adw.PreferencesGroup({title: 'O que mostrar à direita'});
        group.add(this._switch(settings, 'show-tray', 'Bandeja', 'Ícones de outros apps e extensões'));
        group.add(this._switch(settings, 'tray-contrast', 'Ajustar ícones de outros apps ao tema',
            'Ícones claros no tema claro (ou escuros no escuro), como o do Claude, ficam na cor do texto da barra'));
        group.add(this._switch(settings, 'show-status', 'Ícones de status', 'Rede, som, bateria e o menu do sistema'));
        const clock = this._switch(settings, 'show-clock', 'Relógio');
        group.add(clock);
        const date = this._switch(settings, 'show-date', 'Data abaixo da hora');
        clock.bind_property('active', date, 'sensitive', 2 /* GObject.BindingFlags.SYNC_CREATE */);
        group.add(date);
        group.add(this._switch(settings, 'show-desktop-button', 'Botão "Mostrar área de trabalho"',
            'Faixa fina no canto direito'));
        page.add(group);

        page.add(this._resetButton(settings, ['show-tray', 'tray-contrast', 'show-status', 'show-clock', 'show-date', 'show-desktop-button']));
        return page;
    }

    _weatherPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Clima', icon_name: 'weather-few-clouds-symbolic'});

        const main = new Adw.PreferencesGroup({
            title: 'Widget de clima',
            description: 'Fica no canto oposto aos ícones: à esquerda com os ícones centralizados, ao lado do relógio com os ícones no início. Dados do met.no, pela mesma biblioteca de clima do GNOME.',
        });
        const show = this._switch(settings, 'show-weather', 'Mostrar clima na barra');
        main.add(show);
        main.add(this._combo(settings, 'weather-units', 'Unidade', [
            ['c', 'Celsius (°C)'],
            ['f', 'Fahrenheit (°F)'],
        ]));
        page.add(main);

        const loc = new Adw.PreferencesGroup({title: 'Local'});
        const auto = this._switch(settings, 'weather-auto', 'Detectar automaticamente',
            'Usa os serviços de localização do sistema');
        loc.add(auto);

        const current = new Adw.ActionRow({title: 'Cidade escolhida'});
        const syncCurrent = () => {
            current.subtitle = settings.get_string('weather-city') || 'Nenhuma';
        };
        syncCurrent();
        settings.connect('changed::weather-city', syncCurrent);
        loc.add(current);

        const entry = new Adw.EntryRow({title: 'Buscar cidade (ex.: Soledade, RS)'});
        loc.description = 'A busca usa o banco de cidades do GNOME e, para cidades menores, o serviço de nomes do Open-Meteo pela internet (só o nome digitado é enviado).';
        loc.add(entry);
        page.add(loc);

        const results = new Adw.PreferencesGroup();
        page.add(results);
        let rows = [];
        let timeout = 0;
        let cancel = null;
        const world = GWeather.Location.get_world();
        const session = new Soup.Session({user_agent: 'taskbar-gnome-extension'});
        const norm = n => (n ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

        const clearRows = () => {
            rows.forEach(r => results.remove(r));
            rows = [];
        };
        const addRow = (title, subtitle, place) => {
            const row = new Adw.ActionRow({title, subtitle, activatable: !!place});
            if (place) {
                row.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
                row.connect('activated', () => {
                    settings.set_string('weather-city', place.name);
                    settings.set_double('weather-latitude', place.lat);
                    settings.set_double('weather-longitude', place.lon);
                    settings.set_boolean('weather-auto', false);
                    entry.text = '';
                });
            }
            results.add(row);
            rows.push(row);
        };

        // 1) banco de cidades do GWeather (offline, só cidades maiores)
        const searchLocal = q => {
            const found = [];
            const walk = l => {
                let child = null;
                while ((child = l.next_child(child)) !== null && found.length < 8) {
                    if (child.get_level() === GWeather.LocationLevel.CITY) {
                        if (norm(child.get_name()).startsWith(q))
                            found.push(child);
                    } else {
                        walk(child);
                    }
                }
            };
            walk(world);
            return found.map(city => {
                const [lat, lon] = city.get_coords();
                const subtitle = [city.get_parent()?.get_name(), city.get_country_name()].filter(Boolean)
                    .filter((v, i, a) => a.indexOf(v) === i).join(', ');
                return {name: city.get_name(), subtitle, lat, lon};
            });
        };

        // Siglas dos estados, para aceitar "Soledade, RS"
        const UF = {
            AC: 'Acre', AL: 'Alagoas', AP: 'Amapá', AM: 'Amazonas', BA: 'Bahia', CE: 'Ceará',
            DF: 'Distrito Federal', ES: 'Espírito Santo', GO: 'Goiás', MA: 'Maranhão', MT: 'Mato Grosso',
            MS: 'Mato Grosso do Sul', MG: 'Minas Gerais', PA: 'Pará', PB: 'Paraíba', PR: 'Paraná',
            PE: 'Pernambuco', PI: 'Piauí', RJ: 'Rio de Janeiro', RN: 'Rio Grande do Norte',
            RS: 'Rio Grande do Sul', RO: 'Rondônia', RR: 'Roraima', SC: 'Santa Catarina',
            SP: 'São Paulo', SE: 'Sergipe', TO: 'Tocantins',
        };
        // "cidade, estado/país" → [cidade, filtro]
        const splitQuery = text => {
            const [name, ...rest] = text.split(',');
            let filter = rest.join(',').trim();
            filter = UF[filter.toUpperCase()] ?? filter;
            return [name.trim(), norm(filter)];
        };

        // 2) busca online (Open-Meteo, sem cadastro): só o nome digitado é enviado
        const searchOnline = async (name, cancellable) => {
            const url = `https://geocoding-api.open-meteo.com/v1/search?count=20&language=pt&format=json&name=${
                encodeURIComponent(name)}`;
            const msg = Soup.Message.new('GET', url);
            const bytes = await session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable);
            if (msg.get_status() !== Soup.Status.OK)
                throw new Error(`HTTP ${msg.get_status()}`);
            const data = JSON.parse(new TextDecoder().decode(bytes.get_data()));
            return (data.results ?? []).map(r => ({
                name: r.name,
                subtitle: [r.admin1, r.country].filter(Boolean).join(', '),
                lat: r.latitude,
                lon: r.longitude,
            }));
        };

        const search = async text => {
            cancel?.cancel();
            clearRows();
            const [name, filter] = splitQuery(text);
            const q = norm(name);
            if (q.length < 2)
                return;
            const matches = p => !filter || norm(p.subtitle).includes(filter);
            const local = searchLocal(q).filter(matches);
            local.forEach(p => addRow(p.name, p.subtitle, p));
            addRow('Buscando na internet…', '', null);
            const loading = rows[rows.length - 1];

            const c = new Gio.Cancellable();
            cancel = c;
            let online = [];
            let failed = false;
            try {
                online = await searchOnline(name, c);
            } catch (e) {
                if (c.is_cancelled())
                    return;
                failed = true;
                console.log(`taskbar: busca de cidade online falhou: ${e.message}`);
            }
            if (c.is_cancelled())
                return;
            results.remove(loading);
            rows = rows.filter(r => r !== loading);
            // evita repetir cidades que já vieram do banco local
            const near = (a, b) => Math.abs(a.lat - b.lat) < 0.15 && Math.abs(a.lon - b.lon) < 0.15;
            // nome exato primeiro (ex.: "Soledade" antes de "Soledad")
            const extra = online.filter(o => matches(o) && !local.some(l => near(l, o)))
                .sort((a, b) => (norm(b.name) === q) - (norm(a.name) === q))
                .slice(0, 10);
            extra.forEach(p => addRow(p.name, p.subtitle, p));
            if (!local.length && !extra.length)
                addRow(failed ? 'Sem conexão para buscar na internet' : 'Nenhuma cidade encontrada', '', null);
        };
        entry.connect('changed', () => {
            if (timeout)
                GLib.source_remove(timeout);
            timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                timeout = 0;
                search(entry.text).catch(logError);
                return GLib.SOURCE_REMOVE;
            });
        });

        show.bind_property('active', loc, 'sensitive', 2);
        show.bind_property('active', results, 'sensitive', 2);

        page.add(this._resetButton(settings, ['show-weather', 'weather-units', 'weather-auto',
            'weather-city', 'weather-latitude', 'weather-longitude']));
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
        ], 'Usada no indicador do app em foco'));
        page.add(theme);

        const look = new Adw.PreferencesGroup({title: 'Fundo'});
        look.add(this._spin(settings, 'opacity', 'Opacidade do fundo', 60, 100, 1, 'Em %; valores menores deixam o fundo transparecer'));
        page.add(look);

        page.add(this._resetButton(settings, ['theme', 'accent', 'opacity']));
        return page;
    }
}
