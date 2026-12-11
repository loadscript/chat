// The Chat-owned API root (S-T4): constants, normalization, storage and the
// chat-only resolution precedence.
//
// These are pure-unit assertions: `resolveChatApiRoot` reads `globalThis.location`
// and `import.meta.env`, so every case stubs the page it describes and the exact
// returned string is asserted. The BOOTSTRAP/transport half (what
// `@loadscript/harness` actually dials after the pin) lives in
// chat-root-bootstrap.test.ts / chat-root-transport.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    CHAT_API_PATH,
    CHAT_API_ROOT_QUERY_PARAM,
    CHAT_API_ROOT_STORAGE_KEY,
    CHAT_DEV_SERVER_PORT,
    CHAT_SERVER_PORT,
    DEFAULT_CHAT_API_ROOT,
    chatApiRootStored,
    clearChatApiRootSetting,
    isChatOwnOrigin,
    normalizeChatApiRoot,
    resolveChatApiRoot,
    saveChatApiRootSetting
} from './chat-root';

// The generic key this module must never touch. Spelled literally (not imported
// from @loadscript/harness) so the test itself stays independent of that package's
// root ladder.
const GENERIC_API_ROOT_KEY = 'underload-harness-app:api-root';

const DEFAULT_ORIGIN = 'http://localhost:4500';

type LocationStub = {
    protocol: string;
    hostname: string;
    host: string;
    origin: string;
    href: string;
    search: string;
    port: string;
};

// Stub the page the resolver reads. `globalThis.location` is what both this
// module and the harness client consult; jsdom's own window.location is left alone.
const stubLocation = (overrides: Partial<LocationStub> = {}): LocationStub => {
    const url = new URL(overrides.href ?? `${DEFAULT_ORIGIN}/`);
    const location: LocationStub = {
        protocol: url.protocol,
        hostname: url.hostname,
        host: url.host,
        origin: url.origin,
        href: url.href,
        search: url.search,
        port: url.port,
        ...overrides
    };

    vi.stubGlobal('location', location);

    return location;
};

// A page served by the chat dev server, with an optional query string.
const pageOn = (origin: string, search = ''): void => {
    const url = new URL(`${origin}/${search}`);

    stubLocation({
        protocol: url.protocol,
        hostname: url.hostname,
        host: url.host,
        origin: url.origin,
        href: url.href,
        search,
        port: url.port
    });
};

beforeEach(() => {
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
});

describe('the Chat root constants', () => {
    it('names only chat-owned keys, ports and the LAN 5182 default', () => {
        expect(CHAT_API_ROOT_STORAGE_KEY).toBe('chat-assistant:api-root');
        expect(CHAT_API_ROOT_STORAGE_KEY).not.toBe(GENERIC_API_ROOT_KEY);
        expect(CHAT_API_ROOT_QUERY_PARAM).toBe('chatApiRoot');
        expect(CHAT_API_PATH).toBe('/v1/harness');
        expect(CHAT_DEV_SERVER_PORT).toBe('4500');
        expect(CHAT_SERVER_PORT).toBe('5182');
        expect(DEFAULT_CHAT_API_ROOT).toBe('http://192.168.50.109:5182/v1/harness');
    });
});

describe('normalizeChatApiRoot', () => {
    it('strips every trailing slash from an absolute root and canonicalizes it', () => {
        expect(normalizeChatApiRoot('http://Chat.LAN:5182/v1/harness///')).toBe(
            'http://chat.lan:5182/v1/harness'
        );
        expect(normalizeChatApiRoot(' https://chat.example.test/custom/ ')).toBe(
            'https://chat.example.test/custom'
        );
        // Origin-only roots keep the origin (the empty pathname is not appended).
        expect(normalizeChatApiRoot('http://chat.lan:5182')).toBe('http://chat.lan:5182');
    });

    it('accepts a single-slash rooted path and strips its trailing slash', () => {
        expect(normalizeChatApiRoot('/v1/harness/')).toBe('/v1/harness');
        expect(normalizeChatApiRoot(' /chat/v1/harness ')).toBe('/chat/v1/harness');
    });

    it('returns the fallback for a blank value (and a caller can make blank invalid)', () => {
        expect(normalizeChatApiRoot('')).toBe(DEFAULT_CHAT_API_ROOT);
        expect(normalizeChatApiRoot(null)).toBe(DEFAULT_CHAT_API_ROOT);
        expect(normalizeChatApiRoot('   ')).toBe(DEFAULT_CHAT_API_ROOT);
        expect(normalizeChatApiRoot('', '')).toBe('');
    });

    it('refuses non-http schemes, credentials, queries, fragments and ambiguous paths', () => {
        expect(() => normalizeChatApiRoot('ftp://chat.lan/v1/harness')).toThrow('http(s)');
        expect(() => normalizeChatApiRoot('http://user:pass@chat.lan/v1/harness')).toThrow(
            'credentials'
        );
        expect(() => normalizeChatApiRoot('http://chat.lan/v1/harness?x=1')).toThrow('query string');
        expect(() => normalizeChatApiRoot('http://chat.lan/v1/harness#x')).toThrow('fragment');
        expect(() => normalizeChatApiRoot('chat.lan/v1/harness')).toThrow('single "/"');
        expect(() => normalizeChatApiRoot('//chat.lan/v1/harness')).toThrow('single "/"');
        expect(() => normalizeChatApiRoot('/v1\\harness')).toThrow('backslashes');
        expect(() => normalizeChatApiRoot('/v1/harness?x=1')).toThrow('query string');
    });
});

describe('the Chat root storage', () => {
    it('writes the CHAT key in normalized form and leaves the generic key untouched', () => {
        window.localStorage.setItem(GENERIC_API_ROOT_KEY, 'http://generic.test:5181/v1/harness');

        expect(saveChatApiRootSetting('http://chat.lan:5182/v1/harness/')).toBe(
            'http://chat.lan:5182/v1/harness'
        );
        expect(window.localStorage.getItem(CHAT_API_ROOT_STORAGE_KEY)).toBe(
            'http://chat.lan:5182/v1/harness'
        );
        expect(chatApiRootStored()).toBe('http://chat.lan:5182/v1/harness');
        expect(window.localStorage.getItem(GENERIC_API_ROOT_KEY)).toBe(
            'http://generic.test:5181/v1/harness'
        );
    });

    it('clears only the CHAT key', () => {
        window.localStorage.setItem(CHAT_API_ROOT_STORAGE_KEY, '/v1/harness');
        window.localStorage.setItem(GENERIC_API_ROOT_KEY, 'http://generic.test:5181/v1/harness');

        expect(saveChatApiRootSetting('')).toBeUndefined();
        expect(window.localStorage.getItem(CHAT_API_ROOT_STORAGE_KEY)).toBeNull();
        expect(chatApiRootStored()).toBeUndefined();
        expect(window.localStorage.getItem(GENERIC_API_ROOT_KEY)).toBe(
            'http://generic.test:5181/v1/harness'
        );
    });

    it('clearChatApiRootSetting is the documented Reset path', () => {
        saveChatApiRootSetting('https://chat.example.test/v1/harness');

        clearChatApiRootSetting();

        expect(chatApiRootStored()).toBeUndefined();
    });

    it('rejects an invalid root without disturbing the value already saved', () => {
        saveChatApiRootSetting('/v1/harness');

        expect(() => saveChatApiRootSetting('ftp://chat.lan/v1/harness')).toThrow('http(s)');
        expect(chatApiRootStored()).toBe('/v1/harness');
        // "/" is syntactically valid but normalizes away: it is refused rather
        // than stored as an automatic-looking blank.
        expect(() => saveChatApiRootSetting('/')).toThrow('just "/"');
        expect(chatApiRootStored()).toBe('/v1/harness');
    });
});

describe('the Chat root precedence', () => {
    it('uses the LAN 5182 default on a foreign/static page while ignoring every generic source', () => {
        pageOn('https://static.example.test', '?apiRoot=http%3A%2F%2Fgeneric.test%3A5000%2Fv1%2Fharness');
        window.localStorage.setItem(GENERIC_API_ROOT_KEY, 'http://generic.test:5181/v1/harness');
        vi.stubEnv('VITE_HARNESS_API', 'http://generic.test:5000/v1/harness');
        (globalThis as { __HARNESS_CONFIG__?: unknown }).__HARNESS_CONFIG__ = {
            apiRoot: 'http://generic.test:5000/v1/harness'
        };
        const meta = document.createElement('meta');
        meta.name = 'harness-api-root';
        meta.content = 'http://generic.test:5000/v1/harness';
        document.head.append(meta);

        expect(resolveChatApiRoot()).toBe(DEFAULT_CHAT_API_ROOT);
        // Ignored is not deleted: the generic browser value stays as it was.
        expect(window.localStorage.getItem(GENERIC_API_ROOT_KEY)).toBe(
            'http://generic.test:5181/v1/harness'
        );
    });

    it('honors ?chatApiRoot= above the saved value and the compiled env', () => {
        pageOn(
            'https://static.example.test',
            '?chatApiRoot=http%3A%2F%2Fquery.test%3A5182%2Fv1%2Fharness'
        );
        window.localStorage.setItem(CHAT_API_ROOT_STORAGE_KEY, 'http://saved.test:5182/v1/harness');
        vi.stubEnv('VITE_CHAT_API', 'http://env.test:5182/v1/harness');

        expect(resolveChatApiRoot()).toBe('http://query.test:5182/v1/harness');
    });

    it('honors the saved CHAT key above VITE_CHAT_API', () => {
        pageOn('https://static.example.test');
        window.localStorage.setItem(CHAT_API_ROOT_STORAGE_KEY, 'http://saved.test:5182/v1/harness');
        vi.stubEnv('VITE_CHAT_API', 'http://env.test:5182/v1/harness');

        expect(resolveChatApiRoot()).toBe('http://saved.test:5182/v1/harness');
    });

    it('honors VITE_CHAT_API above the own-origin relative root', () => {
        pageOn('http://localhost:4500');
        vi.stubEnv('VITE_CHAT_API', 'https://built.example.test/v1/harness');

        expect(resolveChatApiRoot()).toBe('https://built.example.test/v1/harness');
    });

    it('falls through an invalid chat query to the saved value (never to a generic source)', () => {
        pageOn(
            'https://static.example.test',
            '?chatApiRoot=ftp%3A%2F%2Fbad.test%2F&apiRoot=http%3A%2F%2Fgeneric.test%3A5000%2Fv1%2Fharness'
        );
        window.localStorage.setItem(CHAT_API_ROOT_STORAGE_KEY, 'http://saved.test:5182/v1/harness');

        expect(resolveChatApiRoot()).toBe('http://saved.test:5182/v1/harness');
    });

    it('uses the relative /v1/harness on the chat dev server (:4500)', () => {
        pageOn('http://localhost:4500');

        expect(resolveChatApiRoot()).toBe('/v1/harness');
    });

    it('uses the relative /v1/harness on the chat listener (:5182)', () => {
        pageOn('http://192.168.50.109:5182');

        expect(resolveChatApiRoot()).toBe('/v1/harness');
    });

    it('uses the LAN 5182 default on custom-domain and generic-port pages', () => {
        for (const origin of [
            'https://chat.example.test',
            'https://underloadjs.github.io',
            'http://localhost:3000',
            'http://localhost:5000',
            'http://localhost:5181',
            'http://localhost:8899'
        ]) {
            pageOn(origin);
            expect(resolveChatApiRoot()).toBe(DEFAULT_CHAT_API_ROOT);
        }
    });

    it('classifies only the two chat-owned ports as same-origin', () => {
        expect(isChatOwnOrigin('4500')).toBe(true);
        expect(isChatOwnOrigin('5182')).toBe(true);
        expect(isChatOwnOrigin('')).toBe(false);
        expect(isChatOwnOrigin('3000')).toBe(false);
        expect(isChatOwnOrigin('5181')).toBe(false);
        // The no-argument read is the current page's port ('' on a default-port
        // static host), which is not a chat-owned origin.
        pageOn('https://static.example.test');
        expect(isChatOwnOrigin()).toBe(false);
    });
});
