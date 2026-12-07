// Seed the online server root on a STATIC Pages host, BEFORE the harness client
// resolves its API root.
//
// WHY THIS EXISTS: `@loadscript/harness` resolves one API root per page load and
// uses it for every REST URL and the WebSocket. On a GitHub Pages host it falls
// back to the generic local/LAN chain on port 5000 (the service gateway's generic
// harness runtime), which is NOT the chat server bootstrapped by
// `@underload/service` on port 5181. The chat UI therefore needs to be pointed at
// its own server, and a static page has no way to discover it: the default has to
// be supplied here.
//
// WHY A SEED AND NOT `VITE_HARNESS_API`: a build-time root is unconditional. It
// would also override the same-origin root when the chat server serves this UI
// itself, turning a same-origin request into a cross-origin one (and the
// standalone listener sends no CORS headers). Seeding the harness client's own
// persisted setting is conditional on the page host, so:
//   - same-origin deployments (the chat server serving `dist/`) keep the relative
//     `/v1/harness` root;
//   - the Vite dev server keeps its `/v1/harness` proxy;
//   - only a Pages deployment adopts the LAN chat default.
//
// PRECEDENCE: the seeding is deliberately the LOWEST-priority source. It never
// touches a browser that already saved a root (the Settings dialog's "Server
// URL"), a page carrying `?apiRoot=`, or a build compiled with an explicit
// `VITE_HARNESS_API`. A user-entered root therefore survives every reload.
//
// IMPORT ORDER IS LOAD-BEARING: `src/main.tsx` imports this module FIRST, before
// `./App` (which pulls in the harness client and evaluates its `resolveRoot()`).
// Do not move the import below the app import.
import { isStaticPagesHost } from '@loadscript/harness/frontend/deployment';
import { DEFAULT_HARNESS_API_ROOT } from './defaults';

/**
 * The harness client's own persisted-root key. It is DUPLICATED here rather than
 * imported from `@loadscript/harness` on purpose: importing that module evaluates
 * the client and resolves the root before this module can seed it. The test
 * `seed-static-api-root.test.ts` pins this literal to the client's exported
 * constant so the two cannot drift silently.
 */
export const HARNESS_API_ROOT_STORAGE_KEY = 'underload-harness-app:api-root';

/** The operator-compiled root, when the build was made with `VITE_HARNESS_API`. */
const compiledRoot = (): string => {
    const value = import.meta.env.VITE_HARNESS_API;

    return typeof value === 'string' ? value.trim() : '';
};

/**
 * Seed the default online root on a Pages host, unless a higher-priority source
 * already chose one. Safe to call more than once; a no-op off the Pages zone.
 */
export const seedStaticHostApiRoot = (): void => {
    if (!isStaticPagesHost()) return;
    // A compiled root is operator data and outranks the chat default.
    if (compiledRoot().length > 0) return;

    // The query parameter is the highest-priority source; a page explicitly
    // pointed at a root must not acquire a persisted default behind its back.
    const query = new URLSearchParams(globalThis.location?.search ?? '').get('apiRoot');
    if (typeof query === 'string' && query.trim().length > 0) return;

    try {
        const store = globalThis.localStorage;
        if (!store) return;
        // A saved setting is a user decision; never overwrite it.
        if (store.getItem(HARNESS_API_ROOT_STORAGE_KEY) !== null) return;
        store.setItem(HARNESS_API_ROOT_STORAGE_KEY, DEFAULT_HARNESS_API_ROOT);
    } catch {
        // A blocked/unavailable store is an absent setting: the client keeps its
        // own resolution and the settings surface reports the write failure when
        // the operator tries to change it.
    }
};

// Run at import time, which is what makes the seed precede the app's import.
seedStaticHostApiRoot();
