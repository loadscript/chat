// Vite configuration for @loadscript/chat.
//
// TWO DEPLOYMENT SHAPES, ONE BUNDLE. In development, and when the chat server
// serves the built UI itself, the page and the API share an origin and the
// relative `/v1/harness` root just works (the proxy below is the dev arm). On a
// STATIC host (GitHub Pages and the like) there is no API on the page's origin:
// the bundle must dial the chat server's own listener, which the generic
// `@loadscript/harness` Pages chain does not know (it targets the gateway's
// port-5000 mount). `src/api/seed-static-api-root.ts` therefore seeds the LAN
// chat root BEFORE the harness client resolves its root; the settings surface
// can override it at runtime. An explicit `VITE_HARNESS_API` still wins because
// the seeding step never overwrites a compiled root.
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

// The dev proxy target: the chat server this UI talks to
// (`yarn workspace @underload/chat start`, default port 5181). Kept in sync
// with DEFAULT_HOST/DEFAULT_PORT in @underload/chat's server config, and
// overridable through HARNESS_DEV_TARGET for a developer who runs the server
// elsewhere.
const DEV_API_TARGET = process.env.HARNESS_DEV_TARGET ?? 'http://127.0.0.1:5181';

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
        // THE DEV PROXY (decision 3): `/v1/harness` is the one root the UI dials,
        // so proxying it makes `yarn dev` on :4500 same-origin with the chat
        // server on :5181 — REST AND WEBSOCKET. `ws: true` is not optional: the
        // live deltas ride `wss?://<origin>/v1/harness/stream` with the
        // `harness.v1` subprotocol, and the standalone harness listener sends no
        // CORS headers at all (it is a same-origin server), so without the socket
        // upgrade path the composer would stream nothing in development.
        proxy: {
            '/v1/harness': {
                target: DEV_API_TARGET,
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
    build: {
        outDir: 'dist'
    }
});
