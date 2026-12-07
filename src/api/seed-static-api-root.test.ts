// @vitest-environment-options {"url": "https://loadscript.github.io/chat/"}
//
// The static-Pages seed: the chat UI must default to the chat server's LAN mount,
// not the generic harness chain on the gateway port 5000. The docblock puts this
// file on a Pages origin because the seed is keyed on the page host.
import { beforeEach, describe, expect, it, vi } from 'vitest';
// FIRST, exactly like src/main.tsx: the seed must run before the harness client
// resolves its API root. The named imports below are evaluated afterwards.
import './seed-static-api-root';
import { API_ROOT_STORAGE_KEY } from '@loadscript/harness';
import { DEFAULT_HARNESS_API_ROOT } from './defaults';
import { harnessApiRoot } from './harness';
import { HARNESS_API_ROOT_STORAGE_KEY, seedStaticHostApiRoot } from './seed-static-api-root';

const read = (): string | null => window.localStorage.getItem(HARNESS_API_ROOT_STORAGE_KEY);

beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, '', '/chat/');
    vi.unstubAllEnvs();
});

describe('seedStaticHostApiRoot', () => {
    it("uses the harness client's own storage key", () => {
        // The literal is duplicated in the seed module so it can run before the
        // client is imported; this is the pin that keeps the two in lockstep.
        expect(HARNESS_API_ROOT_STORAGE_KEY).toBe(API_ROOT_STORAGE_KEY);
    });

    it('resolves the harness client to the LAN default when the seed runs first', () => {
        // The import order at the top of this file mirrors src/main.tsx, so this
        // asserts the integration the bundle relies on: seed -> client resolve.
        expect(harnessApiRoot()).toBe(DEFAULT_HARNESS_API_ROOT);
    });

    it('seeds the LAN chat root on a Pages host when nothing is saved', () => {
        seedStaticHostApiRoot();

        expect(read()).toBe(DEFAULT_HARNESS_API_ROOT);
    });

    it('never overwrites a root the operator saved', () => {
        window.localStorage.setItem(HARNESS_API_ROOT_STORAGE_KEY, 'http://saved.test/v1/harness');

        seedStaticHostApiRoot();

        expect(read()).toBe('http://saved.test/v1/harness');
    });

    it('skips a page explicitly pointed at a root by ?apiRoot=', () => {
        window.history.replaceState(
            {},
            '',
            '/chat/?apiRoot=http%3A%2F%2Fquery.test%2Fv1%2Fharness'
        );

        seedStaticHostApiRoot();

        expect(read()).toBeNull();
    });

    it('skips a build compiled with an explicit VITE_HARNESS_API', () => {
        vi.stubEnv('VITE_HARNESS_API', 'http://built.test/v1/harness');

        seedStaticHostApiRoot();

        expect(read()).toBeNull();
    });
});
