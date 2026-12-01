// Pesquisa local, sem rede: apps (como o menu Iniciar) e os provedores de
// busca do GNOME (Arquivos, Configurações, Calculadora, Caracteres...), os
// mesmos da Visão geral, respeitando o que o usuário desligou nas
// Configurações → Pesquisa.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as RemoteSearch from 'resource:///org/gnome/shell/ui/remoteSearch.js';

// Nomes em português (o sistema pode estar em inglês) e o tipo de cada provedor
const PROVIDERS = {
    'org.gnome.Settings.desktop': ['Configurações', 'settings'],
    'org.gnome.Calculator.desktop': ['Calculadora', 'calculator'],
    'org.gnome.Nautilus.desktop': ['Arquivos', 'files'],
    'org.gnome.Characters.desktop': ['Caracteres', 'characters'],
    'org.gnome.clocks.desktop': ['Relógios', 'clocks'],
    'org.gnome.seahorse.Application.desktop': ['Senhas e chaves', 'secrets'],
};
const ORDER = ['settings', 'calculator', 'files', 'characters', 'clocks'];
const PROVIDER_TIMEOUT = 6000;   // ms: o Arquivos (Nautilus) demora na 1ª busca

export const KIND_LABEL = {
    apps: 'app', settings: 'configuração', calculator: 'calculadora', files: 'arquivo',
    folder: 'pasta', characters: 'caractere', clocks: 'relógio', other: 'resultado',
};

function withTimeout(promise, ms) {
    let id = 0;
    const timer = new Promise(resolve => {
        id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            id = 0;
            resolve(null);
            return GLib.SOURCE_REMOVE;
        });
    });
    return Promise.race([promise, timer]).finally(() => {
        if (id)
            GLib.source_remove(id);
    });
}

export function termsOf(text) {
    return text.trim().split(/\s+/).filter(Boolean);
}

export class LocalSearch {
    constructor() {
        this._appSys = Shell.AppSystem.get_default();
        this._searchSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.search-providers'});
        this._remote = [];
        this._reload();
        this._searchSettings.connectObject('changed', () => this._reload(), this);
        this._appSys.connectObject('installed-changed', () => this._reload(), this);
    }

    _reload() {
        try {
            this._remote = RemoteSearch.loadRemoteSearchProviders(this._searchSettings);
        } catch (e) {
            logError(e, 'search@local: provedores de busca');
            this._remote = [];
        }
    }

    _info(p) {
        const id = p.appInfo?.get_id?.() ?? p.id;
        const [title, kind] = PROVIDERS[id] ?? [p.appInfo?.get_name?.() ?? id, 'other'];
        return {id, title, kind};
    }

    get hasSettingsProvider() {
        return this._remote.some(p => this._info(p).kind === 'settings');
    }

    // Apps (síncrono, instantâneo)
    searchApps(text, max = 8) {
        const out = [];
        const seen = new Set();
        const isPanel = id => /^gnome-.*-panel\.desktop$/.test(id);
        const skipPanels = this.hasSettingsProvider;
        for (const group of Shell.AppSystem.search(text)) {
            for (const id of group) {
                if (seen.has(id))
                    continue;
                seen.add(id);
                const app = this._appSys.lookup_app(id);
                if (!app)
                    continue;
                const info = app.get_app_info();
                if (isPanel(id) ? skipPanels : info && !info.should_show())
                    continue;
                out.push({
                    kind: isPanel(id) ? 'settings' : 'apps',
                    id,
                    name: app.get_name(),
                    description: isPanel(id) ? 'Configurações' : 'Aplicativo',
                    gicon: app.get_icon(),
                    app,
                    activate: () => app.activate(),
                });
                if (out.length >= max)
                    return out;
            }
        }
        return out;
    }

    // Provedores do GNOME (assíncrono). Chama onGroup(grupo) conforme cada um
    // responde e devolve todos os grupos no fim.
    // kinds: só estes tipos (ex.: ['files']); exclude: tipos a ignorar.
    async searchRemote(text, {cancellable = null, onGroup = () => {}, max = 5, kinds = null, exclude = []} = {}) {
        const terms = termsOf(text);
        if (!terms.length)
            return [];
        // o proxy D-Bus não aceita null no lugar do Gio.Cancellable
        cancellable ??= new Gio.Cancellable();
        const providers = this._remote
            .map(p => ({p, ...this._info(p)}))
            .filter(x => (!kinds || kinds.includes(x.kind)) && !exclude.includes(x.kind));
        const groups = [];
        await Promise.all(providers.map(async x => {
            try {
                const ids = await withTimeout(x.p.getInitialResultSet(terms, cancellable), PROVIDER_TIMEOUT);
                if (!ids?.length || cancellable?.is_cancelled())
                    return;
                const sel = x.p.filterResults ? x.p.filterResults(ids, max) : ids.slice(0, max);
                const metas = await withTimeout(x.p.getResultMetas(sel, cancellable), PROVIDER_TIMEOUT);
                if (!metas?.length || cancellable?.is_cancelled())
                    return;
                const group = {
                    providerId: x.id,
                    kind: x.kind,
                    title: x.title,
                    order: ORDER.includes(x.kind) ? ORDER.indexOf(x.kind) : ORDER.length,
                    items: metas.map(m => ({
                        kind: x.kind,
                        id: m.id,
                        name: m.name ?? '',
                        description: m.description ?? '',
                        createIcon: m.createIcon,
                        activate: () => x.p.activateResult(m.id, terms),
                    })),
                };
                groups.push(group);
                onGroup(group);
            } catch (e) {
                if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.warn(`search@local: provedor ${x.id} falhou: ${e.message}`);
            }
        }));
        return groups.sort((a, b) => a.order - b.order);
    }

    destroy() {
        this._searchSettings.disconnectObject(this);
        this._appSys.disconnectObject(this);
        this._remote = [];
    }
}
