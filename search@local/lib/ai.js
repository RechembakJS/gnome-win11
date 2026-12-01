// Cliente dos provedores de IA: Anthropic (Messages API) e o formato da
// OpenAI (Chat Completions), que também serve para OpenRouter, Ollama, LM
// Studio etc. Tudo assíncrono com Soup 3, com streaming, cancelamento e tempo
// limite: uma resposta lenta ou um erro de rede nunca trava o shell.
//
// Sem imports do shell: o mesmo módulo roda na janela de configurações.
//
// Conversa num formato neutro (troca de provedor no meio funciona):
//   {role: 'user', text}
//   {role: 'assistant', text, toolCalls: [{id, name, args}], raw: {format, providerId, model, content}}
//   {role: 'tool', results: [{id, name, content, isError}]}

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

Gio._promisify(Soup.Session.prototype, 'send_async');
Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async');

export const ANTHROPIC_VERSION = '2026-10-21';

export const KINDS = {
    anthropic: {
        label: 'Anthropic (Claude)',
        baseUrl: 'https://api.anthropic.com/v1',
        models: '',
        needsKey: true,
        format: 'anthropic',
    },
    openai: {
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        models: '',
        needsKey: true,
        format: 'openai',
    },
    openrouter: {
        label: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        models: '',
        needsKey: true,
        format: 'openai',
    },
    compat: {
        label: 'Compatível com OpenAI (Ollama, LM Studio…)',
        baseUrl: 'http://localhost:11434/v1',
        models: '',
        needsKey: false,
        format: 'openai',
    },
};

export function kindOf(provider) {
    return KINDS[provider?.kind] ?? KINDS.compat;
}

export function parseProviders(json) {
    try {
        const list = JSON.parse(json);
        return Array.isArray(list) ? list.filter(p => p && typeof p.id === 'string') : [];
    } catch {
        return [];
    }
}

// Modelos do provedor: os preferidos (se o usuário escreveu algum) ou os que
// a chave oferece (lista guardada em `fetched` ao testar a conexão)
export function modelsOf(provider) {
    const own = (provider?.models ?? '').split(',').map(m => m.trim()).filter(Boolean);
    return own.length ? own : (Array.isArray(provider?.fetched) ? provider.fetched : []);
}

// Todos os modelos conhecidos (preferidos primeiro, depois os da chave)
export function allModelsOf(provider) {
    const own = (provider?.models ?? '').split(',').map(m => m.trim()).filter(Boolean);
    const fetched = Array.isArray(provider?.fetched) ? provider.fetched : [];
    return [...new Set([...own, ...fetched])];
}

export function preferredOf(provider) {
    return (provider?.models ?? '').split(',').map(m => m.trim()).filter(Boolean);
}

// Só modelos de conversa (a OpenAI lista também embeddings, áudio, imagem...)
const NOT_CHAT = /embed|tts|whisper|dall-e|davinci|babbage|moderation|image|audio|realtime|transcribe|search|rerank/i;

export function baseUrlOf(provider) {
    return (provider?.baseUrl || kindOf(provider).baseUrl).replace(/\/+$/, '');
}

export function hostOf(url) {
    try {
        return GLib.Uri.parse(url, GLib.UriFlags.NONE).get_host() ?? url;
    } catch {
        return url;
    }
}

// Endereço no próprio computador (Ollama/LM Studio, servidor de teste)
export function isLocalUrl(url) {
    const h = hostOf(url);
    return h === 'localhost' || h === '::1' || h === '[::1]' || /^127\./.test(h) || h.endsWith('.localhost');
}

export class AiError extends Error {
    constructor(kind, message) {
        super(message);
        this.kind = kind;   // auth notfound ratelimit server network timeout refusal bad cancelled
    }
}

// Nunca deixa a chave (nem algo parecido com uma) chegar à tela ou ao log
function redact(text, key) {
    let s = String(text ?? '');
    if (key && key.length >= 4)
        s = s.split(key).join('••••');
    return s.replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{6,}/g, '$1-••••')
        .replace(/[A-Za-z0-9_-]{32,}/g, '••••');
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function toolIdSafe(id, i) {
    const s = String(id ?? '').replace(/[^a-zA-Z0-9_-]/g, '_');
    return s || `call_${i}`;
}

export class AiClient {
    constructor({timeout = 120} = {}) {
        this._session = new Soup.Session({
            timeout,                // sem bytes por este tempo → erro "demorou demais"
            idle_timeout: 60,
            user_agent: 'gnome-search-extension/1',
        });
        this.requestCount = 0;     // usado pelos testes (pesquisa local não vai à rede)
    }

    set timeout(s) {
        this._session.timeout = s;
    }

    destroy() {
        this._session.abort();
    }

    _message(method, url, provider, key, body = null) {
        let msg;
        try {
            msg = Soup.Message.new(method, url);
        } catch {
            msg = null;
        }
        if (!msg)
            throw new AiError('bad', `Endereço inválido: ${url}`);
        const h = msg.request_headers;
        if (kindOf(provider).format === 'anthropic') {
            if (key)
                h.append('x-api-key', key);
            h.append('anthropic-version', ANTHROPIC_VERSION);
        } else if (key) {
            h.append('Authorization', `Bearer ${key}`);
        }
        if (provider.kind === 'openrouter')
            h.append('X-Title', 'GNOME Search');
        if (body) {
            msg.set_request_body_from_bytes('application/json',
                new GLib.Bytes(enc.encode(JSON.stringify(body))));
        }
        this.requestCount++;
        return msg;
    }

    _netError(e, provider, key) {
        if (e instanceof AiError)
            return e;
        if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            return new AiError('cancelled', 'Cancelado');
        const host = hostOf(baseUrlOf(provider));
        if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT))
            return new AiError('timeout', `${provider.name} demorou demais para responder.`);
        return new AiError('network', `Sem conexão com ${host}. Verifique a internet ou o endereço do provedor.` +
            (e?.message ? `\n(${redact(e.message, key)})` : ''));
    }

    _httpError(status, bodyText, provider, key, model) {
        let detail = '';
        try {
            const j = JSON.parse(bodyText);
            detail = j?.error?.message ?? j?.message ?? '';
        } catch {
            detail = bodyText?.slice(0, 200) ?? '';
        }
        detail = redact(detail, key);
        const name = provider.name;
        if (status === 401 || status === 403)
            return new AiError('auth', `Chave inválida ou sem permissão em ${name}. Confira a chave nas configurações da pesquisa.`);
        if ((status === 404 || status === 400) && /tool|function/i.test(detail))
            return new AiError('notfound', `O modelo "${model ?? ''}" não aceita ferramentas em ${name}. Escolha outro modelo no chat ou desligue "Deixar a IA procurar no computador" nas configurações.`);
        if (status === 404)
            return new AiError('notfound', `${name} não encontrou o modelo "${model ?? ''}" (ou o endereço está errado).`);
        if (status === 429)
            return new AiError('ratelimit', `Limite de uso de ${name} atingido. Tente de novo em instantes.`);
        if (status === 402)
            return new AiError('auth', `${name} recusou por falta de créditos.`);
        if (status >= 500)
            return new AiError('server', `${name} está indisponível agora (erro ${status}). Tente de novo em instantes.`);
        return new AiError('bad', `${name} recusou o pedido (erro ${status})${detail ? `: ${detail}` : '.'}`);
    }

    // Lista os modelos (também serve para "Testar conexão": não gasta tokens)
    async listModels(provider, key, cancellable = null) {
        const anth = kindOf(provider).format === 'anthropic';
        const url = `${baseUrlOf(provider)}/models${anth ? '?limit=100' : ''}`;
        const msg = this._message('GET', url, provider, key);
        let bytes;
        try {
            bytes = await this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable);
        } catch (e) {
            throw this._netError(e, provider, key);
        }
        const text = dec.decode(bytes.get_data() ?? new Uint8Array());
        const status = msg.get_status();
        if (status !== 200)
            throw this._httpError(status, text, provider, key, '');
        try {
            const j = JSON.parse(text);
            let list = (j.data ?? j.models ?? []).filter(m => m && (m.id ?? m.name));
            // mais novos primeiro (a Anthropic já devolve nessa ordem)
            if (!anth && list.some(m => m.created))
                list = [...list].sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
            return list.map(m => m.id ?? m.name).filter(id => !NOT_CHAT.test(id));
        } catch {
            throw new AiError('bad', `Resposta inesperada de ${provider.name}.`);
        }
    }

    // Uma ida ao modelo, com streaming. Chama onText(delta) a cada pedaço de
    // texto e onThinking() enquanto o modelo pensa.
    async stream({provider, key, model, system, messages, tools = [], cancellable = null,
        onText = () => {}, onThinking = () => {}}) {
        const anth = kindOf(provider).format === 'anthropic';
        const url = `${baseUrlOf(provider)}${anth ? '/messages' : '/chat/completions'}`;
        const body = anth
            ? this._anthropicBody(provider, model, system, messages, tools)
            : this._openaiBody(model, system, messages, tools, provider);
        const msg = this._message('POST', url, provider, key, body);
        if (anth && body.fallbacks)
            msg.request_headers.append('anthropic-beta', 'server-side-fallback-2026-07-01');

        let input;
        try {
            input = await this._session.send_async(msg, GLib.PRIORITY_DEFAULT, cancellable);
        } catch (e) {
            throw this._netError(e, provider, key);
        }
        const lines = new Gio.DataInputStream({base_stream: input, close_base_stream: true});
        const status = msg.get_status();
        try {
            if (status !== 200) {
                let text = '';
                for (;;) {
                    // eslint-disable-next-line no-await-in-loop
                    const [line] = await lines.read_line_async(GLib.PRIORITY_DEFAULT, cancellable);
                    if (line === null || text.length > 8000)
                        break;
                    text += `${dec.decode(line)}\n`;
                }
                throw this._httpError(status, text, provider, key, model);
            }
            const parser = anth
                ? new AnthropicParser(onText, onThinking)
                : new OpenAIParser(onText, onThinking);
            for (;;) {
                // eslint-disable-next-line no-await-in-loop
                const [line] = await lines.read_line_async(GLib.PRIORITY_DEFAULT, cancellable);
                if (line === null)
                    break;
                const s = dec.decode(line).replace(/\r$/, '');
                if (!s.startsWith('data:'))
                    continue;
                const data = s.slice(5).trim();
                if (data === '[DONE]')
                    break;
                let obj;
                try {
                    obj = JSON.parse(data);
                } catch {
                    continue;
                }
                parser.feed(obj, provider);
                if (parser.done)
                    break;
            }
            const out = parser.finish();
            out.raw = {format: anth ? 'anthropic' : 'openai', providerId: provider.id, model, content: out.rawContent};
            delete out.rawContent;
            return out;
        } catch (e) {
            throw this._netError(e, provider, key);
        } finally {
            lines.close_async(GLib.PRIORITY_DEFAULT, null, null);
        }
    }

    // ---- formato Anthropic ----------------------------------------------

    _anthropicBody(provider, model, system, messages, tools) {
        const out = [];
        const push = (role, content) => {
            const last = out[out.length - 1];
            if (last && last.role === role && role === 'user') {
                const a = typeof last.content === 'string' ? [{type: 'text', text: last.content}] : last.content;
                const b = typeof content === 'string' ? [{type: 'text', text: content}] : content;
                last.content = [...a, ...b];
            } else {
                out.push({role, content});
            }
        };
        messages.forEach((m, i) => {
            if (m.role === 'user') {
                push('user', m.text);
            } else if (m.role === 'assistant') {
                // blocos originais (com o raciocínio) voltam sem alteração
                if (m.raw?.format === 'anthropic' && m.raw.providerId === provider.id && m.raw.content?.length) {
                    push('assistant', m.raw.content);
                } else {
                    const content = [];
                    if (m.text)
                        content.push({type: 'text', text: m.text});
                    (m.toolCalls ?? []).forEach((c, j) =>
                        content.push({type: 'tool_use', id: toolIdSafe(c.id, `${i}_${j}`), name: c.name, input: c.args ?? {}}));
                    push('assistant', content.length ? content : [{type: 'text', text: '(sem resposta)'}]);
                }
            } else if (m.role === 'tool') {
                push('user', m.results.map((r, j) => ({
                    type: 'tool_result',
                    tool_use_id: toolIdSafe(r.id, `${i - 1}_${j}`),
                    content: r.content,
                    is_error: !!r.isError,
                })));
            }
        });
        const body = {
            model,
            max_tokens: 16000,
            stream: true,
            system,
            messages: out,
        };
        if (/^claude-(opus-(4-[6-9]|5)|sonnet-(4-6|5)|haiku-5|fable|mythos)/.test(model ?? ''))
            body.thinking = {type: 'adaptive', display: 'summarized'};
        if (tools.length) {
            body.tools = tools.map(t => ({
                name: t.name,
                description: t.description,
                input_schema: t.parameters,
                eager_input_streaming: true,
            }));
        }
        // Recusa do classificador de segurança: o próprio servidor tenta de
        // novo num modelo alternativo (só nos modelos que aceitam)
        if (provider.kind === 'anthropic' && /^claude-(opus-5|fable-5|sonnet-5-5)/.test(model ?? ''))
            body.fallbacks = 'default';
        return body;
    }

    // ---- formato OpenAI (Chat Completions) ------------------------------

    _openaiBody(model, system, messages, tools, provider = null) {
        const out = [{role: 'system', content: system}];
        messages.forEach((m, i) => {
            if (m.role === 'user') {
                out.push({role: 'user', content: m.text});
            } else if (m.role === 'assistant') {
                const msg = {role: 'assistant', content: m.text || null};
                if (m.toolCalls?.length) {
                    msg.tool_calls = m.toolCalls.map((c, j) => ({
                        id: toolIdSafe(c.id, `${i}_${j}`),
                        type: 'function',
                        function: {name: c.name, arguments: JSON.stringify(c.args ?? {})},
                    }));
                }
                if (msg.content === null && !msg.tool_calls)
                    msg.content = '(sem resposta)';
                out.push(msg);
            } else if (m.role === 'tool') {
                m.results.forEach((r, j) => out.push({
                    role: 'tool',
                    tool_call_id: toolIdSafe(r.id, `${i - 1}_${j}`),
                    content: r.content,
                }));
            }
        });
        const body = {model, stream: true, messages: out};
        if (tools.length) {
            body.tools = tools.map(t => ({
                type: 'function',
                function: {name: t.name, description: t.description, parameters: t.parameters},
            }));
            body.tool_choice = 'auto';
            // OpenRouter: só encaminha a quem suporta ferramentas (senão o modelo
            // diz "vou verificar" e não consegue chamar nada)
            if (provider?.kind === 'openrouter')
                body.provider = {require_parameters: true};
        }
        return body;
    }
}

// ---------------------------------------------------------------------------
// Leitores dos eventos de streaming (SSE)

class AnthropicParser {
    constructor(onText, onThinking) {
        this._onText = onText;
        this._onThinking = onThinking;
        this._blocks = [];
        this.stopReason = null;
        this.done = false;
    }

    feed(d) {
        switch (d.type) {
        case 'content_block_start': {
            const b = {...d.content_block};
            if (b.type === 'tool_use') {
                b._json = '';
                b.input = {};
            }
            this._blocks[d.index] = b;
            if (b.type === 'text' && b.text)
                this._onText(b.text);
            if (b.type === 'thinking' || b.type === 'redacted_thinking')
                this._onThinking(b.thinking ?? '');
            break;
        }
        case 'content_block_delta': {
            const b = this._blocks[d.index];
            const dl = d.delta ?? {};
            if (!b)
                break;
            if (dl.type === 'text_delta') {
                b.text = (b.text ?? '') + dl.text;
                this._onText(dl.text);
            } else if (dl.type === 'input_json_delta') {
                b._json += dl.partial_json ?? '';
            } else if (dl.type === 'thinking_delta') {
                b.thinking = (b.thinking ?? '') + (dl.thinking ?? '');
                this._onThinking(dl.thinking ?? '');
            } else if (dl.type === 'signature_delta') {
                b.signature = (b.signature ?? '') + (dl.signature ?? '');
            } else if (dl.type === 'citations_delta') {
                (b.citations ??= []).push(dl.citation);
            }
            break;
        }
        case 'content_block_stop': {
            const b = this._blocks[d.index];
            if (b?.type === 'tool_use') {
                // com eager_input_streaming o JSON chega sem validação: valida aqui
                try {
                    const v = b._json ? JSON.parse(b._json) : {};
                    if (v === null || typeof v !== 'object' || Array.isArray(v))
                        throw new Error('não é objeto');
                    b.input = v;
                } catch {
                    b._invalid = true;
                }
                delete b._json;
            }
            break;
        }
        case 'message_delta':
            if (d.delta?.stop_reason)
                this.stopReason = d.delta.stop_reason;
            break;
        case 'message_stop':
            this.done = true;
            break;
        case 'error': {
            const t = d.error?.type ?? '';
            if (t === 'overloaded_error' || t === 'api_error')
                throw new AiError('server', 'O provedor está sobrecarregado agora. Tente de novo em instantes.');
            if (t === 'rate_limit_error')
                throw new AiError('ratelimit', 'Limite de uso atingido. Tente de novo em instantes.');
            throw new AiError('bad', `Erro do provedor: ${t || 'desconhecido'}`);
        }
        }
    }

    finish() {
        const blocks = this._blocks.filter(Boolean);
        const toolCalls = blocks.filter(b => b.type === 'tool_use')
            .map(b => ({id: b.id, name: b.name, args: b.input, invalid: !!b._invalid}));
        const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
        const rawContent = blocks.map(b => {
            const c = {...b};
            delete c._invalid;
            return c;
        });
        return {text, toolCalls, stopReason: this.stopReason, rawContent};
    }
}

class OpenAIParser {
    constructor(onText, onThinking) {
        this._onText = onText;
        this._onThinking = onThinking;
        this._text = '';
        this._calls = [];
        this.stopReason = null;
        this.done = false;
    }

    feed(d) {
        if (d.error)
            throw new AiError('bad', `Erro do provedor: ${d.error.message ?? d.error.code ?? 'desconhecido'}`);
        const ch = d.choices?.[0];
        if (!ch)
            return;
        const dl = ch.delta ?? {};
        if (dl.reasoning || dl.reasoning_content)
            this._onThinking(dl.reasoning ?? dl.reasoning_content ?? '');
        if (dl.content) {
            this._text += dl.content;
            this._onText(dl.content);
        }
        for (const tc of dl.tool_calls ?? []) {
            // alguns provedores não mandam "index": id novo = chamada nova,
            // sem id = continuação da última
            let i = tc.index;
            if (i === undefined || i === null) {
                const last = this._calls.length - 1;
                i = last >= 0 && (!tc.id || tc.id === this._calls[last].id) ? last : this._calls.length;
            }
            const c = this._calls[i] ??= {id: '', name: '', json: ''};
            if (tc.id)
                c.id = tc.id;
            const name = tc.function?.name;
            // uns mandam o nome em pedaços, outros repetem o nome inteiro
            if (name)
                c.name = c.name && name.startsWith(c.name) ? name : c.name + name;
            if (tc.function?.arguments)
                c.json += tc.function.arguments;
        }
        if (ch.finish_reason)
            this.stopReason = ch.finish_reason;
    }

    finish() {
        const toolCalls = this._calls.filter(Boolean).map((c, i) => {
            let args = {}, invalid = false;
            try {
                args = c.json ? JSON.parse(c.json) : {};
                if (args === null || typeof args !== 'object' || Array.isArray(args))
                    throw new Error();
            } catch {
                args = {};
                invalid = true;
            }
            return {id: c.id || `call_${i}`, name: c.name, args, invalid};
        });
        const stop = {stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', content_filter: 'refusal'}[this.stopReason] ?? this.stopReason;
        return {text: this._text, toolCalls, stopReason: stop, rawContent: null};
    }
}
