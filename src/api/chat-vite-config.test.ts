// The Chat dev proxy: `/v1/harness` (REST + WebSocket) must target the CHAT
// listener on 127.0.0.1:5182 — never the generic harness server on 5181 and never
// a generic HARNESS_DEV_TARGET/VITE_HARNESS_API value.
//
// The REAL vite.config.ts is loaded through Vite's own config loader, the same
// path `yarn dev` takes, so this asserts what the dev command actually resolves.
import { join } from 'node:path';
import { resolveConfig } from 'vite';
import { describe, expect, it } from 'vitest';
import { CHAT_SERVER_PORT, DEFAULT_CHAT_API_ROOT } from './chat-root';

describe('the Chat dev proxy', () => {
    it('proxies /v1/harness REST and WS to the chat listener on 5182', async () => {
        const configFile = join(import.meta.dirname, '../../vite.config.ts');
        const resolved = await resolveConfig({ configFile, logLevel: 'silent' }, 'serve');

        // The UI itself stays on its own dev port, and the port is STRICT: a busy
        // :4500 must fail instead of falling forward to a port that is not one of
        // the chat root's own origins (src/api/chat-root.ts would then resolve the
        // LAN default and ignore the proxy below).
        expect(resolved.server.port).toBe(4500);
        expect(resolved.server.strictPort).toBe(true);
        // The proxy target is the chat server's loopback listener, explicit port.
        expect(resolved.server.proxy?.['/v1/harness']).toMatchObject({
            target: 'http://127.0.0.1:5182',
            changeOrigin: true,
            ws: true
        });

        // The browser default and the dev proxy name the SAME chat port: 5182,
        // not the generic standalone harness on 5181.
        expect(CHAT_SERVER_PORT).toBe('5182');
        expect(new URL(DEFAULT_CHAT_API_ROOT).port).toBe('5182');
        expect(new URL(DEFAULT_CHAT_API_ROOT).pathname).toBe('/v1/harness');
    }, 30_000);

    it('keeps preview on its previous fall-forward behavior', async () => {
        // Vite's preview resolver inherits `server.strictPort` unless preview pins
        // its own value, so the dev-strict change above must not silently make
        // `yarn preview` strict too. Port 4173 and the inherited proxy are the
        // pre-existing preview contract.
        const configFile = join(import.meta.dirname, '../../vite.config.ts');
        const resolved = await resolveConfig(
            { configFile, logLevel: 'silent' },
            'serve',
            'production',
            'production',
            true
        );

        expect(resolved.preview.port).toBe(4173);
        expect(resolved.preview.strictPort).toBe(false);
        expect(resolved.preview.proxy?.['/v1/harness']).toMatchObject({
            target: 'http://127.0.0.1:5182',
            changeOrigin: true,
            ws: true
        });
    }, 30_000);
});
