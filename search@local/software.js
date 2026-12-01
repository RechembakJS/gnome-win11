// Programas: procurar e instalar pelas fontes do sistema (Flatpak/Flathub,
// Snap e APT). Só comandos fixos, sem shell, com o ID validado; a instalação
// só roda depois da confirmação do usuário no painel e a senha é pedida pela
// janela de autenticação do sistema (polkit).
//
// Nos testes, SEARCH_FAKE_PKG aponta para um script que finge ser flatpak,
// snap, apt-cache, dpkg-query e pkexec (nada é instalado de verdade).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async');
Gio._promisify(Gio.Subprocess.prototype, 'wait_check_async');

const FAKE = GLib.getenv('SEARCH_FAKE_PKG');

const VALID = {
    flatpak: /^[A-Za-z0-9_][A-Za-z0-9_.-]{2,200}$/,
    snap: /^[a-z0-9][a-z0-9-]{0,62}$/,
    apt: /^[a-z0-9][a-z0-9+.-]{1,100}$/,
};

export const SOURCE_LABEL = {
    flatpak: 'Flatpak (Flathub)',
    snap: 'Snap (Snap Store)',
    apt: 'APT (repositórios do Ubuntu)',
};

function which(cmd) {
    return FAKE ? true : !!GLib.find_program_in_path(cmd);
}

function argvOf(argv) {
    return FAKE ? [FAKE, ...argv] : argv;
}

// Roda um comando (sem shell). onLine(linha) recebe a saída aos poucos.
export async function run(argv, {timeout = 30, cancellable = null, onLine = null} = {}) {
    const proc = Gio.Subprocess.new(argvOf(argv),
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
    let timedOut = false;
    const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeout, () => {
        timedOut = true;
        proc.force_exit();
        return GLib.SOURCE_REMOVE;
    });
    const cancelId = cancellable?.connect(() => proc.force_exit()) ?? 0;
    const lines = [];
    try {
        const stream = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe(), close_base_stream: true});
        for (;;) {
            // eslint-disable-next-line no-await-in-loop
            const [line] = await stream.read_line_async(GLib.PRIORITY_DEFAULT, null);
            if (line === null)
                break;
            // barras de progresso usam \r: fica a última parte
            const s = new TextDecoder().decode(line).split('\r').pop().trimEnd();
            if (!s)
                continue;
            lines.push(s);
            if (lines.length > 400)
                lines.shift();
            onLine?.(s);
        }
        try {
            await proc.wait_check_async(null);
        } catch {
            // status != 0: tratado abaixo
        }
    } finally {
        if (timedOut === false)
            GLib.source_remove(timer);
        if (cancelId)
            cancellable.disconnect(cancelId);
    }
    const ok = proc.get_if_exited() && proc.get_exit_status() === 0;
    return {ok, timedOut, cancelled: !!cancellable?.is_cancelled(), status: proc.get_if_exited() ? proc.get_exit_status() : -1, lines};
}

async function installedSets() {
    const sets = {flatpak: new Set(), snap: new Set()};
    const tasks = [];
    if (which('flatpak')) {
        tasks.push(run(['flatpak', 'list', '--app', '--columns=application'], {timeout: 15})
            .then(r => r.lines.forEach(l => sets.flatpak.add(l.trim()))).catch(() => {}));
    }
    if (which('snap')) {
        tasks.push(run(['snap', 'list'], {timeout: 15})
            .then(r => r.lines.slice(1).forEach(l => sets.snap.add(l.split(/\s+/)[0]))).catch(() => {}));
    }
    await Promise.all(tasks);
    return sets;
}

async function aptInstalled(pkgs) {
    if (!pkgs.length || !which('dpkg-query'))
        return new Set();
    const r = await run(['dpkg-query', '-W', '-f=${Package} ${db:Status-Abbrev}\n', ...pkgs], {timeout: 10});
    return new Set(r.lines.filter(l => /\sii\s*$/.test(l)).map(l => l.split(' ')[0]));
}

// Procura nas fontes disponíveis. Devolve {results: [...], sources: [...], errors: [...]}
export async function searchSoftware(query, {max = 6} = {}) {
    const q = query.trim();
    const out = {results: [], sources: [], errors: []};
    if (!q)
        return out;
    const installed = await installedSets();
    const jobs = [];

    if (which('flatpak')) {
        out.sources.push('flatpak');
        jobs.push(run(['flatpak', 'search', '--columns=application,name,description,version,remotes', q], {timeout: 20})
            .then(r => {
                r.lines.filter(l => l.includes('\t')).slice(0, max).forEach(l => {
                    const [id, name, description, version, remotes] = l.split('\t');
                    if (VALID.flatpak.test(id ?? '')) {
                        out.results.push({source: 'flatpak', id, name, description, version,
                            remote: (remotes ?? 'flathub').split(',')[0].trim() || 'flathub', installed: installed.flatpak.has(id)});
                    }
                });
            }).catch(e => out.errors.push(`flatpak: ${e.message}`)));
    }
    if (which('snap')) {
        out.sources.push('snap');
        jobs.push(run(['snap', 'find', q], {timeout: 20})
            .then(r => {
                if (!r.ok && !r.lines.length)
                    out.errors.push('snap: sem resposta da Snap Store');
                r.lines.slice(1).slice(0, max).forEach(l => {
                    const m = l.match(/^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/);
                    if (m && VALID.snap.test(m[1])) {
                        out.results.push({source: 'snap', id: m[1], name: m[1], description: m[5], version: m[2],
                            publisher: m[3].replace(/\*+$/, ''), classic: m[4].includes('classic'), installed: installed.snap.has(m[1])});
                    }
                });
            }).catch(e => out.errors.push(`snap: ${e.message}`)));
    }
    if (which('apt-cache')) {
        out.sources.push('apt');
        jobs.push(run(['apt-cache', 'search', '--names-only', q], {timeout: 15})
            .then(async r => {
                // pacotes de biblioteca/desenvolvimento quase nunca são o que se quer
                const rows = r.lines.map(l => l.match(/^(\S+) - (.*)$/)).filter(Boolean)
                    .filter(m => VALID.apt.test(m[1]) && !/^lib|-(dev|dbg|doc|common|data|l10n|plugins?)$/.test(m[1]))
                    .slice(0, max);
                const inst = await aptInstalled(rows.map(m => m[1]));
                rows.forEach(m => out.results.push({source: 'apt', id: m[1], name: m[1], description: m[2], installed: inst.has(m[1])}));
            }).catch(e => out.errors.push(`apt: ${e.message}`)));
    }
    await Promise.all(jobs);
    return out;
}

export function validItem(item) {
    return !!(item && VALID[item.source]?.test(item.id ?? '') &&
        (item.source !== 'flatpak' || /^[A-Za-z0-9_.-]+$/.test(item.remote ?? 'flathub')));
}

// Comando de instalação (lista fixa) e o texto mostrado ao usuário
export function installCommand(item) {
    switch (item.source) {
    case 'flatpak':
        return ['flatpak', 'install', '-y', '--noninteractive', item.remote || 'flathub', item.id];
    case 'snap':
        return item.classic ? ['snap', 'install', '--classic', item.id] : ['snap', 'install', item.id];
    case 'apt':
        return ['pkexec', 'apt-get', 'install', '-y', item.id];
    }
    return null;
}

export function installNote(item) {
    switch (item.source) {
    case 'flatpak':
        return 'Do Flathub. O sistema pode pedir sua senha.';
    case 'snap':
        return item.classic
            ? 'Da Snap Store, com acesso total ao sistema (snap "classic"). O sistema pode pedir sua senha.'
            : 'Da Snap Store. O sistema pode pedir sua senha.';
    case 'apt':
        return 'Dos repositórios do Ubuntu, com o apt (pode instalar dependências). O sistema vai pedir sua senha.';
    }
    return '';
}
