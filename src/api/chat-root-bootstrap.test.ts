// The Chat root bootstrap (S-T4): resolve once and PIN the harness transport
// before any request, in every page environment.
//
// Each case gets a FRESH module graph (`vi.resetModules()`) with a stubbed
// `location`, because both the harness client's generic module-load resolution
// and the chat bootstrap's pin are one-time side effects. The assertions read the
// harness package's own live bindings (`API_ROOT`, `apiUrl`, `streamSocketUrl`,
// `apiRootCandidates`, `ensureApiRoot`) — that is the actual transport, not a
// second copy of the resolver.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    CHAT_API_ROOT_STORAGE_KEY,
    DEFAULT_CHAT_API_ROOT
} from './chat-root';

const GENERIC_API_ROOT_KEY = 'underload-harness-app:api-root';
const DEFAULT_ORIGIN = 'http://localhost:3000';

type LocationStub = {
    protocol: string;
    hostname: string;
    host: string;
    origin: string;
    href: string;
    search: string;
    port: string;
};

// The page the fresh module graph will boot in.
const pageOn = (origin: string, options: { search?: string; pathname?: string } = {}): LocationStub => {
    const search = options.search ?? '';
    const url = new URL(`${origin}${options.pathname ?? '/'}${search}`);
    const location: LocationStub = {
        protocol: url.protocol,
        hostname: url.hostname,
        host: url.host,
        origin: url.origin,
        href: url.href,
        search,
        port: url.port
    };

    vi.stubGlobal('location', location);

    return location;
};

// Load the generic client first (as a host may), then the chat wrapper: the
// wrapper's first import is the bootstrap, which pins the SAME harness module
// instance before any request is made.
const boot = async () => {
    const harness = await import('@loadscript/harness');
    const chat = await import('./harness');
    const bootstrap = await import('./chat-root-bootstrap');

    return { harness, chat, bootstrap };
};

beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
    vi.unstubAllEnvs();
    delete (globalThis as { __HARNESS_CONFIG__?: unknown }).__HARNESS_CONFIG__;
    document.head.querySelector('meta[name="harness-api-root"]')?.remove();
    pageOn(DEFAULT_ORIGIN);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete (globalThis as { __HARNESS_CONFIG__?: unknown }).__HARNESS_CONFIG__;
    document.head.querySelector('meta[name="harness-api-root"]')?.remove();
    vi.restoreAllMocks();
});

describe('the pinned chat transport on a foreign page', () => {
    it('pins the LAN 5182 root for REST, SSE and the WebSocket', async () => {
        pageOn('https://static.example.test', { search: '?apiRoot=http%3A%2F%2Fgeneric.test%3A5000%2Fv1%2Fharness' });

        const { harness, chat, bootstrap } = await boot();

        expect(chat.harnessApiRoot()).toBe(DEFAULT_CHAT_API_ROOT);
        expect(bootstrap.pinnedChatApiRoot()).toBe(DEFAULT_CHAT_API_ROOT);
        expect(harness.API_ROOT).toBe(DEFAULT_CHAT_API_ROOT);
        expect(harness.apiUrl('/v1/harness/sessions')).toBe(
            'http://192.168.50.109:5182/v1/harness/sessions'
        );
        expect(chat.harnessApiUrl('/v1/harness/sessions')).toBe(
            'http://192.168.50.109:5182/v1/harness/sessions'
        );
        // The live stream the provider opens (`services/provider.ts` passes this
        // exact value as `socketUrl`).
        expect(harness.streamSocketUrl()).toBe(
            'ws://192.168.50.109:5182/v1/harness/stream'
        );
        expect(chat.streamSocketUrl()).toBe('ws://192.168.50.109:5182/v1/harness/stream');
    });

    it('clears the generic :5000 probe chain so ensureApiRoot never dials it', async () => {
        // A Pages host is where the generic client WOULD arm its local/LAN :5000
        // candidate chain.
        pageOn('https://underloadjs.github.io', { pathname: '/chat/' });
        const fetchDouble = vi.fn(async () => {
            throw new Error('the chat bootstrap must not probe anything');
        });
        vi.stubGlobal('fetch', fetchDouble);

        const { harness } = await boot();

        expect(harness.API_ROOT).toBe(DEFAULT_CHAT_API_ROOT);
        expect(harness.apiRootCandidates()).toEqual([]);
        await expect(harness.ensureApiRoot()).resolves.toBe(DEFAULT_CHAT_API_ROOT);
        expect(fetchDouble).not.toHaveBeenCalled();
    });
});

describe('the pinned chat transport on the chat-owned origins', () => {
    it('keeps the relative /v1/harness root on the dev server (:4500)', async () => {
        pageOn('http://localhost:4500');

        const { harness } = await boot();

        expect(harness.API_ROOT).toBe('/v1/harness');
        expect(harness.apiUrl('/v1/harness/sessions')).toBe('/v1/harness/sessions');
        expect(harness.streamSocketUrl()).toBe('ws://localhost:4500/v1/harness/stream');
    });

    it('keeps the relative /v1/harness root on the chat listener (:5182)', async () => {
        pageOn('http://192.168.50.109:5182');

        const { harness } = await boot();

        expect(harness.API_ROOT).toBe('/v1/harness');
        expect(harness.streamSocketUrl()).toBe('ws://192.168.50.109:5182/v1/harness/stream');
    });
});

describe('the chat source precedence before the pin', () => {
    it('pins ?chatApiRoot= above the saved key and VITE_CHAT_API', async () => {
        pageOn('https://static.example.test', {
            search: '?chatApiRoot=http%3A%2F%2Fquery.test%3A5182%2Fv1%2Fharness'
        });
        window.localStorage.setItem(CHAT_API_ROOT_STORAGE_KEY, 'http://saved.test:5182/v1/harness');
        vi.stubEnv('VITE_CHAT_API', 'http://env.test:5182/v1/harness');

        const { harness } = await boot();

        expect(harness.API_ROOT).toBe('http://query.test:5182/v1/harness');
        expect(harness.streamSocketUrl()).toBe('ws://query.test:5182/v1/harness/stream');
    });

    it('pins the saved CHAT key above VITE_CHAT_API and never touches the generic key', async () => {
        pageOn('https://static.example.test');
        window.localStorage.setItem(CHAT_API_ROOT_STORAGE_KEY, 'http://saved.test:5182/v1/harness');
        window.localStorage.setItem(GENERIC_API_ROOT_KEY, 'http://generic.test:5181/v1/harness');
        vi.stubEnv('VITE_CHAT_API', 'http://env.test:5182/v1/harness');

        const { harness } = await boot();

        expect(harness.API_ROOT).toBe('http://saved.test:5182/v1/harness');
        expect(window.localStorage.getItem(GENERIC_API_ROOT_KEY)).toBe(
            'http://generic.test:5181/v1/harness'
        );
    });

    it('pins VITE_CHAT_API above the own-origin relative root', async () => {
        pageOn('http://localhost:4500');
        vi.stubEnv('VITE_CHAT_API', 'https://built.example.test/v1/harness');

        const { harness } = await boot();

        expect(harness.API_ROOT).toBe('https://built.example.test/v1/harness');
    });

    it('ignores generic query, storage, env, injected config and meta, pinning LAN 5182', async () => {
        pageOn('https://static.example.test', {
            search: '?apiRoot=http%3A%2F%2Fgeneric.test%3A5000%2Fv1%2Fharness'
        });
        window.localStorage.setItem(GENERIC_API_ROOT_KEY, 'http://generic.test:5181/v1/harness');
        vi.stubEnv('VITE_HARNESS_API', 'http://generic.test:5000/v1/harness');
        (globalThis as { __HARNESS_CONFIG__?: unknown }).__HARNESS_CONFIG__ = {
            apiRoot: 'http://generic.test:5000/v1/harness'
        };
        const meta = document.createElement('meta');
        meta.name = 'harness-api-root';
        meta.content = 'http://generic.test:5000/v1/harness';
        document.head.append(meta);

        const { harness } = await boot();

        expect(harness.API_ROOT).toBe(DEFAULT_CHAT_API_ROOT);
        expect(harness.apiRootCandidates()).toEqual([]);
        expect(window.localStorage.getItem(GENERIC_API_ROOT_KEY)).toBe(
            'http://generic.test:5181/v1/harness'
        );
    });
});
