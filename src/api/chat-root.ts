// Chat-owned API root configuration (S-T4).
//
// WHAT THIS FILE OWNS: the ONE server address this standalone Chat UI dials, and
// the browser storage that remembers an operator override. It is deliberately
// SEPARATE from the generic harness client's root ladder:
//
//   THIS UI (chat)                              GENERIC HARNESS UI
//   `?chatApiRoot=`                             `?apiRoot=`
//   localStorage `chat-assistant:api-root`      localStorage `underload-harness-app:api-root`
//   VITE_CHAT_API (build time)                  VITE_HARNESS_API (build time)
//   own dev/listener ports 4500 / 5182          any origin that serves /v1/harness
//   default LAN 192.168.50.109:5182             default LAN/gateway chain on :5000
//
// The two values are independent ON PURPOSE. The chat server is bootstrapped by
// `@underload/chat` on its own listener (default port 5182) and serves the
// CHAT-BUILT harness wrapper at `/v1/harness` — the `chat` preset, the
// chat-preload plugin, the regenerate shaper. The generic standalone harness
// server (packages/underload/harness, default port 5181) is a DIFFERENT process
// with a different store; pointing this UI at 5181 would silently switch the
// conversation store. Neither value is migrated, copied or deleted here: an old
// generic browser key is simply IGNORED (and left in place) by this module.
//
// WHY A LOCAL NORMALIZER: `@loadscript/harness` exports `normalizeApiRoot`, but
// importing that package from this module would evaluate its root ladder at
// import time, before the chat bootstrap can pin the chat root. The rules below
// are copied from `packages/loadscript/harness/src/frontend/api.ts`
// (`normalizeApiRoot`) so the two accept exactly the same shapes: http(s)
// absolute roots with no credentials/query/hash, or a single-slash rooted path;
// trailing slashes are stripped. `chat-root.test.ts` pins them.
//
// USED BY:
//   - ./chat-root-bootstrap.ts  (resolves once, then `pinApiRoot` BEFORE requests)
//   - ./harness.ts              (settings read/write: `harnessApiRootSetting`,
//                                `configureHarnessApiRoot`)
//   - ../dashboard/...          (settings UI label + default placeholder)
import { isString } from '@presource/core';

/** The browser key the Chat server URL override is stored under. */
// It is CHAT-OWNED and must never be the generic `underload-harness-app:api-root`
// (that key belongs to a different UI and a different server).
export const CHAT_API_ROOT_STORAGE_KEY = 'chat-assistant:api-root';

/** The only query parameter this UI honors. `?apiRoot=` is generic-harness data. */
export const CHAT_API_ROOT_QUERY_PARAM = 'chatApiRoot';

/** The chat server's local harness mount (the chat-built wrapped API). */
export const CHAT_API_PATH = '/v1/harness';

/** Vite dev-server port for this UI (`yarn dev`, vite.config.ts `server.port`). */
export const CHAT_DEV_SERVER_PORT = '4500';

/** Chat server listener port (`@underload/chat` default, packages/underload/chat/src/server/config.ts). */
export const CHAT_SERVER_PORT = '5182';

/**
 * The compiled chat default: the LAN chat server on its OWN listener, at the
 * chat-built `/v1/harness` mount. Never `:5181` (the generic standalone harness)
 * and never the generic Pages chain (`:5000`).
 */
export const DEFAULT_CHAT_API_ROOT = `http://192.168.50.109:${CHAT_SERVER_PORT}${CHAT_API_PATH}`;

// The two origins that serve THIS Chat UI itself: the Vite dev server (:4500,
// which proxies `/v1/harness` to the chat listener) and the chat server's own
// listener (:5182, which serves the built UI and the API). Only these get the
// relative same-origin root; every other host is a static/foreign page and must
// dial the chat server explicitly.
const CHAT_OWN_PORTS: readonly string[] = Object.freeze([CHAT_DEV_SERVER_PORT, CHAT_SERVER_PORT]);

// The refusal sentences the write path raises. They mirror the harness client's
// own messages closely enough for a settings surface to print them verbatim, and
// they are pinned by chat-root.test.ts.
const STORAGE_UNAVAILABLE =
    'This browser does not expose local storage, so the chat server URL cannot be saved.';
const ROOT_NORMALIZES_AWAY =
    'The chat server URL cannot be just "/"; use an absolute origin or a path such as /v1/harness.';

/**
 * Normalize one Chat server URL using the harness client's syntax rules.
 *
 * Absolute values must be http(s), with no credentials, query string or hash;
 * the result is `origin + pathname` with trailing slashes stripped. Relative
 * values must be a single-slash rooted path (`/v1/harness`), not `//host`, and
 * may not contain backslashes/control characters. Blank returns `fallback`
 * (pass `''` on a parse-and-validate call so a blank can never look valid).
 */
export const normalizeChatApiRoot = (
    value: string | null | undefined,
    fallback: string = DEFAULT_CHAT_API_ROOT
): string => {
    const raw = (value ?? '').trim();
    if (raw.length === 0) return fallback;

    // Absolute URL: require http(s), no search/hash/userinfo.
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
        let parsed: URL;

        try {
            parsed = new URL(raw);
        } catch {
            throw new Error(`"${raw}" is not a valid chat server URL.`);
        }

        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('The chat server URL must be an http(s) URL.');
        }

        if (parsed.search.length > 0 || parsed.hash.length > 0) {
            throw new Error('The chat server URL cannot carry a query string or a fragment.');
        }

        if (parsed.username.length > 0 || parsed.password.length > 0) {
            throw new Error('The chat server URL cannot carry credentials.');
        }

        return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '') || parsed.origin;
    }

    // Relative roots must be rooted paths. `//host` would be protocol-relative
    // and silently point at another origin; a bare segment would resolve under
    // whatever page URL this bundle happened to be served from.
    if (!raw.startsWith('/') || raw.startsWith('//')) {
        throw new Error('A relative chat server URL must start with a single "/".');
    }

    if (raw.includes('?') || raw.includes('#')) {
        throw new Error('The chat server URL cannot carry a query string or a fragment.');
    }

    // A backslash is a path separator for a browser's special-scheme URL parser:
    // fetch("/\evil.example/x") resolves to a DIFFERENT origin even though the
    // value looks like a rooted path here. Control characters are stripped by the
    // same parser, so reject both.
    if (raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) {
        throw new Error('A relative chat server URL cannot contain backslashes or control characters.');
    }

    // A trailing slash would produce `//sessions`; strip every one. A root of just
    // "/" becomes "" so `${root}${path}` stays correct.
    return raw.replace(/\/+$/, '');
};

// The store this browser exposes, or nothing when it exposes none.
//
// Read through `globalThis.` inside a `try`: this module is importable from Node
// (it is part of the published browser barrel) where the global is absent, and
// some engines THROW on the access itself (a blocked or experimental store).
const chatApiRootStore = (): Storage | null | undefined => {
    try {
        return globalThis.localStorage;
    } catch {
        return undefined;
    }
};

/**
 * The saved Chat server URL exactly as it was written (already normalized by
 * `saveChatApiRootSetting`), or `undefined` when nothing is saved.
 *
 * A blank entry means "automatic", never the default string, so the later
 * resolution sources stay reachable. A store-less/hostile browser is an absent
 * setting here — the write path is where that failure is reported.
 */
export const chatApiRootStored = (): string | undefined => {
    try {
        const raw = globalThis.localStorage?.getItem(CHAT_API_ROOT_STORAGE_KEY);
        if (raw === null || raw === undefined) return undefined;

        const trimmed = raw.trim();

        return trimmed.length > 0 ? trimmed : undefined;
    } catch {
        return undefined;
    }
};

/**
 * The operator-compiled Chat root (`VITE_CHAT_API`), or `''` when unset.
 *
 * Read on every call (not captured at module load) so a test can stub it and a
 * host can build with it. `VITE_HARNESS_API` is deliberately NOT consulted.
 */
export const chatApiRootCompiled = (): string => {
    const value = import.meta.env.VITE_CHAT_API;

    return isString(value) ? value.trim() : '';
};

/**
 * Persist (or clear) the Chat server URL this browser dials.
 *
 *   - `null`/blank clears the chat key, so the next load resolves automatically
 *     (query -> compiled -> own-origin -> LAN default). A store that refuses the
 *     removal is an ERROR: Reset must not silently look successful. A browser
 *     with NO store returns `undefined` (there is nothing to clear).
 *   - anything else is validated by `normalizeChatApiRoot` and stored in
 *     normalized form. A value that normalizes away to '' (`/`) is refused.
 *
 * The generic `underload-harness-app:api-root` key is NEVER read or written here.
 */
export const saveChatApiRootSetting = (value: string | null | undefined): string | undefined => {
    const trimmed = (value ?? '').trim();
    const store = chatApiRootStore();

    if (trimmed.length === 0) {
        if (!store) return undefined;

        try {
            store.removeItem(CHAT_API_ROOT_STORAGE_KEY);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);

            throw new Error(`Could not clear the saved chat server URL in this browser: ${reason}`);
        }

        return undefined;
    }

    // Only a value meant to be KEPT needs a store: without one the typed URL
    // would silently disappear on the next load.
    if (!store) throw new Error(STORAGE_UNAVAILABLE);

    // `''` fallback: a blank never reaches this line, so a fallback string would
    // only mask a validation bug as the canonical root.
    const root = normalizeChatApiRoot(trimmed, '');
    if (root.length === 0) throw new Error(ROOT_NORMALIZES_AWAY);

    try {
        store.setItem(CHAT_API_ROOT_STORAGE_KEY, root);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);

        throw new Error(`Could not save the chat server URL in this browser: ${reason}`);
    }

    return root;
};

/** Clear the saved Chat server URL (Reset / blank Apply), reporting storage failures. */
export const clearChatApiRootSetting = (): void => {
    saveChatApiRootSetting(null);
};

/**
 * True when this page is served BY the Chat UI itself: the Vite dev server
 * (`:4500`) or the chat server's own listener (`:5182`). Only those pages may
 * use the relative `/v1/harness` root; a static/foreign host must name the chat
 * server explicitly or fall through to the LAN default.
 */
export const isChatOwnOrigin = (port: string | undefined = globalThis.location?.port): boolean =>
    port !== undefined && CHAT_OWN_PORTS.includes(port);

// One source -> a normalized root, or undefined when absent/invalid.
//
// Invalid values are IGNORED (the next source is consulted) rather than fatal:
// a hand-edited URL must not stop the Chat UI from booting against its
// documented default. This is the same tolerance `resolveRoot` applies in the
// harness client.
const attemptChatRoot = (value: string | undefined): string | undefined => {
    if (value === undefined || value.trim().length === 0) return undefined;

    try {
        const root = normalizeChatApiRoot(value, '');

        return root.length > 0 ? root : undefined;
    } catch {
        return undefined;
    }
};

/**
 * Resolve the Chat API root for THIS page load.
 *
 * PRECEDENCE (explicitly chat-only):
 *   1. `?chatApiRoot=` — a page explicitly pointed at a chat server;
 *   2. the saved `chat-assistant:api-root` value;
 *   3. `VITE_CHAT_API` — the operator's compiled root;
 *   4. `/v1/harness` on the page's own origin, ONLY when the page is served from
 *      the Chat dev server (4500) or the chat listener (5182);
 *   5. `DEFAULT_CHAT_API_ROOT` — the LAN chat server on 5182.
 *
 * A chat listener moved to a NON-default port is not inferred from the page
 * origin (the page could be any host): point it with `?chatApiRoot=`, the saved
 * setting, or `VITE_CHAT_API` as usual.
 *
 * NOTHING generic is consulted: no `?apiRoot=`, no
 * `underload-harness-app:api-root`, no `VITE_HARNESS_API`, no
 * `__HARNESS_CONFIG__`, no `meta[name="harness-api-root"]`, and no Pages :5000
 * candidate chain. Those belong to the generic Harness UI and would retarget this
 * app at a different server (or a different store).
 */
export const resolveChatApiRoot = (): string => {
    const query = new URLSearchParams(globalThis.location?.search ?? '').get(CHAT_API_ROOT_QUERY_PARAM) ?? undefined;

    const explicit =
        attemptChatRoot(query) ??
        attemptChatRoot(chatApiRootStored()) ??
        attemptChatRoot(chatApiRootCompiled());

    if (explicit !== undefined) return explicit;

    // The Chat UI's own origins serve (or proxy) the chat API on the same origin.
    if (isChatOwnOrigin()) return CHAT_API_PATH;

    return DEFAULT_CHAT_API_ROOT;
};
