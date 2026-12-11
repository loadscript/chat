// Vite configuration for @loadscript/chat.
//
// TWO DEPLOYMENT SHAPES, ONE BUNDLE, ONE CHAT SERVER. In development, and when
// the chat server serves the built UI itself, the page and the API share an
// origin: the dev server on :4500 proxies `/v1/harness` (REST and WebSocket) to
// the chat server's own listener on http://127.0.0.1:5182. On a STATIC host
// there is no API on the page's origin, so the browser bundle resolves the chat
// server itself (src/api/chat-root.ts) and the bootstrap pins it before requests:
// `?chatApiRoot=` -> saved `chat-assistant:api-root` -> `VITE_CHAT_API` ->
// own-origin `/v1/harness` (only on :4500/:5182) -> LAN
// `http://192.168.50.109:5182/v1/harness`.
//
// THE PORT IS 5182, NEVER 5181. 5182 is `@underload/chat`'s own listener serving
// its locally built `/v1/harness` wrapper (chat preset, chat-preload plugin,
// regenerate shaper). 5181 is the generic standalone harness server, a different
// process with a different store. The generic client's `VITE_HARNESS_API`,
// `?apiRoot=`, Pages :5000 chain and `underload-harness-app:api-root` key are NOT
// consulted by this UI and are not migrated/deleted.
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Application version: read once from this package's package.json and injected
// as the `__APP_VERSION__` define so the UI (src/version.ts) never carries a
// hardcoded duplicate of the "version" field. A plain global define (rather
// than `import.meta.env.APP_VERSION`) is used because vitest's runtime rewrites
// `import.meta.env` access, which silently swallows env-scoped defines during
// test runs; a plain identifier is substituted by esbuild identically in the
// vite build, the dev server, and vitest.
const APP_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')).version as string;

// Build identity for the station bar: "Chat <MM.DD.HHMMSS>". Only the UNIX
// timestamp (milliseconds) is composed HERE, once per build, because the label
// must name the artifact that was produced; src/version.ts formats it in the
// VIEWER's local timezone, so a UTC build host no longer shifts the stamp.
// See src/build-label.ts for the format.
const BUILD_TIMESTAMP = Date.now();

// The chat server's listener port. Kept as an explicit constant (mirrors the
// `@underload/chat` DEFAULT_PORT 5182 and src/api/chat-root.ts CHAT_SERVER_PORT)
// so the one value the dev proxy must target is greppable and cannot be confused
// with the generic harness standalone on 5181.
export const CHAT_SERVER_PORT = 5182;

// The default dev proxy upstream: the chat server on the local machine. The
// browser page stays on :4500, so `/v1/harness` is same-origin there and the
// bootstrap resolves the relative root.
export const DEFAULT_CHAT_DEV_TARGET = `http://127.0.0.1:${CHAT_SERVER_PORT}`;

// The dev proxy override. CHAT-SPECIFIC on purpose: the generic
// `HARNESS_DEV_TARGET` belongs to the generic harness UI's config and must not
// silently retarget this app at a different server.
export const CHAT_DEV_TARGET = process.env.CHAT_DEV_TARGET?.trim() || DEFAULT_CHAT_DEV_TARGET;

export default defineConfig({
    plugins: [react()],
    // Pin the package.json version and the build timestamp into the bundle (see
    // the APP_VERSION / BUILD_TIMESTAMP notes above) — mirrors the defines in
    // vitest.config.ts so tests assert the same values the shipped UI renders.
    define: {
        __APP_VERSION__: JSON.stringify(APP_VERSION),
        __APP_BUILD_TIMESTAMP__: JSON.stringify(BUILD_TIMESTAMP)
    },
    // Relative assets keep the build servable from any path, including a host
    // that mounts the UI under a prefix.
    base: './',
    server: {
        port: 4500,
        // THE PORT IS STRICT: :4500 is a CONTRACT, not a preference. When it is
        // busy, Vite's default is to fall forward to the next free port (4501,
        // 4502, ...). That breaks this app in a way that is worse than a startup
        // error: `isChatOwnOrigin` (src/api/chat-root.ts) only treats :4500/:5182
        // as the UI's own origins, so a page served from a fall-forward port
        // stops being a same-origin chat page and the bootstrap resolves the LAN
        // default instead — silently ignoring this very proxy and dialing a
        // different machine's chat server. Fail loudly; free the port and start
        // again.
        strictPort: true,
        // THE DEV PROXY (decision 3): `/v1/harness` is the one root the UI dials,
        // so proxying it makes `yarn dev` on :4500 same-origin with the CHAT
        // server on :5182 — REST AND WEBSOCKET. `ws: true` is not optional: the
        // live deltas ride `wss?://<origin>/v1/harness/stream` with the
        // `harness.v1` subprotocol, and the standalone listener sends no CORS
        // headers at all (it is a same-origin server), so without the socket
        // upgrade path the composer would stream nothing in development.
        proxy: {
            '/v1/harness': {
                target: CHAT_DEV_TARGET,
                changeOrigin: true,
                ws: true
            }
        },
        // Never watch the server's shared writable data root: chokidar holding
        // files under temporary/harness while the harness persists a turn
        // surfaces as sporadic EPERM failures on Windows.
        watch: {
            ignored: ['**/temporary/**']
        }
    },
    // Vite's preview resolver inherits `server.strictPort` when the preview value
    // is unset (vite/src/node/preview.ts resolvePreviewOptions). Without this
    // block, making the DEV port strict above would silently make `yarn preview`
    // strict as well. Preview is not the dev-origin contract (the chat-root
    // resolver only knows :4500/:5182), so preserve its previous fall-forward
    // behavior explicitly. Port stays Vite's 4173 default and the proxy stays
    // inherited from `server.proxy`: neither changed here.
    preview: {
        strictPort: false
    },
    build: {
        outDir: 'dist'
    }
});
