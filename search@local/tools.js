// Ferramentas locais que a IA pode pedir. A extensão executa e devolve só o
// necessário. Nada de comandos de shell, nada de apagar ou alterar arquivos:
// as ferramentas só procuram, listam, leem (com permissão) e abrem (sempre
// com confirmação do usuário no painel).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {KIND_LABEL} from './localSearch.js';
import {searchSoftware, validItem, installCommand, installNote, run as runCommand, SOURCE_LABEL} from './software.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.File.prototype, 'query_info_async');

const MAX_READ = 20000;          // caracteres enviados no máximo
const MAX_FILE = 2 * 1024 * 1024;
const MAX_LIST = 200;

// Pastas que nunca são listadas nem lidas, mesmo dentro de ~
const BLOCKED = ['.ssh', '.gnupg', '.password-store', '.local/share/keyrings', '.pki',
    '.mozilla', '.config/google-chrome', '.config/chromium', '.aws', '.kube', '.docker',
    '.netrc', '.git-credentials', '.config/gh'];

export const TOOL_DEFS = [
    {
        name: 'search_computer',
        description: 'Procura no computador do usuário (Linux, GNOME). Os nomes de apps e configurações estão no idioma do sistema (informado nas instruções): busque nesse idioma, com termos curtos, e tente sinônimos se não achar. Encontra aplicativos instalados, painéis de configurações do GNOME, arquivos e pastas pelo nome (índice de arquivos do GNOME) e a calculadora. Devolve itens com "ref", que servem para open_item e read_text_file. Use termos curtos, como o usuário digitaria numa busca.',
        parameters: {
            type: 'object',
            properties: {
                query: {type: 'string', description: 'Termos de busca, ex.: "relatório 2024", "bluetooth", "editor de texto"'},
                kinds: {
                    type: 'array',
                    items: {type: 'string', enum: ['apps', 'settings', 'files', 'calculator']},
                    description: 'Opcional: restringe a estes tipos',
                },
            },
            required: ['query'],
            additionalProperties: false,
        },
    },
    {
        name: 'list_folder',
        description: 'Lista o conteúdo de uma pasta dentro da pasta pessoal do usuário. Use "~" para a pasta pessoal ou caminhos como "~/Documentos". Devolve nome, tipo, tamanho e "ref" de cada item.',
        parameters: {
            type: 'object',
            properties: {
                path: {type: 'string', description: 'Pasta, ex.: "~", "~/Downloads"'},
            },
            required: ['path'],
            additionalProperties: false,
        },
    },
    {
        name: 'read_text_file',
        description: 'Lê o conteúdo de um arquivo de texto da pasta pessoal (até 20 mil caracteres). O usuário precisa permitir; se negar, não insista. Passe o "ref" de um resultado ou um caminho começando com "~/".',
        parameters: {
            type: 'object',
            properties: {
                ref: {type: 'string', description: 'O "ref" de search_computer ou list_folder'},
                path: {type: 'string', description: 'Ou um caminho, ex.: "~/Documentos/notas.txt"'},
                max_chars: {type: 'integer', description: 'Máximo de caracteres (padrão e limite: 20000)'},
            },
            additionalProperties: false,
        },
    },
    {
        name: 'open_item',
        description: 'Abre para o usuário um app, configuração, arquivo ou pasta, pelo "ref" devolvido por search_computer ou list_folder. O usuário confirma antes de abrir; se ele negar, apenas informe.',
        parameters: {
            type: 'object',
            properties: {
                ref: {type: 'string', description: 'O "ref" do item'},
            },
            required: ['ref'],
            additionalProperties: false,
        },
    },
];

// Só entram quando a opção "Ajudar a instalar programas" está ligada
export const SOFTWARE_TOOL_DEFS = [
    {
        name: 'search_software',
        description: 'Procura programas para instalar nas fontes do sistema: Flatpak (Flathub), Snap (Snap Store) e APT (repositórios do Ubuntu). Use termos em inglês e curtos (ex.: "gimp", "video editor"). Devolve itens com "ref", fonte, versão e se já estão instalados. Para instalar use install_software com o "ref".',
        parameters: {
            type: 'object',
            properties: {
                query: {type: 'string', description: 'Nome ou tipo do programa, ex.: "vlc", "photo editor"'},
            },
            required: ['query'],
            additionalProperties: false,
        },
    },
    {
        name: 'install_software',
        description: 'Instala um programa encontrado por search_software, pelo "ref". O usuário confirma no painel e o sistema pode pedir a senha dele. Prefira Flatpak (Flathub) ou Snap para apps com interface; APT para ferramentas do sistema. Pode demorar alguns minutos; espere o resultado e informe se deu certo.',
        parameters: {
            type: 'object',
            properties: {
                ref: {type: 'string', description: 'O "ref" do programa (de search_software)'},
            },
            required: ['ref'],
            additionalProperties: false,
        },
    },
];

// Idioma da interface (os nomes dos apps vêm nele), ex.: "inglês (en_US)"
export function systemLanguage() {
    const lang = GLib.get_language_names()[0] ?? 'C';
    const names = {en: 'inglês', pt: 'português', es: 'espanhol', fr: 'francês', de: 'alemão', it: 'italiano'};
    const code = lang.split(/[_.@]/)[0];
    return `${names[code] ?? code} (${lang})`;
}

function homeDir() {
    return GLib.get_home_dir();
}

function prettyPath(path) {
    const home = homeDir();
    return path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

// Caminho dentro de ~ (sem "..", sem pastas sensíveis); null se não for permitido
function resolvePath(p) {
    if (typeof p !== 'string' || !p.trim())
        return null;
    let s = p.trim();
    const home = homeDir();
    if (s === '~')
        s = home;
    else if (s.startsWith('~/'))
        s = `${home}/${s.slice(2)}`;
    else if (!s.startsWith('/'))
        s = `${home}/${s}`;
    const file = Gio.File.new_for_path(s);
    const path = file.get_path();     // normaliza ".."
    if (!path || (path !== home && !path.startsWith(`${home}/`)))
        return null;
    const rel = path.slice(home.length + 1);
    if (BLOCKED.some(b => rel === b || rel.startsWith(`${b}/`)))
        return null;
    return path;
}

function launchUri(uri) {
    const ctx = global.create_app_launch_context(0, -1);
    Gio.AppInfo.launch_default_for_uri_async(uri, ctx, null, (_o, res) => {
        try {
            Gio.AppInfo.launch_default_for_uri_finish(res);
        } catch (e) {
            console.warn(`search@local: não abriu ${uri}: ${e.message}`);
        }
    });
}

export class ToolRunner {
    // ask({kind: 'open'|'content'|'names', title, detail, ok, cancel}) → Promise<bool>
    constructor({localSearch, settings, ask}) {
        this._search = localSearch;
        this._settings = settings;
        this._ask = ask;
        this.reset();
    }

    reset() {
        this._refs = new Map();
        this._next = 1;
        this._namesAllowed = false;    // "ask": vale para a conversa toda depois do sim
    }

    _ref(item) {
        const ref = `r${this._next++}`;
        this._refs.set(ref, item);
        return ref;
    }

    // Executa uma chamada. Devolve {content, isError, summary: {title, lines}}.
    async run(call, providerName, {onProgress = () => {}, cancellable = null} = {}) {
        const fail = (msg, title = call.name) => ({content: JSON.stringify({error: msg}), isError: true, summary: {title, lines: [msg]}});
        if (call.invalid)
            return fail('INVALID_JSON: argumentos inválidos; tente de novo.');
        const args = call.args ?? {};
        try {
            switch (call.name) {
            case 'search_computer':
                return await this._searchComputer(args, providerName, fail);
            case 'list_folder':
                return await this._listFolder(args, providerName, fail);
            case 'read_text_file':
                return await this._readFile(args, providerName, fail);
            case 'open_item':
                return await this._open(args, fail);
            case 'search_software':
                return await this._searchSoftware(args, fail);
            case 'install_software':
                return await this._install(args, fail, onProgress, cancellable);
            default:
                return fail(`Ferramenta desconhecida: ${call.name}`);
            }
        } catch (e) {
            return fail(`Falhou: ${e.message}`);
        }
    }

    async _namesOk(count, providerName) {
        const policy = this._settings.get_string('ai-file-names');
        if (policy === 'never')
            return false;
        if (policy === 'allow' || this._namesAllowed)
            return true;
        const ok = await this._ask({
            kind: 'names',
            title: `Enviar ${count} ${count === 1 ? 'nome de arquivo' : 'nomes de arquivos'} para ${providerName}?`,
            detail: 'A IA pediu para procurar arquivos. Só os nomes e as pastas são enviados, não o conteúdo.',
            ok: 'Enviar nomes',
            cancel: 'Não enviar',
        });
        if (ok)
            this._namesAllowed = true;
        return ok;
    }

    async _searchComputer(args, providerName, fail) {
        const query = String(args.query ?? '').trim();
        if (!query)
            return fail('Informe "query".');
        const kinds = Array.isArray(args.kinds) && args.kinds.length ? args.kinds : ['apps', 'settings', 'files', 'calculator'];
        let items = [];
        if (kinds.includes('apps') || kinds.includes('settings')) {
            let apps = this._search.searchApps(query, 6).filter(i => kinds.includes(i.kind));
            // "editor de texto" exige todas as palavras: tenta cada uma
            if (!apps.length) {
                const seen = new Set();
                for (const w of query.split(/\s+/).filter(w => w.length >= 3)) {
                    for (const a of this._search.searchApps(w, 4)) {
                        if (kinds.includes(a.kind) && !seen.has(a.id)) {
                            seen.add(a.id);
                            apps.push(a);
                        }
                    }
                }
                apps = apps.slice(0, 8);
            }
            items.push(...apps);
        }
        const remoteKinds = kinds.filter(k => ['settings', 'files', 'calculator'].includes(k));
        if (remoteKinds.length) {
            const groups = await this._search.searchRemote(query, {kinds: remoteKinds, max: 8});
            groups.forEach(g => items.push(...g.items));
        }
        let note = '';
        const files = items.filter(i => i.kind === 'files');
        if (files.length && !(await this._namesOk(files.length, providerName))) {
            items = items.filter(i => i.kind !== 'files');
            note = 'Arquivos encontrados foram omitidos: o usuário não permite enviar nomes de arquivos.';
        }
        if (!items.length && !note) {
            note = `Nada encontrado. O sistema está em ${systemLanguage()}: os nomes de apps e configurações estão nesse idioma. ` +
                'Tente de novo com termos curtos nesse idioma (ex.: "text editor", "terminal", "bluetooth").';
        }
        const results = items.map(i => ({
            ref: this._ref(i),
            type: KIND_LABEL[i.kind] ?? i.kind,
            name: i.name,
            ...(i.description && i.kind !== 'apps' ? {detail: i.kind === 'files' ? prettyPath(i.description) : i.description} : {}),
        }));
        const lines = results.map(r => `${r.name} (${r.type})`);
        if (note)
            lines.push(note);
        return {
            content: JSON.stringify({query, results, ...(note ? {note} : {})}),
            isError: false,
            summary: {title: `Procurou “${query}” no computador`, lines: lines.length ? lines : ['Nada encontrado']},
        };
    }

    async _listFolder(args, providerName, fail) {
        const path = resolvePath(args.path ?? '~');
        if (!path)
            return fail('Só é possível listar pastas dentro da pasta pessoal (e não as pastas protegidas).');
        if (this._settings.get_string('ai-file-names') === 'never')
            return fail('O usuário não permite enviar nomes de arquivos para a IA.');
        const dir = Gio.File.new_for_path(path);
        const en = await dir.enumerate_children_async('standard::name,standard::type,standard::size,standard::is-hidden',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
        const infos = [];
        for (;;) {
            // eslint-disable-next-line no-await-in-loop
            const batch = await en.next_files_async(100, GLib.PRIORITY_DEFAULT, null);
            if (!batch.length || infos.length >= 1000)
                break;
            infos.push(...batch);
        }
        en.close(null);
        const visible = infos.filter(i => !i.get_is_hidden())
            .sort((a, b) => a.get_name().localeCompare(b.get_name()));
        if (visible.length && !(await this._namesOk(visible.length, providerName)))
            return fail('O usuário não permitiu enviar os nomes desta pasta.', `Listar ${prettyPath(path)}`);
        const entries = visible.slice(0, MAX_LIST).map(i => {
            const isDir = i.get_file_type() === Gio.FileType.DIRECTORY;
            const child = dir.get_child(i.get_name());
            const item = {
                kind: isDir ? 'folder' : 'files',
                name: i.get_name(),
                description: child.get_path(),
                activate: () => launchUri(child.get_uri()),
            };
            return {
                ref: this._ref(item),
                name: i.get_name(),
                type: isDir ? 'pasta' : 'arquivo',
                ...(isDir ? {} : {size: i.get_size()}),
            };
        });
        return {
            content: JSON.stringify({path: prettyPath(path), entries, truncated: visible.length > MAX_LIST}),
            isError: false,
            summary: {
                title: `Listou ${prettyPath(path)}`,
                lines: [`${entries.length} ${entries.length === 1 ? 'item enviado' : 'itens enviados'} (só nomes)`,
                    ...entries.slice(0, 6).map(e => e.name)],
            },
        };
    }

    async _readFile(args, providerName, fail) {
        if (this._settings.get_string('ai-file-content') === 'never')
            return fail('O usuário não permite enviar conteúdo de arquivos para a IA.');
        let path = null;
        if (args.ref) {
            const item = this._refs.get(String(args.ref));
            if (item?.kind === 'files') {
                path = item.description?.startsWith('file://')
                    ? Gio.File.new_for_uri(item.description).get_path()
                    : item.id?.startsWith?.('file://') ? Gio.File.new_for_uri(item.id).get_path() : item.description;
            }
        }
        path = resolvePath(path ?? args.path);
        if (!path)
            return fail('Arquivo não permitido: só arquivos dentro da pasta pessoal (e fora das pastas protegidas).');
        const file = Gio.File.new_for_path(path);
        const info = await file.query_info_async('standard::size,standard::content-type,standard::type',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
        if (info.get_file_type() !== Gio.FileType.REGULAR)
            return fail('Não é um arquivo.');
        const type = info.get_content_type() ?? '';
        const textual = Gio.content_type_is_a(type, 'text/plain') ||
            /json|xml|javascript|x-shellscript|yaml|toml|csv|markdown|x-desktop|sql/.test(type);
        if (!textual)
            return fail(`Só arquivos de texto podem ser lidos (este é ${Gio.content_type_get_description(type)}).`);
        if (info.get_size() > MAX_FILE)
            return fail('Arquivo grande demais (mais de 2 MB).');
        const max = Math.max(200, Math.min(MAX_READ, Number(args.max_chars) || MAX_READ));
        const size = info.get_size() < 1024 ? `${info.get_size()} bytes` : `${Math.round(info.get_size() / 1024)} KB`;
        const ok = await this._ask({
            kind: 'content',
            title: `Enviar o conteúdo de “${file.get_basename()}” para ${providerName}?`,
            detail: `${prettyPath(path)} · ${size}${info.get_size() > max ? ` · só os primeiros ${max} caracteres` : ''}`,
            ok: 'Permitir',
            cancel: 'Negar',
        });
        if (!ok)
            return fail('O usuário não permitiu ler este arquivo.', `Ler ${file.get_basename()}`);
        const [bytes] = await file.load_contents_async(null);
        let text = new TextDecoder().decode(bytes);
        const truncated = text.length > max;
        text = text.slice(0, max);
        return {
            content: JSON.stringify({path: prettyPath(path), truncated, content: text}),
            isError: false,
            summary: {
                title: `Leu ${file.get_basename()}`,
                lines: [`${text.length} caracteres enviados${truncated ? ' (cortado)' : ''}`],
            },
        };
    }

    async _searchSoftware(args, fail) {
        if (!this._settings.get_boolean('ai-install'))
            return fail('O usuário desligou a ajuda para instalar programas.');
        const query = String(args.query ?? '').trim();
        if (!query)
            return fail('Informe "query".');
        const res = await searchSoftware(query);
        const results = res.results.map(r => ({
            ref: this._ref({kind: 'software', ...r}),
            name: r.name,
            source: SOURCE_LABEL[r.source],
            id: r.id,
            ...(r.version ? {version: r.version} : {}),
            ...(r.publisher ? {publisher: r.publisher} : {}),
            description: r.description,
            installed: r.installed,
            ...(r.classic ? {note: 'snap classic (acesso total ao sistema)'} : {}),
        }));
        const lines = results.map(r => `${r.name} · ${r.source}${r.installed ? ' · já instalado' : ''}`);
        if (!results.length)
            lines.push(`Nada encontrado (fontes: ${res.sources.map(x => SOURCE_LABEL[x]).join(', ') || 'nenhuma'})`);
        return {
            content: JSON.stringify({query, results, sources: res.sources, ...(res.errors.length ? {errors: res.errors} : {})}),
            isError: false,
            summary: {title: `Procurou programas: “${query}”`, lines},
        };
    }

    async _install(args, fail, onProgress, cancellable) {
        if (!this._settings.get_boolean('ai-install'))
            return fail('O usuário desligou a ajuda para instalar programas.');
        const item = this._refs.get(String(args.ref ?? ''));
        if (item?.kind !== 'software' || !validItem(item))
            return fail('ref inválido: use um "ref" devolvido por search_software.');
        if (item.installed)
            return {content: JSON.stringify({installed: true, already: true, name: item.name}), isError: false, summary: {title: `${item.name} já está instalado`, lines: []}};
        const argv = installCommand(item);
        const ok = await this._ask({
            kind: 'install',
            title: `Instalar “${item.name}”${item.version ? ` ${item.version}` : ''}?`,
            detail: `${SOURCE_LABEL[item.source]} · ${item.id}\n${installNote(item)}\nComando: ${argv.join(' ')}`,
            ok: 'Instalar',
            cancel: 'Agora não',
        });
        if (!ok)
            return {content: JSON.stringify({installed: false, reason: 'O usuário não permitiu instalar.'}), isError: false, summary: {title: `Instalar ${item.name}`, lines: ['Não permitido pelo usuário']}};
        const started = GLib.get_monotonic_time();
        onProgress('Instalando… (o sistema pode pedir sua senha)');
        const r = await runCommand(argv, {timeout: 1800, cancellable, onLine: l => onProgress(l)});
        const secs = Math.round((GLib.get_monotonic_time() - started) / 1e6);
        const tail = r.lines.slice(-6);
        if (r.ok) {
            return {
                content: JSON.stringify({installed: true, name: item.name, source: item.source, seconds: secs, output: tail}),
                isError: false,
                summary: {title: `Instalou ${item.name}`, lines: [`${SOURCE_LABEL[item.source]} · ${secs} s`]},
            };
        }
        const why = r.cancelled ? 'Cancelado.' : r.timedOut ? 'Demorou demais (mais de 30 min).'
            : r.status === 126 || r.status === 127 ? 'Autenticação negada ou cancelada.' : `Falhou (código ${r.status}).`;
        return {
            content: JSON.stringify({installed: false, error: why, output: tail}),
            isError: true,
            summary: {title: `Não instalou ${item.name}`, lines: [why, ...tail.slice(-3)]},
        };
    }

    async _open(args, fail) {
        const item = this._refs.get(String(args.ref ?? ''));
        if (!item)
            return fail('ref desconhecido: use um "ref" devolvido por search_computer ou list_folder.');
        const what = KIND_LABEL[item.kind] ?? 'item';
        const ok = await this._ask({
            kind: 'open',
            title: `Abrir “${item.name}”?`,
            detail: `A IA quer abrir este ${what}${item.kind === 'files' || item.kind === 'folder' ? ` (${prettyPath(item.description?.startsWith('file://') ? Gio.File.new_for_uri(item.description).get_path() ?? item.description : item.description ?? '')})` : ''}.`,
            ok: 'Abrir',
            cancel: 'Agora não',
        });
        if (!ok)
            return {content: JSON.stringify({opened: false, reason: 'O usuário não permitiu abrir.'}), isError: false, summary: {title: `Abrir ${item.name}`, lines: ['Não permitido pelo usuário']}};
        item.activate();
        return {content: JSON.stringify({opened: true, name: item.name}), isError: false, summary: {title: `Abriu ${item.name}`, lines: [`${what} aberto`]}};
    }
}
