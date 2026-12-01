// Chaves de API no chaveiro do GNOME (libsecret). Nunca em GSettings, arquivo
// ou log. Usado pelo shell (extension.js) e pela janela de configurações.

import Secret from 'gi://Secret';

const SCHEMA = new Secret.Schema(
    'org.gnome.shell.extensions.search.ApiKey',
    Secret.SchemaFlags.NONE,
    {'provider': Secret.SchemaAttributeType.STRING});

function attrs(providerId) {
    return {'provider': providerId};
}

// Lê a chave de um provedor; '' se não houver (ou se o chaveiro falhar).
export function lookupKey(providerId, cancellable = null) {
    return new Promise(resolve => {
        try {
            Secret.password_lookup(SCHEMA, attrs(providerId), cancellable, (_s, res) => {
                try {
                    resolve(Secret.password_lookup_finish(res) ?? '');
                } catch (e) {
                    console.warn(`search@local: chaveiro indisponível (${e.message})`);
                    resolve('');
                }
            });
        } catch (e) {
            console.warn(`search@local: chaveiro indisponível (${e.message})`);
            resolve('');
        }
    });
}

export function storeKey(providerId, label, key) {
    return new Promise((resolve, reject) => {
        Secret.password_store(SCHEMA, attrs(providerId), Secret.COLLECTION_DEFAULT,
            `Pesquisa com IA: ${label}`, key, null, (_s, res) => {
                try {
                    resolve(Secret.password_store_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

// Versão síncrona: só para salvar ao fechar a janela de configurações
export function storeKeySync(providerId, label, key) {
    return Secret.password_store_sync(SCHEMA, attrs(providerId), Secret.COLLECTION_DEFAULT,
        `Pesquisa com IA: ${label}`, key, null);
}

export function clearKey(providerId) {
    return new Promise(resolve => {
        Secret.password_clear(SCHEMA, attrs(providerId), null, (_s, res) => {
            try {
                resolve(Secret.password_clear_finish(res));
            } catch {
                resolve(false);
            }
        });
    });
}
