// Painel da pesquisa (estilo Windows 11), acima da barra: aba Pesquisa
// (apps, configurações, arquivos, calculadora, sem rede) e aba Chat (IA com
// streaming, ferramentas locais com confirmação, histórico, troca de modelo).

import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';

import {kindOf, modelsOf, allModelsOf, preferredOf, parseProviders, baseUrlOf, hostOf, isLocalUrl, AiError} from './lib/ai.js';
import {lookupKey} from './lib/secrets.js';
import {renderMarkdown} from './lib/markdown.js';
import {TOOL_DEFS, SOFTWARE_TOOL_DEFS, ToolRunner, systemLanguage} from './tools.js';

const MAX_STEPS = 8;     // idas e voltas de ferramentas por pergunta

function scaleFactor() {
    return St.ThemeContext.get_for_stage(global.stage).scale_factor;
}

function label(text, style_class, extra = {}) {
    const l = new St.Label({text, style_class, y_align: Clutter.ActorAlign.CENTER, ...extra});
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

// Rótulo com várias linhas (quebra de palavra), opcionalmente com marcação
function wrapLabel(text, style_class, markup = false) {
    const l = new St.Label({style_class, x_expand: true});
    const t = l.clutter_text;
    t.line_wrap = true;
    t.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    t.ellipsize = Pango.EllipsizeMode.NONE;
    if (markup)
        t.set_markup(text);
    else
        t.set_text(text);
    return l;
}

function iconButton(iconName, accessible, style_class = 'sr-icon-btn') {
    return new St.Button({
        style_class,
        child: new St.Icon({icon_name: iconName, style_class: 'sr-icon-btn-icon'}),
        accessible_name: accessible,
        can_focus: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
}

function pill(text, iconName, style_class = 'sr-pill') {
    const box = new St.BoxLayout({style_class: 'sr-pill-box'});
    if (iconName)
        box.add_child(new St.Icon({icon_name: iconName, style_class: 'sr-pill-icon'}));
    box.add_child(label(text, 'sr-pill-label'));
    return new St.Button({style_class, child: box, can_focus: true, y_align: Clutter.ActorAlign.CENTER});
}

// ---------------------------------------------------------------------------
// Uma resposta da IA no chat (texto em streaming + Markdown)

class AssistantView {
    constructor(chat, providerName, model) {
        this._chat = chat;
        this.text = '';
        this._renderId = 0;
        this.actor = new St.BoxLayout({style_class: 'sr-msg sr-msg-ai', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const head = new St.BoxLayout({style_class: 'sr-msg-head'});
        head.add_child(new St.Icon({gicon: chat.aiIcon, style_class: 'sr-msg-ai-icon'}));
        head.add_child(label(`${providerName} · ${model}`, 'sr-msg-model'));
        this.actor.add_child(head);
        this._body = new St.BoxLayout({style_class: 'sr-msg-body', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this.actor.add_child(this._body);
        this._status = label('Conectando…', 'sr-msg-status');
        this.actor.add_child(this._status);
        this.actor.connect('destroy', () => {
            this.destroyed = true;
            if (this._renderId)
                GLib.source_remove(this._renderId);
            this._renderId = 0;
        });
    }

    // Raciocínio: fica recolhido ("Pensando…" / "Raciocínio · 8 s"); um clique
    // mostra o texto (quando o provedor manda o resumo do raciocínio)
    thinking(delta = '') {
        if (this.destroyed)
            return;
        this.thinkingText = (this.thinkingText ?? '') + (delta ?? '');
        this._thinkStart ??= GLib.get_monotonic_time();
        if (!this.text)
            this._status.text = 'Pensando…';
        if (!this._chat.showThinking)
            return;
        if (!this._think) {
            this._think = new St.BoxLayout({style_class: 'sr-think', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            const head = new St.BoxLayout({style_class: 'sr-think-head'});
            this._thinkArrow = new St.Icon({icon_name: 'pan-end-symbolic', style_class: 'sr-think-arrow'});
            this._thinkLabel = label('Pensando…', 'sr-think-label');
            head.add_child(this._thinkArrow);
            head.add_child(this._thinkLabel);
            this._thinkBtn = new St.Button({style_class: 'sr-think-btn', child: head, can_focus: true, x_align: Clutter.ActorAlign.START});
            this._thinkText = wrapLabel('', 'sr-think-text');
            this._thinkText.visible = false;
            this._thinkBtn.connect('clicked', () => {
                this._thinkText.visible = !this._thinkText.visible;
                this._thinkArrow.icon_name = this._thinkText.visible ? 'pan-down-symbolic' : 'pan-end-symbolic';
            });
            this._think.add_child(this._thinkBtn);
            this._think.add_child(this._thinkText);
            this.actor.insert_child_above(this._think, this.actor.get_first_child());
        }
        this._thinkText.text = this.thinkingText.trim() || 'O provedor não mostra o raciocínio deste modelo.';
    }

    _endThinking() {
        if (!this._thinkStart || this._thinkEnd)
            return;
        this._thinkEnd = GLib.get_monotonic_time();
        const secs = Math.max(1, Math.round((this._thinkEnd - this._thinkStart) / 1e6));
        if (this._thinkLabel && !this.destroyed)
            this._thinkLabel.text = this.thinkingText?.trim() ? `Raciocínio · ${secs} s` : `Pensou por ${secs} s`;
    }

    append(delta) {
        this.text += delta;
        if (this.destroyed)
            return;
        this._endThinking();
        this._status.text = 'Escrevendo…';
        if (!this._renderId) {
            this._renderId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
                this._renderId = 0;
                this._render();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _render() {
        this._body.destroy_all_children();
        for (const b of renderMarkdown(this.text)) {
            if (b.type === 'code') {
                const box = new St.BoxLayout({style_class: 'sr-code', x_expand: true});
                box.add_child(wrapLabel(b.text, 'sr-code-text'));
                this._body.add_child(box);
            } else {
                this._body.add_child(wrapLabel(b.markup, 'sr-msg-text', true));
            }
        }
        this._chat.scrollToEnd();
    }

    finish(stopReason) {
        if (this.destroyed)
            return;
        if (this._renderId) {
            GLib.source_remove(this._renderId);
            this._renderId = 0;
        }
        this._endThinking();
        this._render();
        this._status.destroy();
        if (stopReason === 'max_tokens')
            this._body.add_child(label('(resposta cortada: limite de tamanho)', 'sr-msg-note'));
        if (this.text.trim()) {
            const foot = new St.BoxLayout({style_class: 'sr-msg-foot'});
            const copy = pill('Copiar', 'edit-copy-symbolic', 'sr-pill sr-pill-small');
            copy.connect('clicked', () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, this.text);
                copy.child.get_children()[1].text = 'Copiado';
            });
            foot.add_child(copy);
            this.actor.add_child(foot);
        } else if (this._body.get_n_children() === 0 && !this._think) {
            this.actor.destroy();
        }
    }

    fail() {
        if (this.destroyed)
            return;
        if (!this.text)
            this.actor.destroy();
        else
            this.finish(null);
    }
}

// ---------------------------------------------------------------------------

export const SearchPanel = GObject.registerClass({
    Signals: {'open-changed': {param_types: [GObject.TYPE_BOOLEAN]}},
}, class SearchPanel extends St.Widget {
    _init(ext) {
        super._init({
            style_class: 'sr-layer',
            reactive: false,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._ext = ext;
        this._settings = ext.settings;
        this._grab = null;
        this._menu = null;
        this._isOpen = false;
        this.aiIcon = Gio.FileIcon.new(Gio.File.new_for_path(`${ext.path}/icons/ai-symbolic.svg`));

        // estado da pesquisa
        this._rows = [];
        this._selected = -1;
        this._searchCancel = null;
        this._remoteId = 0;
        this._remotePending = false;

        // estado do chat
        this.messages = [];
        this._sel = null;              // {providerId, model}
        this._running = null;          // Gio.Cancellable da pergunta em andamento
        this._pendingAsks = new Set();
        this._tools = new ToolRunner({
            localSearch: ext.localSearch,
            settings: this._settings,
            ask: req => this._ask(req),
        });

        this._build();

        // GNOME 50: não devolver EVENT_STOP para cliques dentro do painel,
        // senão o Clutter.ClickGesture dos St.Button filhos é cancelado.
        this.connect('button-press-event', (_a, ev) => {
            const target = global.stage.get_event_actor(ev);
            if (this._menu && !this._menu.contains(target)) {
                this._closeMenu();
                return this._box.contains(target) ? Clutter.EVENT_PROPAGATE : Clutter.EVENT_STOP;
            }
            if (this._box.contains(target) || this._menu?.contains(target))
                return Clutter.EVENT_PROPAGATE;
            this.close();
            return Clutter.EVENT_STOP;
        });
        this.connect('key-press-event', (_a, ev) => this._onKey(ev));
        Main.layoutManager.uiGroup.add_child(this);
    }

    get isOpen() { return this._isOpen; }
    get showThinking() { return this._settings.get_boolean('show-thinking'); }
    get tab() { return this._tab; }
    get running() { return this._running !== null; }

    // ---- montagem -------------------------------------------------------

    _build() {
        this._box = new St.BoxLayout({style_class: 'sr-panel', orientation: Clutter.Orientation.VERTICAL, reactive: true});
        this.add_child(this._box);

        // Cabeçalho: abas + configurações
        const head = new St.BoxLayout({style_class: 'sr-head', x_expand: true});
        this._tabSearch = this._tabButton('Pesquisa', 'system-search-symbolic', 'search');
        this._tabChat = this._tabButton('Chat', null, 'chat');
        this._tabChat.child.insert_child_at_index(new St.Icon({gicon: this.aiIcon, style_class: 'sr-tab-icon'}), 0);
        head.add_child(this._tabSearch);
        head.add_child(this._tabChat);
        head.add_child(new St.Widget({x_expand: true}));
        const prefs = iconButton('emblem-system-symbolic', 'Configurações da pesquisa');
        prefs.connect('clicked', () => {
            this.close();
            this._ext.openPreferences();
        });
        head.add_child(prefs);
        this._box.add_child(head);

        this._stack = new St.Widget({layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true});
        this._box.add_child(this._stack);
        this._buildSearchPage();
        this._buildChatPage();
        this._showTab('search');
    }

    _tabButton(text, iconName, tab) {
        const box = new St.BoxLayout({style_class: 'sr-tab-box'});
        if (iconName)
            box.add_child(new St.Icon({icon_name: iconName, style_class: 'sr-tab-icon'}));
        box.add_child(label(text, 'sr-tab-label'));
        const b = new St.Button({style_class: 'sr-tab', child: box, can_focus: true, toggle_mode: false});
        b.connect('clicked', () => this._showTab(tab, true));
        return b;
    }

    _buildSearchPage() {
        const page = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_expand: true});
        this._searchPage = page;

        this._entry = new St.Entry({
            style_class: 'sr-entry',
            hint_text: 'Digite aqui para pesquisar',
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon({icon_name: 'system-search-symbolic', style_class: 'sr-entry-icon'}),
        });
        this._entry.clutter_text.connect('text-changed', () => this._onSearchChanged());
        this._entry.clutter_text.connect('key-press-event', (_a, ev) => this._onSearchKey(ev));
        page.add_child(this._entry);

        this._results = new St.BoxLayout({style_class: 'sr-results', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this._resultsScroll = new St.ScrollView({
            style_class: 'sr-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: true,
            child: this._results,
        });
        page.add_child(this._resultsScroll);
        this._stack.add_child(page);
    }

    _buildChatPage() {
        const page = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_expand: true});
        this._chatPage = page;

        // Aviso de para onde vão as mensagens
        this._netNote = new St.BoxLayout({style_class: 'sr-net-note', x_expand: true});
        this._netIcon = new St.Icon({icon_name: 'network-workgroup-symbolic', style_class: 'sr-net-icon'});
        this._netLabel = label('', 'sr-net-label', {x_expand: true});
        this._netNote.add_child(this._netIcon);
        this._netNote.add_child(this._netLabel);
        page.add_child(this._netNote);

        this._chatList = new St.BoxLayout({style_class: 'sr-chat-list', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this._chatScroll = new St.ScrollView({
            style_class: 'sr-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: true,
            child: this._chatList,
        });
        page.add_child(this._chatScroll);
        // acompanha o fim da conversa enquanto o usuário não rolar para cima
        this._stick = true;
        const adj = this._chatScroll.vadjustment;
        adj.connect('notify::upper', () => {
            if (this._stick)
                adj.value = adj.upper - adj.page_size;
        });
        adj.connect('notify::value', () => {
            this._stick = adj.value >= adj.upper - adj.page_size - 24;
        });

        // Rodapé: modelo, nova conversa, campo, enviar/parar
        const tools = new St.BoxLayout({style_class: 'sr-chat-tools', x_expand: true});
        this._modelBtn = pill('', 'pan-down-symbolic', 'sr-pill sr-model-btn');
        // ícone depois do texto, como um menu suspenso
        const mb = this._modelBtn.child;
        mb.set_child_at_index(mb.get_children()[0], 1);
        this._modelBtn.connect('clicked', () => this._showModelMenu());
        tools.add_child(this._modelBtn);
        tools.add_child(new St.Widget({x_expand: true}));
        this._newBtn = pill('Nova conversa', 'list-add-symbolic');
        this._newBtn.connect('clicked', () => this.newChat());
        tools.add_child(this._newBtn);
        page.add_child(tools);

        const inputRow = new St.BoxLayout({style_class: 'sr-chat-input-row', x_expand: true});
        this._chatEntry = new St.Entry({
            style_class: 'sr-entry sr-chat-entry',
            hint_text: 'Pergunte qualquer coisa…',
            can_focus: true,
            x_expand: true,
        });
        this._chatEntry.clutter_text.connect('activate', () => this._sendFromChat());
        inputRow.add_child(this._chatEntry);
        this._sendBtn = iconButton('go-up-symbolic', 'Enviar', 'sr-icon-btn sr-send');
        this._sendBtn.connect('clicked', () => (this._running ? this.stop() : this._sendFromChat()));
        inputRow.add_child(this._sendBtn);
        page.add_child(inputRow);
        this._stack.add_child(page);
        this._renderChatEmpty();
    }

    // ---- abrir / fechar --------------------------------------------------

    // opts: {tab: 'search'|'chat', anchor: ator do botão, bar: barra da taskbar, text}
    open({tab = 'search', anchor = null, bar = null, text = null} = {}) {
        this._anchor = anchor;
        this._bar = bar;
        if (!this._isOpen) {
            this._isOpen = true;
            this.show();
            this.reactive = true;
            this.set_position(0, 0);
            this.set_size(global.stage.width, global.stage.height);
            Main.layoutManager.uiGroup.set_child_above_sibling(this, null);
            this._grab = Main.pushModal(this, {actionMode: Shell.ActionMode.POPUP});
            this._place();
            const d = {bottom: [0, 10], top: [0, -10], left: [-10, 0], right: [10, 0]}[this._side];
            this._box.opacity = 0;
            [this._box.translation_x, this._box.translation_y] = d;
            this._box.ease({opacity: 255, translation_x: 0, translation_y: 0, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            this.emit('open-changed', true);
        } else {
            this._place();
        }
        this._syncChatHeader();
        this._showTab(tab, true);
        if (text !== null && tab === 'search')
            this._entry.text = text;
    }

    close() {
        if (!this._isOpen)
            return;
        this._closeMenu();
        this._isOpen = false;
        this._cancelSearch();
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this.reactive = false;
        this.hide();
        this._entry.text = '';
        this.emit('open-changed', false);
    }

    toggle(opts) {
        if (this._isOpen && (!opts?.tab || opts.tab === this._tab))
            this.close();
        else
            this.open(opts);
    }

    _place() {
        const scale = scaleFactor();
        const W = this._settings.get_int('panel-width') * scale;
        const H = this._settings.get_int('panel-height') * scale;
        this._box.set_size(W, H);
        const gap = 8 * scale;
        const bar = this._bar;
        const anchor = this._anchor;
        const mon = Main.layoutManager.monitors[bar?.monitorIndex ?? Main.layoutManager.findIndexForActor(anchor ?? Main.panel)] ??
            Main.layoutManager.primaryMonitor;
        const side = bar?.tbSide ?? (anchor ? 'top' : 'bottom');
        this._side = side;
        // a barra pode estar deslizando (auto-ocultar): usa a posição sem translação
        const [bx, by] = bar ? bar.get_position() : anchor ? anchor.get_transformed_position() : [mon.x, mon.y + mon.height];
        const [bw, bh] = bar ? bar.get_size() : anchor ? anchor.get_transformed_size() : [mon.width, 0];
        const [ax, ay] = anchor?.get_stage() ? anchor.get_transformed_position() : [bx, by];
        const [aw, ah] = anchor?.get_stage() ? anchor.get_transformed_size() : [bw, bh];
        const clampX = x => Math.max(mon.x + gap, Math.min(x, mon.x + mon.width - W - gap));
        const clampY = y => Math.max(mon.y + gap, Math.min(y, mon.y + mon.height - H - gap));
        let x, y;
        if (!bar && !anchor) {
            x = mon.x + (mon.width - W) / 2;
            y = mon.y + (mon.height - H) / 2;
        } else if (side === 'left' || side === 'right') {
            // igual ao menu Iniciar: começa na altura dos ícones
            const ref = bar?.startSlot?.get_stage() ? bar.startSlot : anchor;
            const [, ry] = ref?.get_stage() ? ref.get_transformed_position() : [ax, ay];
            x = side === 'left' ? bx + bw + gap : bx - W - gap;
            y = clampY(ry - gap);
        } else {
            // igual ao menu Iniciar: centralizado no monitor; com os ícones à
            // esquerda (longe do centro), abre junto deles
            x = mon.x + (mon.width - W) / 2;
            const ref = bar?.startSlot?.get_stage() ? bar.startSlot : anchor;
            if (ref?.get_stage()) {
                const [rx] = ref.get_transformed_position();
                const [rw] = ref.get_transformed_size();
                if (Math.abs(rx + rw / 2 - (mon.x + mon.width / 2)) > W / 2)
                    x = clampX(rx);
            }
            y = side === 'top' ? by + bh + gap : by - H - gap;
        }
        this._box.set_position(Math.round(x), Math.round(clampY(y)));
    }

    setTheme(classes) {
        this.style_class = `sr-layer ${classes}`;
    }

    _showTab(tab, focus = false) {
        this._tab = tab;
        this._searchPage.visible = tab === 'search';
        this._chatPage.visible = tab === 'chat';
        const set = (b, on) => on ? b.add_style_class_name('sr-tab-active') : b.remove_style_class_name('sr-tab-active');
        set(this._tabSearch, tab === 'search');
        set(this._tabChat, tab === 'chat');
        this._tabChat.visible = this._settings.get_boolean('ai-enabled');
        if (tab === 'search' && !this._entry.text)
            this._renderSearchEmpty();
        if (tab === 'chat')
            this._syncChatHeader();
        if (focus && this._isOpen) {
            const e = tab === 'search' ? this._entry : this._chatEntry;
            global.stage.set_key_focus(e.clutter_text);
        }
    }

    _onKey(ev) {
        const sym = ev.get_key_symbol();
        if (sym === Clutter.KEY_Escape) {
            if (this._menu)
                this._closeMenu();
            else
                this.close();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // ---- provedores -----------------------------------------------------

    get providers() {
        return parseProviders(this._settings.get_string('providers'));
    }

    _defaultSel(key) {
        const list = this.providers;
        const p = list.find(x => x.id === this._settings.get_string(key)) ?? list[0];
        if (!p)
            return null;
        // modelo padrão escolhido nas configurações (ou pelo menu do chat)
        const want = this._settings.get_string(key === 'search-provider' ? 'search-model' : 'chat-model');
        const all = allModelsOf(p);
        const model = want && p.id === this._settings.get_string(key) && (all.includes(want) || !all.length)
            ? want : modelsOf(p)[0] ?? '';
        return {providerId: p.id, model};
    }

    // provedor e modelo atuais do chat (ou o padrão)
    _current(key = 'chat-provider') {
        let sel = this._sel;
        const list = this.providers;
        let p = sel && list.find(x => x.id === sel.providerId);
        if (!p) {
            sel = this._defaultSel(key);
            p = sel && list.find(x => x.id === sel.providerId);
        }
        if (!p)
            return null;
        const all = allModelsOf(p);
        const model = sel.model && (all.includes(sel.model) || !all.length) ? sel.model : modelsOf(p)[0] ?? '';
        return {provider: p, model};
    }

    _where(provider) {
        const url = baseUrlOf(provider);
        return isLocalUrl(url)
            ? `${provider.name} · neste computador (${hostOf(url)})`
            : `${provider.name} · pela internet (${hostOf(url)})`;
    }

    _syncChatHeader() {
        const cur = this._current(this.messages.length ? 'chat-provider' : 'chat-provider');
        if (!cur) {
            this._netLabel.text = 'Nenhum provedor de IA configurado';
            this._modelBtn.child.get_children()[0].text = 'Sem modelo';
            return;
        }
        const local = isLocalUrl(baseUrlOf(cur.provider));
        this._netIcon.icon_name = local ? 'computer-symbolic' : 'network-workgroup-symbolic';
        this._netLabel.text = `As mensagens deste chat vão para ${this._where(cur.provider)}`;
        this._modelBtn.child.get_children()[0].text = `${cur.provider.name} · ${cur.model || 'sem modelo'}`;
    }

    // Pergunta ao provedor quais modelos a chave oferece e guarda a lista
    async _fetchModels(p) {
        const key = await lookupKey(p.id);
        if (!key && kindOf(p).needsKey)
            return [];
        const ids = await this._ext.ai.listModels(p, key);
        (this._refreshed ??= new Set()).add(p.id);
        if (ids.length) {
            const list = this.providers;
            const cur = list.find(x => x.id === p.id);
            if (cur) {
                cur.fetched = ids;
                this._settings.set_string('providers', JSON.stringify(list));
            }
        }
        return ids;
    }

    _showModelMenu(filter = '') {
        this._closeMenu();
        // provedores sem modelos preferidos: atualiza a lista da chave uma vez
        // por sessão (ou quando está vazia) e reabre o menu
        this._refreshed ??= new Set();
        const missing = this.providers.filter(p => !this._refreshed.has(p.id));
        if (missing.length && !this._fetchingMenu) {
            this._fetchingMenu = true;
            // marca antes: se falhar, não fica tentando em laço ao reabrir o menu
            missing.forEach(p => this._refreshed.add(p.id));
            Promise.allSettled(missing.map(p => this._fetchModels(p))).then(() => {
                this._fetchingMenu = false;
                if (this._menu) {
                    this._showModelMenu(this._menuSearch?.text ?? '');
                    this._syncChatHeader();
                }
            });
        }
        const scale = scaleFactor();
        const menu = new St.BoxLayout({style_class: 'sr-menu', orientation: Clutter.Orientation.VERTICAL, reactive: true});

        // campo de busca + lista com rolagem
        const search = new St.Entry({
            style_class: 'sr-entry sr-menu-search',
            hint_text: 'Buscar modelo…',
            can_focus: true,
            x_expand: true,
            text: filter,
            primary_icon: new St.Icon({icon_name: 'system-search-symbolic', style_class: 'sr-entry-icon'}),
        });
        menu.add_child(search);
        const listBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const scroll = new St.ScrollView({
            style_class: 'sr-scroll sr-menu-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: true,
            child: listBox,
        });
        menu.add_child(scroll);

        const cur = this._current();
        const fill = () => {
            listBox.destroy_all_children();
            const q = search.text.trim().toLowerCase();
            let first = null;
            for (const p of this.providers) {
                // sem busca: só os preferidos (ou todos, se nenhum foi marcado);
                // com busca: todos os modelos da chave
                const models = q ? allModelsOf(p) : modelsOf(p);
                const pref = preferredOf(p);
                const match = q
                    ? models.filter(m => m.toLowerCase().includes(q) || p.name.toLowerCase().includes(q))
                    : models;
                if (q && !match.length)
                    continue;
                const count = pref.length ? `${pref.length} preferidos` : `${models.length} modelos`;
                listBox.add_child(label(`${p.name}${models.length ? ` · ${count}` : ''}`, 'sr-menu-title'));
                if (!models.length)
                    listBox.add_child(label(this._fetchingMenu ? 'Buscando modelos…' : '(sem modelos: confira a chave)', 'sr-menu-note'));
                for (const m of match) {
                    const on = cur?.provider.id === p.id && cur.model === m;
                    const icon = on ? 'object-select-symbolic' : pref.includes(m) && q ? 'starred-symbolic' : null;
                    const b = pill(m, icon, `sr-menu-item${on ? ' sr-menu-item-on' : ''}`);
                    b.x_expand = true;
                    b.child.x_expand = true;
                    b.child.x_align = Clutter.ActorAlign.START;
                    const pick = () => {
                        this._sel = {providerId: p.id, model: m};
                        this._closeMenu();
                        this._syncChatHeader();
                        global.stage.set_key_focus(this._chatEntry.clutter_text);
                    };
                    b.connect('clicked', pick);
                    first ??= pick;
                    listBox.add_child(b);
                }
            }
            if (q && !first)
                listBox.add_child(label(`Nenhum modelo com "${search.text.trim()}"`, 'sr-menu-note'));
            this._menuPickFirst = first;
            scroll.vadjustment.value = 0;
        };
        fill();
        search.clutter_text.connect('text-changed', fill);
        search.clutter_text.connect('activate', () => this._menuPickFirst?.());

        if (!filter && this.providers.some(p => !preferredOf(p).length && allModelsOf(p).length > 12))
            listBox.insert_child_at_index(label('Dica: marque os seus modelos preferidos nas configurações para a lista ficar curta. A busca acha todos.', 'sr-menu-note sr-menu-hint'), 0);

        const foot = new St.BoxLayout({style_class: 'sr-menu-foot', x_expand: true});
        const isDefault = cur && this._settings.get_string('chat-provider') === cur.provider.id &&
            this._settings.get_string('chat-model') === cur.model;
        const def = pill(isDefault ? 'Padrão dos novos chats' : 'Usar como padrão', isDefault ? 'starred-symbolic' : 'non-starred-symbolic', 'sr-menu-item');
        def.reactive = !isDefault && !!cur?.model;
        def.connect('clicked', () => {
            this._settings.set_string('chat-provider', cur.provider.id);
            this._settings.set_string('chat-model', cur.model);
            this._showModelMenu(this._menuSearch?.text ?? '');
        });
        foot.add_child(def);
        foot.add_child(new St.Widget({x_expand: true}));
        const cfg = pill('Configurações…', 'emblem-system-symbolic', 'sr-menu-item');
        cfg.connect('clicked', () => {
            this.close();
            this._ext.openPreferences();
        });
        foot.add_child(cfg);
        menu.add_child(foot);
        this._defaultBtn = def;
        this.add_child(menu);
        this._menu = menu;
        this._menuSearch = search;

        // tamanho fixo (não pula ao filtrar), acima do botão
        const [x, y] = this._modelBtn.get_transformed_position();
        const W = 380 * scale;
        const H = Math.max(200 * scale, Math.min(460 * scale, y - 16 * scale));
        menu.set_size(W, H);
        menu.set_position(Math.round(x), Math.round(Math.max(8, y - H - 4)));
        global.stage.set_key_focus(search.clutter_text);
    }

    _closeMenu() {
        this._menu?.destroy();
        this._menu = null;
        this._menuSearch = null;
        this._menuPickFirst = null;
    }

    // ---- pesquisa -------------------------------------------------------

    _cancelSearch() {
        this._searchCancel?.cancel();
        this._searchCancel = null;
        if (this._remoteId) {
            GLib.source_remove(this._remoteId);
            this._remoteId = 0;
        }
    }

    _renderSearchEmpty() {
        this._cancelSearch();
        this._results.destroy_all_children();
        this._rows = [];
        this._selected = -1;
        const favs = AppFavorites.getAppFavorites().getFavorites().slice(0, 8);
        if (favs.length) {
            this._results.add_child(label('Apps fixados', 'sr-group-title'));
            const grid = new St.BoxLayout({style_class: 'sr-fav-grid', x_expand: true});
            for (const app of favs) {
                const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sr-fav-box'});
                box.add_child(app.create_icon_texture(32));
                box.add_child(label(app.get_name(), 'sr-fav-label', {x_align: Clutter.ActorAlign.CENTER}));
                const b = new St.Button({style_class: 'sr-fav', child: box, can_focus: true, accessible_name: app.get_name()});
                b.connect('clicked', () => {
                    this.close();
                    app.activate();
                });
                grid.add_child(b);
            }
            this._results.add_child(grid);
        }
        const hint = new St.BoxLayout({style_class: 'sr-hint', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        hint.add_child(wrapLabel('Pesquise apps, configurações e arquivos, ou faça contas, sem sair do computador.', 'sr-hint-text'));
        if (this._settings.get_boolean('ai-enabled')) {
            hint.add_child(wrapLabel('Para perguntar à IA, digite e pressione Tab (ou Ctrl+Enter). Só então a pergunta é enviada ao provedor escolhido.',
                'sr-hint-text'));
        }
        this._results.add_child(hint);
    }

    _onSearchChanged() {
        const text = this._entry.get_text().trim();
        this._cancelSearch();
        if (!text) {
            this._renderSearchEmpty();
            return;
        }
        this._results.destroy_all_children();
        this._groupBoxes = [];
        this._remotePending = false;

        // "Perguntar à IA" (só envia se o usuário escolher esta linha)
        if (this._settings.get_boolean('ai-enabled'))
            this._results.add_child(this._aiRow(text));

        const max = this._settings.get_int('max-per-group');
        const apps = this._ext.localSearch.searchApps(text, max + 1);
        if (apps.length) {
            const best = this._group('Melhor correspondência', -2);
            best.add_child(this._row(apps[0], true));
            if (apps.length > 1) {
                const g = this._group('Aplicativos', -1);
                apps.slice(1).forEach(a => g.add_child(this._row(a)));
            }
        }

        if (this._settings.get_boolean('show-files')) {
            this._remotePending = true;
            const cancel = new Gio.Cancellable();
            this._searchCancel = cancel;
            this._remoteId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
                this._remoteId = 0;
                this._ext.localSearch.searchRemote(text, {
                    cancellable: cancel,
                    max,
                    exclude: ['secrets'],
                    onGroup: g => {
                        if (cancel.is_cancelled())
                            return;
                        const box = this._group(g.title, g.order);
                        g.items.forEach(i => box.add_child(this._row(i)));
                        this._collectRows(false);
                    },
                }).then(() => {
                    if (cancel.is_cancelled())
                        return;
                    this._remotePending = false;
                    this._collectRows(false);
                    if (!this._rows.some(r => !r._isAi))
                        this._results.add_child(label(`Nenhum resultado no computador para "${text}"`, 'sr-empty'));
                }).catch(e => logError(e));
                return GLib.SOURCE_REMOVE;
            });
        }
        this._collectRows(true);
    }

    // caixa de um grupo, inserida na ordem certa
    _group(title, order) {
        const box = new St.BoxLayout({style_class: 'sr-group', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        box._order = order;
        box.add_child(label(title, 'sr-group-title'));
        const after = this._groupBoxes.filter(b => b._order <= order).pop();
        const idx = after ? this._results.get_children().indexOf(after) + 1 : (this._results.get_children()[0]?._isAiRow ? 1 : 0);
        this._results.insert_child_at_index(box, idx);
        this._groupBoxes.push(box);
        this._groupBoxes.sort((a, b) => a._order - b._order);
        return box;
    }

    _aiRow(text) {
        const cur = this._current('search-provider');
        const sub = cur
            ? `Tab · envia a pergunta para ${this._where(cur.provider)}`
            : 'Nenhum provedor de IA configurado: clique para configurar';
        const row = this._rowWidget({
            gicon: this.aiIcon,
            name: `Perguntar à IA: “${text}”`,
            description: sub,
            activate: () => (cur ? this.askAi(text) : (this.close(), this._ext.openPreferences())),
        }, false, 'sr-ai-row');
        row._isAi = true;
        row._isAiRow = true;
        return row;
    }

    _row(item, big = false) {
        return this._rowWidget(item, big);
    }

    _rowWidget(item, big = false, extra = '') {
        const size = big ? 32 : 20;
        let icon = null;
        if (item.gicon)
            icon = new St.Icon({gicon: item.gicon, icon_size: size});
        else if (item.createIcon)
            icon = item.createIcon(size);
        icon ??= new St.Icon({icon_name: 'text-x-generic-symbolic', icon_size: size});
        icon.add_style_class_name?.('sr-row-icon');
        const texts = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        texts.add_child(label(item.name, big ? 'sr-row-name sr-row-name-big' : 'sr-row-name'));
        if (item.description)
            texts.add_child(label(item.description, 'sr-row-desc'));
        const box = new St.BoxLayout({style_class: 'sr-row-box', x_expand: true});
        box.add_child(icon);
        box.add_child(texts);
        const b = new St.Button({
            style_class: `sr-row${big ? ' sr-row-big' : ''} ${extra}`,
            child: box,
            can_focus: true,
            x_expand: true,
            accessible_name: item.name,
        });
        b._item = item;
        b.connect('clicked', () => this._activateRow(b));
        b.connect('notify::hover', () => {
            if (b.hover)
                this._select(this._rows.indexOf(b), false);
        });
        return b;
    }

    _collectRows(reset) {
        const rows = [];
        const walk = a => {
            if (a._item)
                rows.push(a);
            else
                a.get_children().forEach(walk);
        };
        walk(this._results);
        const prev = this._rows[this._selected];
        this._rows = rows;
        // seleção padrão: primeiro resultado local; a linha da IA só quando a
        // busca local terminou sem nada (Enter nunca manda para a IA por acaso)
        let idx = reset ? -1 : rows.indexOf(prev);
        if (idx < 0) {
            idx = rows.findIndex(r => !r._isAi);
            if (idx < 0 && !this._remotePending)
                idx = rows.findIndex(r => r._isAi);
        }
        this._select(idx, false);
    }

    _select(i, scroll = true) {
        this._rows.forEach(r => r.remove_style_class_name('sr-selected'));
        this._selected = i;
        const r = this._rows[i];
        if (!r)
            return;
        r.add_style_class_name('sr-selected');
        if (scroll) {
            const adj = this._resultsScroll.vadjustment;
            const [, y] = r.get_transformed_position();
            const [, sy] = this._resultsScroll.get_transformed_position();
            const top = y - sy + adj.value;
            if (top < adj.value)
                adj.value = top;
            else if (top + r.height > adj.value + adj.page_size)
                adj.value = top + r.height - adj.page_size;
        }
    }

    _activateRow(row) {
        const item = row._item;
        if (row._isAi) {
            item.activate();
            return;
        }
        this.close();
        try {
            item.activate();
        } catch (e) {
            logError(e, 'search@local: abrir resultado');
        }
    }

    _onSearchKey(ev) {
        const sym = ev.get_key_symbol();
        const ctrl = (ev.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const text = this._entry.get_text().trim();
        if (sym === Clutter.KEY_Down || sym === Clutter.KEY_Up) {
            if (this._rows.length) {
                const n = this._rows.length;
                this._select(((this._selected < 0 ? -1 : this._selected) + (sym === Clutter.KEY_Down ? 1 : n - 1)) % n);
            }
            return Clutter.EVENT_STOP;
        }
        if ((sym === Clutter.KEY_Tab || ((sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) && ctrl)) &&
            text && this._settings.get_boolean('ai-enabled')) {
            const ai = this._rows.find(r => r._isAi);
            ai?._item.activate();
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) {
            const r = this._rows[this._selected];
            if (r)
                this._activateRow(r);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // ---- chat -----------------------------------------------------------

    scrollToEnd() {
        const adj = this._chatScroll.vadjustment;
        this._stick = true;
        if (this._scrollId)
            return;
        this._scrollId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._scrollId = 0;
            adj.value = adj.upper - adj.page_size;
            return GLib.SOURCE_REMOVE;
        });
    }

    _renderChatEmpty() {
        this._chatList.destroy_all_children();
        const box = new St.BoxLayout({style_class: 'sr-chat-empty', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        box.add_child(new St.Icon({gicon: this.aiIcon, style_class: 'sr-chat-empty-icon', x_align: Clutter.ActorAlign.CENTER}));
        box.add_child(wrapLabel('Converse com a IA. Ela pode procurar apps, configurações e arquivos no computador e abrir o que você pedir, sempre com a sua confirmação.', 'sr-hint-text'));
        box.add_child(wrapLabel('Nada é enviado até você mandar uma mensagem.', 'sr-hint-text'));
        this._chatList.add_child(box);
        this._chatEmpty = box;
    }

    newChat() {
        this.stop();
        this._gen = (this._gen ?? 0) + 1;
        this.messages = [];
        this._sel = null;
        this._tools.reset();
        this._renderChatEmpty();
        this._syncChatHeader();
        if (this._isOpen)
            global.stage.set_key_focus(this._chatEntry.clutter_text);
    }

    stop() {
        this._running?.cancel();
        for (const resolve of [...this._pendingAsks])
            resolve(false);
        this._pendingAsks.clear();
    }

    // Pergunta vinda da aba Pesquisa
    askAi(text) {
        if (!this.messages.length)
            this._sel = this._defaultSel('search-provider');
        this._entry.text = '';
        this._showTab('chat', true);
        this._send(text);
    }

    _sendFromChat() {
        const text = this._chatEntry.get_text().trim();
        if (!text || this._running)
            return;
        this._chatEntry.text = '';
        this._send(text);
    }

    _send(text) {
        if (this._running)
            return;
        this._chatEmpty?.destroy();
        this._chatEmpty = null;
        const bubble = new St.BoxLayout({style_class: 'sr-msg-user-row', x_expand: true});
        bubble.add_child(new St.Widget({x_expand: true}));
        const msg = wrapLabel(text, 'sr-msg sr-msg-user');
        msg.x_expand = false;
        bubble.add_child(msg);
        this._chatList.add_child(bubble);
        this.messages.push({role: 'user', text});
        this.scrollToEnd();
        this._runTurn().catch(e => logError(e, 'search@local: chat'));
    }

    _note(text, style = 'sr-msg-note') {
        const l = wrapLabel(text, style);
        this._chatList.add_child(l);
        this.scrollToEnd();
        return l;
    }

    _errorCard(message, {retry = false, prefs = false} = {}) {
        const card = new St.BoxLayout({style_class: 'sr-card sr-error', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const head = new St.BoxLayout({style_class: 'sr-card-head'});
        head.add_child(new St.Icon({icon_name: 'dialog-warning-symbolic', style_class: 'sr-card-icon'}));
        head.add_child(wrapLabel(message, 'sr-card-title'));
        card.add_child(head);
        const row = new St.BoxLayout({style_class: 'sr-card-buttons'});
        if (retry) {
            const b = pill('Tentar de novo', 'view-refresh-symbolic');
            b.connect('clicked', () => {
                card.destroy();
                if (!this._running)
                    this._runTurn().catch(e => logError(e));
            });
            row.add_child(b);
        }
        if (prefs) {
            const b = pill('Abrir configurações', 'emblem-system-symbolic');
            b.connect('clicked', () => {
                this.close();
                this._ext.openPreferences();
            });
            row.add_child(b);
        }
        if (row.get_n_children())
            card.add_child(row);
        this._chatList.add_child(card);
        this.scrollToEnd();
        return card;
    }

    // Pedido de confirmação no painel; resolve true/false
    _ask(req) {
        return new Promise(resolve => {
            const card = new St.BoxLayout({style_class: `sr-card sr-confirm sr-confirm-${req.kind}`, orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            const head = new St.BoxLayout({style_class: 'sr-card-head'});
            head.add_child(new St.Icon({
                icon_name: {open: 'document-open-symbolic', install: 'system-software-install-symbolic'}[req.kind] ?? 'dialog-question-symbolic',
                style_class: 'sr-card-icon',
            }));
            head.add_child(wrapLabel(req.title, 'sr-card-title'));
            card.add_child(head);
            if (req.detail)
                card.add_child(wrapLabel(req.detail, 'sr-card-detail'));
            const row = new St.BoxLayout({style_class: 'sr-card-buttons'});
            const done = ok => {
                if (!this._pendingAsks.has(done))
                    return;
                this._pendingAsks.delete(done);
                row.destroy();
                card.add_child(label(ok ? '✓ Permitido' : '✗ Não permitido', 'sr-card-detail'));
                card.add_style_class_name(ok ? 'sr-confirm-yes' : 'sr-confirm-no');
                resolve(ok);
            };
            const ok = pill(req.ok, null, 'sr-pill sr-pill-accent');
            ok.connect('clicked', () => done(true));
            const no = pill(req.cancel, null);
            no.connect('clicked', () => done(false));
            row.add_child(ok);
            row.add_child(no);
            card.add_child(row);
            card._ok = ok;
            card._no = no;
            this._pendingAsks.add(done);
            // dentro do cartão da ferramenta que pediu, se houver
            (this._askHost?.get_stage() ? this._askHost : this._chatList).add_child(card);
            this.lastAsk = card;
            this.scrollToEnd();
        });
    }

    _toolCard(call) {
        const card = new St.BoxLayout({style_class: 'sr-card sr-tool', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const head = new St.BoxLayout({style_class: 'sr-card-head'});
        head.add_child(new St.Icon({icon_name: 'system-run-symbolic', style_class: 'sr-card-icon'}));
        const title = label(`Ferramenta ${call.name}…`, 'sr-card-title', {x_expand: true});
        head.add_child(title);
        card.add_child(head);
        const args = Object.entries(call.args ?? {}).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' · ');
        if (args)
            card.add_child(label(`Pedido da IA → ${args}`, 'sr-card-detail'));
        this._chatList.add_child(card);
        this.scrollToEnd();
        let prog = null;
        return {
            card,
            progress: text => {
                if (!card.get_stage())
                    return;
                if (!prog) {
                    prog = label('', 'sr-card-progress');
                    card.add_child(prog);
                }
                prog.text = text;
                this.scrollToEnd();
            },
            done: (summary, providerName, isError) => {
                if (!card.get_stage())
                    return;
                prog?.destroy();
                title.text = summary.title;
                const lines = summary.lines.slice(0, 7);
                if (summary.lines.length > 7)
                    lines.push(`… e mais ${summary.lines.length - 7}`);
                card.add_child(wrapLabel(lines.join('\n'), 'sr-card-lines'));
                card.add_child(label(isError ? `Aviso enviado para ${providerName}` : `Resultado enviado para ${providerName}`, 'sr-card-sent'));
                if (isError)
                    card.add_style_class_name('sr-tool-error');
            },
        };
    }

    _systemPrompt(toolsOn) {
        const today = GLib.DateTime.new_now_local().format('%d/%m/%Y');
        let s = 'Você é o assistente da caixa de pesquisa do GNOME, no computador do usuário (Ubuntu Linux, GNOME Shell). ' +
            'Responda em português do Brasil, de forma curta e direta, usando Markdown simples (listas, **negrito**, `código`, blocos ```). ' +
            `Hoje é ${today}.`;
        if (toolsOn) {
            s += `\nO sistema está em ${systemLanguage()}: os nomes de apps, configurações e muitas pastas estão nesse idioma. ` +
                'Ao usar search_computer, traduza o pedido para esse idioma (ex.: "editor de texto simples" → "text editor") e tente sinônimos se não achar. ' +
                'Responda ao usuário sempre em português.';
            s += '\nPara achar algo no computador (apps, configurações, arquivos), use as ferramentas; você só sabe o que elas devolvem. ' +
                'Você pode procurar, listar pastas da pasta pessoal, ler arquivos de texto (com permissão) e abrir itens (o usuário confirma cada abertura). ' +
                'Você não executa comandos livres, não altera e não apaga arquivos (instalar programas pelas ferramentas próprias é permitido). Se pedirem outra coisa assim, explique como o usuário pode fazer. ' +
                'Quando o usuário negar uma permissão, respeite e não peça de novo.' +
                (this._settings.get_boolean('ai-install')
                    ? '\nVocê pode ajudar a instalar programas: procure com search_software (Flathub, Snap Store e APT), ' +
                      'explique as opções em poucas palavras (prefira Flathub ou Snap para apps com janela) e instale com install_software; ' +
                      'o usuário confirma e o sistema pode pedir a senha. Espere o resultado e diga se deu certo.'
                    : '') +
                '\nTrabalhe como uma tarefa com começo, meio e fim: se for usar uma ferramenta, chame-a na mesma resposta ' +
                '(não anuncie "vou verificar" e pare). Depois dos resultados, continue sozinho até concluir e termine sempre ' +
                'com a resposta final: o que encontrou, o que fez ou que não encontrou.';
        }
        return s;
    }

    async _runTurn() {
        const cur = this._current();
        if (!cur) {
            this._errorCard('Nenhum provedor de IA cadastrado. Cadastre um (Anthropic, OpenAI, OpenRouter ou compatível) nas configurações da pesquisa.', {prefs: true});
            return;
        }
        const {provider} = cur;
        let {model} = cur;
        if (!model) {
            // sem lista ainda: pergunta ao provedor o que a chave oferece
            try {
                model = (await this._fetchModels(provider))[0] ?? '';
            } catch (e) {
                this._errorCard(e.message, {prefs: true, retry: true});
                return;
            }
        }
        if (!model) {
            this._errorCard(`${provider.name} não informou nenhum modelo para esta chave. Confira a chave nas configurações.`, {prefs: true, retry: true});
            return;
        }
        this._sel = {providerId: provider.id, model};
        this._syncChatHeader();
        const gen = this._gen ?? 0;
        const messages = this.messages;
        const alive = () => (this._gen ?? 0) === gen;
        const cancel = new Gio.Cancellable();
        this._running = cancel;
        this._setRunning(true);
        try {
            const key = await lookupKey(provider.id);
            if (!alive())
                return;
            if (!key && kindOf(provider).needsKey) {
                this._errorCard(`Não há chave de API salva para ${provider.name}. Cadastre a chave nas configurações (ela fica no chaveiro do GNOME).`, {prefs: true, retry: true});
                return;
            }
            const toolsOn = this._settings.get_boolean('ai-tools');
            const tools = toolsOn
                ? [...TOOL_DEFS, ...(this._settings.get_boolean('ai-install') ? SOFTWARE_TOOL_DEFS : [])]
                : [];
            this._ext.ai.timeout = this._settings.get_int('ai-timeout');

            let nudged = false;
            for (let step = 0; step < MAX_STEPS; step++) {
                const view = new AssistantView(this, provider.name, model);
                this._chatList.add_child(view.actor);
                this.scrollToEnd();
                let res;
                try {
                    // eslint-disable-next-line no-await-in-loop
                    res = await this._ext.ai.stream({
                        provider, key, model,
                        system: this._systemPrompt(toolsOn),
                        messages,
                        tools,
                        cancellable: cancel,
                        onText: d => view.append(d),
                        onThinking: d => view.thinking(d),
                    });
                } catch (e) {
                    view.fail();
                    if (!alive())
                        return;
                    const err = e instanceof AiError ? e : new AiError('bad', e.message);
                    if (err.kind === 'cancelled') {
                        this._note('Interrompido.');
                    } else {
                        this._errorCard(err.message, {
                            retry: !['auth', 'notfound'].includes(err.kind),
                            prefs: ['auth', 'notfound', 'bad', 'network'].includes(err.kind),
                        });
                    }
                    return;
                }
                if (!alive())
                    return;
                view.finish(res.stopReason);
                messages.push({role: 'assistant', text: res.text, toolCalls: res.toolCalls, raw: res.raw});
                if (res.stopReason === 'refusal') {
                    this._note('O modelo recusou responder a este pedido.');
                    return;
                }
                if (!res.toolCalls.length) {
                    // anunciou uma ação ("vou verificar...") e parou: pede para continuar (uma vez)
                    const announced = /\b(vou|irei|deixe-me|deixa eu|vamos|aguarde|um momento|let me|i'll|i will)\b[^.!?]{0,60}\b(verific|procur|busc|pesquis|abr|olh|list|ler|checar|check|search|look|find|open)/i
                        .test(res.text.slice(-240));
                    if (toolsOn && announced && !nudged) {
                        nudged = true;
                        messages.push({role: 'user', text: '(Continue: execute agora as ferramentas necessárias e conclua com a resposta final.)', hidden: true});
                        continue;
                    }
                    return;
                }

                const results = [];
                for (const call of res.toolCalls) {
                    if (cancel.is_cancelled()) {
                        results.push({id: call.id, name: call.name, content: JSON.stringify({error: 'Cancelado pelo usuário.'}), isError: true});
                        continue;
                    }
                    const card = this._toolCard(call);
                    this._askHost = card.card;
                    // eslint-disable-next-line no-await-in-loop
                    const r = await this._tools.run(call, provider.name, {
                        cancellable: cancel,
                        onProgress: t => card.progress(t),
                    });
                    this._askHost = null;
                    if (!alive())
                        return;
                    card.done(r.summary, provider.name, r.isError);
                    // instalação demorada terminou com o painel fechado: avisa
                    if (call.name === 'install_software' && !this._isOpen && r.summary.title)
                        Main.notify(r.isError ? 'Instalação não concluída' : 'Instalação concluída', r.summary.title);
                    results.push({id: call.id, name: call.name, content: r.content, isError: r.isError});
                }
                messages.push({role: 'tool', results});
                if (cancel.is_cancelled()) {
                    this._note('Interrompido.');
                    return;
                }
            }
            this._note('A IA usou muitas ferramentas seguidas; parei aqui. Pergunte de novo para continuar.');
        } finally {
            if (this._running === cancel) {
                this._running = null;
                this._setRunning(false);
            }
        }
    }

    _setRunning(on) {
        this._sendBtn.child.icon_name = on ? 'media-playback-stop-symbolic' : 'go-up-symbolic';
        this._sendBtn.accessible_name = on ? 'Parar' : 'Enviar';
        on ? this._sendBtn.add_style_class_name('sr-stop') : this._sendBtn.remove_style_class_name('sr-stop');
    }

    destroy() {
        this.stop();
        this.close();
        if (this._scrollId)
            GLib.source_remove(this._scrollId);
        this._cancelSearch();
        super.destroy();
    }
});
