// Pin the Chat server root into `@loadscript/harness` BEFORE any request.
//
// WHY THIS MODULE EXISTS (S-T4): `@loadscript/harness` resolves one API root per
// page load from its OWN generic ladder (generic query/storage/env/meta/Pages
// chain). The standalone Chat UI must dial the CHAT server instead — the
// chat-built `/v1/harness` wrapper on port 5182, not the generic harness on 5181
// and not the Pages :5000 gateway chain. `pinApiRoot` is the harness package's
// additive seam for exactly this: it moves the live `API_ROOT` binding, clears
// the static probe chain (so `ensureApiRoot`/`loadBootstrap` cannot replace the
// pin with a :5000 candidate), and does not read or write either storage key.
//
// IMPORT ORDER IS LOAD-BEARING:
//   - `src/main.tsx` imports this module FIRST, before `./App`;
//   - `src/api/harness.ts` imports it FIRST, before `@loadscript/harness`, so a
//     host that imports the typed client directly (an embedder, a test) is also
//     pinned before its first request.
// ESM evaluates import declarations in source order, so the side effect below
// runs before the harness module's exported functions can be called. The generic
// module-level root resolution still happens earlier inside the harness package
// (that module has no requests at import), but the pin immediately replaces it
// and clears the probe chain before any fetch/socket.
//
// ONE ROOT PER MODULE GRAPH (documented limitation): this transport is a
// singleton. Standalone Chat is isolated because it owns the whole module graph;
// a page that co-embeds the Chat UI AND the generic Harness UI would share one
// `API_ROOT`, and the last pin wins. Solving that needs a per-client instance in
// the published harness client, not a second root here.
import { pinApiRoot } from '@loadscript/harness';
import { resolveChatApiRoot } from './chat-root';

// The root pinned by the first invocation; `undefined` until the side effect at
// the bottom runs. Kept module-local so a second import/call is a no-op instead
// of re-resolving after a storage change (the transport is resolved once per
// page by contract; a changed setting takes effect on reload).
let pinnedRoot: string | undefined;

/**
 * Resolve the Chat root once and pin it. Idempotent.
 *
 * Returns the NORMALIZED root the harness transport now dials. `resolveChatApiRoot`
 * only answers syntax-valid roots (invalid sources fall through), so the pin
 * cannot throw on a hand-edited URL.
 */
export const pinChatApiRoot = (): string => {
    if (pinnedRoot !== undefined) return pinnedRoot;

    pinnedRoot = pinApiRoot(resolveChatApiRoot());

    return pinnedRoot;
};

/** The root pinned for this page ('' before the side effect, which never happens in practice). */
export const pinnedChatApiRoot = (): string => pinnedRoot ?? '';

// The page-global pin, executed at import time by both entry paths (see header).
pinChatApiRoot();
