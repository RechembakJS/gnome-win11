// Configurações da Pesquisa com IA (GTK4 + libadwaita)

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {KINDS, kindOf, parseProviders, modelsOf, allModelsOf, preferredOf, baseUrlOf, isLocalUrl, AiClient} from './lib/ai.js';
import {lookupKey, storeKey, storeKeySync, clearKey} from './lib/secrets.js';

const KIND_IDS = Object.keys(KINDS);

export default class SearchPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        this._settings = settings;
        this._window = window;
        this._client = new AiClient({timeout: 20});
        this._pendingKeys = new Map();
        window.connect('close-request', () => {
            // chave digitada sem clicar em ✓: salva antes de fechar
            for (const [id, get] of this._pendingKeys) {
                const [k, name] = get();
                if (k) {
                    try {
                        storeKeySync(id, name, k);
                    } catch (e) {
                        console.warn(`search@local: não salvou a chave: ${e.message}`);
                    }
                }
            }
            this._client.destroy();
            return false;
        });
        window.set_default_size(760, 820);
        window.set_search_enabled(true);

        window.add(this._aiPage(settings));
        window.add(this._privacyPage(settings));
        window.add(this._searchPage(settings));
        window.add(this._appearancePage(settings));
    }

    // ---- helpers (iguais aos da barra) -----------------------------------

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

    _resetButton(settings, keys, extra = null) {
        const btn = new Gtk.Button({
            label: 'Restaurar padrões',
            halign: Gtk.Align.CENTER,
            css_classes: ['pill'],
            margin_top: 12,
        });
        btn.connect('clicked', () => {
            keys.forEach(k => settings.reset(k));
            extra?.();
        });
        const group = new Adw.PreferencesGroup();
        group.add(btn);
        return group;
    }

    _toast(text) {
        this._window.add_toast(new Adw.Toast({title: text, timeout: 3}));
    }

    // ---- IA: provedores ---------------------------------------------------

    _providers() {
        return parseProviders(this._settings.get_string('providers'));
    }

    _saveProviders(list) {
        this._settings.set_string('providers', JSON.stringify(list));
    }

    _aiPage(settings) {
        const page = new Adw.PreferencesPage({title: 'IA', icon_name: 'starred-symbolic'});

        const main = new Adw.PreferencesGroup({
            title: 'Inteligência artificial',
            description: 'A pesquisa local nunca usa a internet. Uma pergunta só vai para um provedor quando você pede: Tab ou Ctrl+Enter na pesquisa, a linha "Perguntar à IA" ou uma mensagem no chat.',
        });
        main.add(this._switch(settings, 'ai-enabled', 'Perguntar à IA e mini chat',
            'Desligado, a pesquisa fica só local'));
        main.add(this._switch(settings, 'show-thinking', 'Mostrar o raciocínio',
            'Fica recolhido em "Pensando…"; um clique abre (quando o modelo envia o resumo)'));
        page.add(main);

        this._provGroup = new Adw.PreferencesGroup({
            title: 'Provedores',
            description: 'Cadastre um ou mais. As chaves ficam no chaveiro do GNOME (Senhas e chaves), nunca em arquivo ou nas configurações.',
        });
        const addBox = new Gtk.Box({spacing: 6});
        const kindDrop = Gtk.DropDown.new_from_strings(KIND_IDS.map(k => KINDS[k].label));
        kindDrop.valign = Gtk.Align.CENTER;
        const addBtn = new Gtk.Button({label: 'Adicionar', css_classes: ['suggested-action'], valign: Gtk.Align.CENTER});
        addBtn.connect('clicked', () => {
            const kind = KIND_IDS[kindDrop.selected];
            const list = this._providers();
            const n = list.filter(p => p.kind === kind).length;
            const name = KINDS[kind].label.replace(/ \(.*$/, '').replace(/Compatível com OpenAI.*/, 'Local');
            const p = {
                id: `p${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`,
                name: n ? `${name} ${n + 1}` : name,
                kind,
                baseUrl: KINDS[kind].baseUrl,
                models: KINDS[kind].models,
            };
            list.push(p);
            this._saveProviders(list);
            if (!settings.get_string('search-provider'))
                settings.set_string('search-provider', p.id);
            if (!settings.get_string('chat-provider'))
                settings.set_string('chat-provider', p.id);
            this._fillProviders(p.id);
        });
        addBox.append(kindDrop);
        addBox.append(addBtn);
        this._provGroup.set_header_suffix(addBox);
        page.add(this._provGroup);
        this._provRows = [];

        this._defGroup = new Adw.PreferencesGroup({title: 'Padrões'});
        page.add(this._defGroup);
        this._fillProviders();
        // provedores e chaves não voltam ao padrão: remova cada um no seu cartão
        page.add(this._resetButton(settings, ['ai-enabled', 'show-thinking', 'chat-model', 'search-model'], () => this._fillDefaults()));
        return page;
    }

    _fillProviders(expandId = null) {
        this._pendingKeys?.clear();
        this._provRows.forEach(r => this._provGroup.remove(r));
        this._provRows = [];
        const list = this._providers();
        if (!list.length) {
            const empty = new Adw.ActionRow({
                title: 'Nenhum provedor cadastrado',
                subtitle: 'Escolha o tipo acima e clique em Adicionar. Para testar sem internet, use "Compatível com OpenAI" com o Ollama.',
            });
            this._provGroup.add(empty);
            this._provRows.push(empty);
        }
        for (const p of list) {
            const row = this._providerRow(p);
            row.expanded = p.id === expandId;
            this._provGroup.add(row);
            this._provRows.push(row);
        }
        this._fillDefaults();
    }

    _update(id, changes) {
        const list = this._providers();
        const p = list.find(x => x.id === id);
        if (!p)
            return null;
        Object.assign(p, changes);
        this._saveProviders(list);
        return p;
    }

    _providerRow(p) {
        const kind = kindOf(p);
        const row = new Adw.ExpanderRow({title: GLib.markup_escape_text(p.name, -1), subtitle: kind.label});

        const name = new Adw.EntryRow({title: 'Nome', text: p.name});
        name.connect('changed', () => {
            const v = name.text.trim();
            if (!v)
                return;
            this._update(p.id, {name: v});
            row.title = GLib.markup_escape_text(v, -1);
            this._fillDefaults();
        });
        row.add_row(name);

        const kindRow = new Adw.ComboRow({
            title: 'Tipo',
            model: Gtk.StringList.new(KIND_IDS.map(k => KINDS[k].label)),
            selected: Math.max(0, KIND_IDS.indexOf(p.kind)),
        });
        row.add_row(kindRow);

        const url = new Adw.EntryRow({title: 'Endereço da API (URL base)', text: baseUrlOf(p)});
        url.connect('changed', () => this._update(p.id, {baseUrl: url.text.trim()}));
        row.add_row(url);

        // Modelos preferidos: marcados numa lista com busca; o chat mostra só eles
        const models = new Adw.ActionRow({title: 'Modelos preferidos', subtitle: ''});
        const syncModels = () => {
            const cur = this._providers().find(x => x.id === p.id) ?? p;
            const pref = preferredOf(cur), all = allModelsOf(cur);
            models.subtitle = pref.length
                ? `${pref.length} marcados: ${pref.slice(0, 3).join(', ')}${pref.length > 3 ? '…' : ''}`
                : all.length ? `Nenhum marcado: o chat lista todos os ${all.length}` : 'Teste a conexão para listar os modelos da chave';
        };
        syncModels();
        const pick = new Gtk.Button({label: 'Escolher…', valign: Gtk.Align.CENTER});
        pick.connect('clicked', () => this._modelsDialog(p.id, syncModels, () => testBtn.emit('clicked')));
        models.add_suffix(pick);
        models.activatable_widget = pick;
        row.add_row(models);

        kindRow.connect('notify::selected', () => {
            const k = KIND_IDS[kindRow.selected];
            if (!k || k === p.kind)
                return;
            p.kind = k;
            // troca o endereço e os modelos sugeridos só se ainda estavam no padrão
            const old = this._providers().find(x => x.id === p.id);
            const def = Object.values(KINDS);
            const changes = {kind: k};
            if (!old?.baseUrl || def.some(d => d.baseUrl === old.baseUrl))
                changes.baseUrl = KINDS[k].baseUrl;
            if (k !== old?.kind)
                changes.fetched = [];
            this._update(p.id, changes);
            if (changes.baseUrl !== undefined)
                url.text = changes.baseUrl;
            syncModels();
            row.subtitle = KINDS[k].label;
        });

        // Chave
        const keyRow = new Adw.PasswordEntryRow({
            title: 'Chave de API (fica no chaveiro do GNOME)',
            show_apply_button: true,
        });
        const keyState = new Adw.ActionRow({title: 'Chave', subtitle: 'Verificando…'});
        const syncKey = async () => {
            const k = await lookupKey(p.id);
            keyState.subtitle = k
                ? 'Salva no chaveiro do GNOME'
                : kindOf(this._providers().find(x => x.id === p.id) ?? p).needsKey
                    ? 'Não cadastrada'
                    : 'Não cadastrada (opcional para servidores locais)';
            clearBtn.sensitive = !!k;
        };
        this._pendingKeys.set(p.id, () => [keyRow.text.trim(), this._providers().find(x => x.id === p.id)?.name ?? p.name]);
        keyRow.connect('apply', async () => {
            const k = keyRow.text.trim();
            if (!k)
                return;
            try {
                await storeKey(p.id, this._providers().find(x => x.id === p.id)?.name ?? p.name, k);
                keyRow.text = '';
                this._toast('Chave salva no chaveiro');
                testBtn.emit('clicked');   // busca os modelos com a chave salva
            } catch (e) {
                this._toast(`Não foi possível salvar no chaveiro: ${e.message}`);
            }
            syncKey().catch(logError);
        });
        row.add_row(keyRow);
        const clearBtn = new Gtk.Button({label: 'Apagar chave', valign: Gtk.Align.CENTER, css_classes: ['flat']});
        clearBtn.connect('clicked', async () => {
            await clearKey(p.id);
            this._toast('Chave apagada do chaveiro');
            syncKey().catch(logError);
        });
        keyState.add_suffix(clearBtn);
        row.add_row(keyState);
        syncKey().catch(logError);

        // Testar conexão / remover
        const test = new Adw.ActionRow({
            title: 'Testar conexão',
            subtitle: 'Lista os modelos do provedor; não gasta tokens',
        });
        const spinner = new Gtk.Spinner({valign: Gtk.Align.CENTER});
        const testBtn = new Gtk.Button({label: 'Testar conexão', valign: Gtk.Align.CENTER});
        let found = [];
        testBtn.connect('clicked', async () => {
            const cur = this._providers().find(x => x.id === p.id) ?? p;
            const k = keyRow.text.trim() || await lookupKey(p.id);
            if (!k && kindOf(cur).needsKey) {
                test.subtitle = 'Informe a chave primeiro';
                return;
            }
            testBtn.sensitive = false;
            spinner.start();
            test.subtitle = `Conectando a ${baseUrlOf(cur)}…`;
            try {
                found = await this._client.listModels(cur, k);
                // a chave digitada funcionou: salva no chaveiro (sem precisar do ✓)
                if (keyRow.text.trim()) {
                    await storeKey(p.id, cur.name, keyRow.text.trim());
                    keyRow.text = '';
                    this._toast('Chave salva no chaveiro');
                    syncKey().catch(logError);
                }
                // guarda a lista: o chat usa estes modelos (o 1º é o padrão)
                this._update(p.id, {fetched: found});
                syncModels();
                this._fillDefaults();
                test.subtitle = found.length
                    ? `Conectado ✓ ${found.length} modelos disponíveis: ${found.slice(0, 4).join(', ')}${found.length > 4 ? '…' : ''}`
                    : 'Conectado ✓ (o provedor não listou modelos)';
            } catch (e) {
                test.subtitle = `Falhou: ${e.message}`;
            } finally {
                spinner.stop();
                testBtn.sensitive = true;
            }
        });
        test.add_suffix(spinner);
        test.add_suffix(testBtn);
        row.add_row(test);

        const remove = new Adw.ActionRow({title: 'Remover este provedor'});
        const rmBtn = new Gtk.Button({label: 'Remover', valign: Gtk.Align.CENTER, css_classes: ['destructive-action']});
        rmBtn.connect('clicked', async () => {
            await clearKey(p.id);
            this._saveProviders(this._providers().filter(x => x.id !== p.id));
            for (const key of ['search-provider', 'chat-provider']) {
                if (this._settings.get_string(key) === p.id)
                    this._settings.set_string(key, this._providers()[0]?.id ?? '');
            }
            this._fillProviders();
        });
        remove.add_suffix(rmBtn);
        row.add_row(remove);

        const local = isLocalUrl(baseUrlOf(p));
        if (!local && !kind.needsKey)
            row.subtitle = `${kind.label} · pela internet`;
        return row;
    }

    // Lista com busca para marcar os modelos preferidos
    _modelsDialog(id, onChange, runTest) {
        const cur = this._providers().find(x => x.id === id);
        if (!cur)
            return;
        const all = allModelsOf(cur);
        const dialog = new Adw.Dialog({title: `Modelos de ${cur.name}`, content_width: 480, content_height: 620});
        const view = new Adw.ToolbarView();
        view.add_top_bar(new Adw.HeaderBar());
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 8,
            margin_top: 6, margin_bottom: 12, margin_start: 12, margin_end: 12});
        const searchEntry = new Gtk.SearchEntry({placeholder_text: `Buscar entre ${all.length} modelos`});
        box.append(searchEntry);
        const info = new Gtk.Label({wrap: true, xalign: 0, css_classes: ['dim-label'],
            label: 'Marque os modelos que quer ver no chat. Sem nenhum marcado, o chat mostra todos. A busca do chat sempre acha todos.'});
        box.append(info);
        if (!all.length) {
            const empty = new Adw.StatusPage({title: 'Nenhum modelo listado ainda',
                description: 'Teste a conexão (com a chave salva) para buscar os modelos que ela oferece.', vexpand: true});
            const b = new Gtk.Button({label: 'Testar conexão', halign: Gtk.Align.CENTER, css_classes: ['pill', 'suggested-action']});
            b.connect('clicked', () => {
                dialog.close();
                runTest();
            });
            empty.set_child(b);
            box.append(empty);
        } else {
            const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.NONE, css_classes: ['boxed-list']});
            const checked = new Set(preferredOf(cur));
            const save = () => {
                // na ordem da lista do provedor
                const order = [...all.filter(m => checked.has(m)), ...[...checked].filter(m => !all.includes(m))];
                this._update(id, {models: order.join(', ')});
                count.label = `${checked.size} marcados`;
                onChange();
                this._fillDefaults();
            };
            for (const m of all) {
                const r = new Adw.ActionRow({title: GLib.markup_escape_text(m, -1)});
                r._model = m;
                const cb = new Gtk.CheckButton({active: checked.has(m), valign: Gtk.Align.CENTER});
                cb.connect('toggled', () => {
                    cb.active ? checked.add(m) : checked.delete(m);
                    save();
                });
                r.add_prefix(cb);
                r.activatable_widget = cb;
                list.append(r);
            }
            const q = () => searchEntry.text.trim().toLowerCase();
            list.set_filter_func(r => !q() || r._model.toLowerCase().includes(q()));
            searchEntry.connect('search-changed', () => list.invalidate_filter());
            const scroll = new Gtk.ScrolledWindow({vexpand: true, hscrollbar_policy: Gtk.PolicyType.NEVER, child: list});
            box.append(scroll);
            const bottom = new Gtk.Box({spacing: 8});
            const count = new Gtk.Label({label: `${checked.size} marcados`, hexpand: true, xalign: 0, css_classes: ['dim-label']});
            const clear = new Gtk.Button({label: 'Desmarcar todos', css_classes: ['flat']});
            clear.connect('clicked', () => {
                checked.clear();
                for (let r = list.get_first_child(); r; r = r.get_next_sibling())
                    r.activatable_widget && (r.activatable_widget.active = false);
                save();
            });
            bottom.append(count);
            bottom.append(clear);
            box.append(bottom);
        }
        view.set_content(box);
        dialog.set_child(view);
        dialog.present(this._window);
        this._lastDialog = dialog;
    }

    _fillDefaults() {
        this._defRows?.forEach(r => this._defGroup.remove(r));
        this._defRows = [];
        const list = this._providers();
        const names = list.map(p => p.name);
        if (!list.length) {
            this._defGroup.description = 'Cadastre um provedor primeiro.';
            return;
        }
        this._defGroup.description = 'Qual provedor responde cada coisa (no chat dá para trocar o modelo a qualquer momento).';
        const mk = (key, modelKey, title, subtitle) => {
            const row = new Adw.ComboRow({title, subtitle, model: Gtk.StringList.new(names)});
            const i = list.findIndex(p => p.id === this._settings.get_string(key));
            row.selected = i < 0 ? 0 : i;
            const modelRow = new Adw.ComboRow({title: `Modelo (${title.toLowerCase()})`});
            let options = [];
            const fillModels = () => {
                const p = list[row.selected];
                // preferidos, ou todos se nenhum foi marcado
                const ms = p ? modelsOf(p) : [];
                const want = this._settings.get_string(modelKey);
                options = ['', ...ms];
                if (want && !ms.includes(want) && p && allModelsOf(p).includes(want))
                    options.push(want);
                modelRow.model = Gtk.StringList.new(options.map(m => m || `O primeiro da lista${ms[0] ? ` (${ms[0]})` : ''}`));
                const j = options.indexOf(want);
                modelRow.selected = j < 0 ? 0 : j;
            };
            fillModels();
            row.connect('notify::selected', () => {
                const id = list[row.selected]?.id;
                if (id && id !== this._settings.get_string(key)) {
                    this._settings.set_string(key, id);
                    this._settings.set_string(modelKey, '');
                }
                fillModels();
            });
            modelRow.connect('notify::selected', () => {
                const m = options[modelRow.selected];
                if (m !== undefined && m !== this._settings.get_string(modelKey))
                    this._settings.set_string(modelKey, m);
            });
            for (const r of [row, modelRow]) {
                this._defGroup.add(r);
                this._defRows.push(r);
            }
        };
        mk('chat-provider', 'chat-model', 'Chat', 'Provedor dos novos chats (no chat dá para trocar, e o menu tem "Usar como padrão")');
        mk('search-provider', 'search-model', 'Pergunta da pesquisa', 'Tab / Ctrl+Enter na caixa de pesquisa');
    }

    // ---- Privacidade ----------------------------------------------------

    _privacyPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Privacidade', icon_name: 'security-high-symbolic'});

        const tools = new Adw.PreferencesGroup({
            title: 'Ferramentas da IA',
            description: 'A IA só vê o que as ferramentas devolvem, e o painel mostra cada ferramenta usada e o que foi enviado. Ela pode procurar, listar pastas, ler arquivos de texto e abrir itens. Nunca executa comandos nem altera ou apaga arquivos. Abrir algo sempre pede a sua confirmação.',
        });
        tools.add(this._switch(settings, 'ai-tools', 'Deixar a IA procurar no computador',
            'Apps, configurações, arquivos e calculadora, pelos mesmos provedores da pesquisa'));
        tools.add(this._switch(settings, 'ai-install', 'Ajudar a instalar programas',
            'Procura no Flathub, na Snap Store e no APT; instalar sempre pede a sua confirmação e o sistema pode pedir a senha'));
        tools.add(this._combo(settings, 'ai-file-names', 'Nomes de arquivos e pastas', [
            ['allow', 'Enviar quando a IA procurar'],
            ['ask', 'Perguntar antes (uma vez por conversa)'],
            ['never', 'Nunca enviar'],
        ]));
        tools.add(this._combo(settings, 'ai-file-content', 'Conteúdo de arquivos', [
            ['ask', 'Perguntar a cada arquivo'],
            ['never', 'Nunca enviar'],
        ], 'Só arquivos de texto da pasta pessoal, até 20 mil caracteres; pastas como ~/.ssh ficam de fora'));
        page.add(tools);

        const net = new Adw.PreferencesGroup({title: 'Rede'});
        net.add(this._spin(settings, 'ai-timeout', 'Tempo máximo sem resposta', 10, 600, 5,
            'Em segundos; depois disso a pergunta é cancelada com um aviso'));
        page.add(net);

        page.add(this._resetButton(settings, ['ai-tools', 'ai-install', 'ai-file-names', 'ai-file-content', 'ai-timeout']));
        return page;
    }

    // ---- Pesquisa -------------------------------------------------------

    _searchPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Pesquisa', icon_name: 'system-search-symbolic'});

        const bar = new Adw.PreferencesGroup({
            title: 'Na barra de tarefas',
            description: 'Fica ao lado do botão Iniciar. Na barra vertical aparece só o ícone.',
        });
        bar.add(this._combo(settings, 'bar-style', 'Mostrar', [
            ['box', 'Caixa de pesquisa'],
            ['icon', 'Só o ícone'],
            ['hidden', 'Oculto (só pelo atalho)'],
        ]));
        bar.add(this._spin(settings, 'box-width', 'Largura da caixa', 120, 360, 10, 'Em pixels'));
        page.add(bar);

        const res = new Adw.PreferencesGroup({
            title: 'Resultados',
            description: 'Os provedores de busca do GNOME podem ser ligados e desligados em Configurações → Pesquisa.',
        });
        res.add(this._switch(settings, 'show-files', 'Arquivos, configurações e calculadora',
            'Usa os provedores de busca do GNOME; desligado, só apps'));
        res.add(this._spin(settings, 'max-per-group', 'Resultados por grupo', 1, 10));
        page.add(res);

        const keys = new Adw.PreferencesGroup({
            title: 'Atalhos de teclado',
            description: GLib.markup_escape_text('Opcional. Escreva no formato do GNOME, por exemplo <Super>s ou <Super><Shift>c, e confirme com ✓. Deixe vazio para não usar atalho. (No GNOME, <Super>s abre as Configurações rápidas.)', -1),
        });
        keys.add(this._shortcutRow(settings, 'search-shortcut', 'Abrir a pesquisa'));
        keys.add(this._shortcutRow(settings, 'chat-shortcut', 'Abrir o chat'));
        page.add(keys);

        page.add(this._resetButton(settings, ['bar-style', 'box-width', 'show-files', 'max-per-group',
            'search-shortcut', 'chat-shortcut']));
        return page;
    }

    _shortcutRow(settings, key, title) {
        const row = new Adw.EntryRow({title, show_apply_button: true});
        const sync = () => {
            row.text = settings.get_strv(key)[0] ?? '';
        };
        sync();
        settings.connect(`changed::${key}`, sync);
        row.connect('apply', () => {
            const v = row.text.trim();
            if (!v) {
                settings.set_strv(key, []);
                return;
            }
            const [ok, keyval] = Gtk.accelerator_parse(v);
            if (!ok || !keyval) {
                this._toast(`Atalho inválido: ${v}`);
                sync();
                return;
            }
            settings.set_strv(key, [v]);
        });
        return row;
    }

    // ---- Aparência ------------------------------------------------------

    _appearancePage(settings) {
        const page = new Adw.PreferencesPage({title: 'Aparência', icon_name: 'applications-graphics-symbolic'});
        const theme = new Adw.PreferencesGroup({title: 'Tema'});
        theme.add(this._combo(settings, 'theme', 'Modo', [
            ['taskbar', 'Igual à barra de tarefas'],
            ['system', 'Seguir o sistema'],
            ['light', 'Claro'],
            ['dark', 'Escuro'],
        ]));
        theme.add(this._combo(settings, 'accent', 'Cor de destaque', [
            ['taskbar', 'Igual à barra de tarefas'],
            ['system', 'Cor de destaque do sistema'],
            ['blue', 'Azul (estilo Windows)'],
        ]));
        page.add(theme);

        const size = new Adw.PreferencesGroup({title: 'Painel'});
        size.add(this._spin(settings, 'panel-width', 'Largura', 480, 960, 10, 'Em pixels'));
        size.add(this._spin(settings, 'panel-height', 'Altura', 360, 900, 10, 'Em pixels'));
        page.add(size);

        page.add(this._resetButton(settings, ['theme', 'accent', 'panel-width', 'panel-height']));
        return page;
    }
}
