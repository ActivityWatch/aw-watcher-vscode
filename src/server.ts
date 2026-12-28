// Server URL and auth resolution, kept free of `vscode` imports so it can be unit tested.

export const DEFAULT_SERVER_URL = 'http://127.0.0.1:5600';

export interface ServerTarget {
    /** Base URL with any userinfo removed: fetch() rejects URLs that carry credentials. */
    baseURL: string;
    /** `Authorization` header value when an API key or Basic Auth credentials are configured. */
    authorization?: string;
}

function basicAuthorization(user: string, password: string): string {
    return `Basic ${Buffer.from(`${user}:${password}`, 'utf-8').toString('base64')}`;
}

function decodeUserinfo(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        // A literal percent is valid URL userinfo, even when it is not an escape.
        return value;
    }
}

/**
 * Resolve the AW server target from the `serverUrl` / `authUser` /
 * `authPassword` / `apiKey` settings.
 *
 * A request has one `Authorization` header, so `apiKey` (aw-server's own
 * check) replaces Basic Auth (a proxy's) when both are set.
 *
 * Custom host/port setups are covered by `serverUrl` directly. Basic Auth
 * (nginx `auth_basic`) is sent as an `Authorization` header: Node's `fetch`
 * (undici) throws on a URL that embeds credentials and does not turn them
 * into a header. Credentials typed into `serverUrl` itself (`http://u:p@host`)
 * are moved into the header too, used only when the dedicated settings are
 * empty. Invalid URLs fall back to the unmodified base string (the fetch will
 * then fail with a clear error).
 */
export function resolveServer(
    serverUrl: unknown,
    authUser: unknown,
    authPassword: unknown,
    apiKey?: unknown
): ServerTarget {
    let base =
        typeof serverUrl === 'string' && serverUrl.trim() ? serverUrl.trim().replace(/\/+$/, '') : DEFAULT_SERVER_URL;
    let user = typeof authUser === 'string' ? authUser : '';
    let password = typeof authPassword === 'string' ? authPassword : '';

    const key = typeof apiKey === 'string' ? apiKey.trim() : '';

    try {
        const parsed = new URL(base);
        if (parsed.username || parsed.password) {
            if (!user || !password) {
                user = decodeUserinfo(parsed.username);
                password = decodeUserinfo(parsed.password);
            }
            parsed.username = '';
            parsed.password = '';
            base = parsed.toString().replace(/\/+$/, '');
        }
    } catch {
        return { baseURL: base };
    }

    if (key) {
        // fetch() throws on other characters, with the key in the error text.
        // Without them the server answers 401, and the user hears about the key.
        return { baseURL: base, authorization: `Bearer ${key.replace(/[^\x21-\x7e]/g, '')}` };
    }
    return user && password ? { baseURL: base, authorization: basicAuthorization(user, password) } : { baseURL: base };
}

/**
 * aw-client-js only supports Bearer tokens (`token` option); its header hook
 * `_authHeaders` is private. Replace it on the instance so every request
 * carries the header, Basic or Bearer. Covered by a test that runs the real client
 * against a local HTTP server, so a rename in aw-client-js fails loudly.
 */
export function applyAuthorization(client: object, authorization: string | undefined): void {
    if (!authorization) {
        return;
    }
    (client as { _authHeaders: () => Record<string, string> })._authHeaders = () => ({ Authorization: authorization });
}

/** What to tell the user when the bucket could not be created. */
export function connectErrorMessage(err: unknown, authorization: string | undefined): string {
    const response = (err as { response?: Response } | undefined)?.response;
    if (response?.status !== 401) {
        return "Couldn't connect to the ActivityWatch server. Tracking starts by itself once the server is running.";
    }
    const reload = 'then run "Reload ActivityWatch".';
    // A proxy with Basic Auth names it in this header, aw-server doesn't send one.
    if (/^basic/i.test(response.headers.get('www-authenticate') ?? '')) {
        if (authorization?.startsWith('Bearer ')) {
            return `The server asks for a user name and password, but got the API key, so nothing is tracked. Clear the setting "aw-watcher-vscode.apiKey", fill in "aw-watcher-vscode.authUser" and "aw-watcher-vscode.authPassword", ${reload}`;
        }
        return `The server asks for a user name and password, so nothing is tracked. Check the settings "aw-watcher-vscode.authUser" and "aw-watcher-vscode.authPassword", ${reload}`;
    }
    const reason = authorization ? 'does not accept the configured login' : 'asks for an API key';
    return `The ActivityWatch server ${reason}, so nothing is tracked. Put the api_key from its config file into the setting "aw-watcher-vscode.apiKey", ${reload}`;
}
