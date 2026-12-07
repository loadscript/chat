// T2 — the pure preload rules: what a source contributes and where it lands.
//
// These are the exact shapes the provider payload and the persistence path depend
// on, so they are asserted as complete arrays (no per-item loops, no ranges).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../api/conversation';
import {
    PRELOAD_SOURCES_STORAGE_KEY,
    clearPreloadSource,
    forgetPreloadBindings,
    preloadBindingsOf,
    preloadBlockOf,
    preloadSourceFor,
    readPreloadSources,
    subscribePreloadSources,
    withChatPreload,
    writePreloadSource
} from './preload';

afterEach(() => {
    window.localStorage.clear();
    vi.unstubAllGlobals();
});

describe('preloadBlockOf', () => {
    it('keeps the leading system prompt and every included, nonblank visible row', () => {
        const messages: ChatMessage[] = [
            { role: 'system', content: 'Source prompt' },
            { role: 'user', content: 'Question', model: 'ignored/attribution' },
            { role: 'assistant', content: 'Answer' },
            // A MIDDLE system row is a later instruction to the source's own model:
            // it is not part of the leading prompt this block promises to inject.
            { role: 'system', content: 'Middle instruction' },
            { role: 'user', content: 'Follow-up' }
        ];

        expect(preloadBlockOf(messages)).toEqual([
            { role: 'system', content: 'Source prompt' },
            { role: 'user', content: 'Question' },
            { role: 'assistant', content: 'Answer' },
            // The later system row is visible history too: it was an instruction the
            // source's own model saw, so it travels in TRANSCRIPT ORDER (only the
            // LEADING system run is guaranteed to travel as the system prompt).
            { role: 'system', content: 'Middle instruction' },
            { role: 'user', content: 'Follow-up' }
        ]);
        // The copy is `{role, content}` only: the storage-only model attribution is
        // never part of a provider message (api/provider.ts `toProviderMessages`).
        expect(preloadBlockOf(messages)[1]).toEqual({ role: 'user', content: 'Question' });
    });

    it('drops excluded and blank rows, and a source with nothing visible yields the frozen empty block', () => {
        expect(
            preloadBlockOf([
                { role: 'system', content: '   ' },
                { role: 'user', content: 'Visible' },
                { role: 'assistant', content: '', included: false },
                { role: 'user', content: '  ' },
                { role: 'assistant', content: 'Also visible' }
            ])
        ).toEqual([
            { role: 'user', content: 'Visible' },
            { role: 'assistant', content: 'Also visible' }
        ]);

        expect(preloadBlockOf([])).toEqual([]);
        expect(preloadBlockOf([])).toBe(preloadBlockOf([]));
    });
});

describe('withChatPreload', () => {
    const block: readonly ChatMessage[] = Object.freeze([
        Object.freeze({ role: 'system', content: 'Source prompt' }),
        Object.freeze({ role: 'user', content: 'Source question' })
    ]);

    it('inserts after the target’s leading system message(s)', () => {
        const history: ChatMessage[] = [
            { role: 'system', content: 'Target prompt' },
            { role: 'system', content: 'Target extra prompt' },
            { role: 'user', content: 'Target question' }
        ];

        expect(withChatPreload(history, block)).toEqual([
            { role: 'system', content: 'Target prompt' },
            { role: 'system', content: 'Target extra prompt' },
            { role: 'system', content: 'Source prompt' },
            { role: 'user', content: 'Source question' },
            { role: 'user', content: 'Target question' }
        ]);
    });

    it('keeps an authored agent block intact when its length is given', () => {
        // [agent system, agent user example, agent assistant example] is ONE unit
        // that replaces the chat's own system turn (src/agents/index.ts:156-174).
        const history: ChatMessage[] = [
            { role: 'system', content: 'Agent prompt' },
            { role: 'user', content: 'Agent example question' },
            { role: 'assistant', content: 'Agent example answer' },
            { role: 'user', content: 'Target question' }
        ];

        expect(withChatPreload(history, block, 3)).toEqual([
            { role: 'system', content: 'Agent prompt' },
            { role: 'user', content: 'Agent example question' },
            { role: 'assistant', content: 'Agent example answer' },
            { role: 'system', content: 'Source prompt' },
            { role: 'user', content: 'Source question' },
            { role: 'user', content: 'Target question' }
        ]);
    });

    it('returns a fresh array and never mutates the input', () => {
        const history: ChatMessage[] = [{ role: 'user', content: 'Only turn' }];
        const result = withChatPreload(history, block);

        expect(result).toEqual([
            { role: 'system', content: 'Source prompt' },
            { role: 'user', content: 'Source question' },
            { role: 'user', content: 'Only turn' }
        ]);
        expect(history).toEqual([{ role: 'user', content: 'Only turn' }]);

        // A blank block is a shallow copy: the caller may keep using `history` for a
        // persistence write without the provider payload aliasing it.
        const empty = withChatPreload(history, []);
        expect(empty).toEqual(history);
        expect(empty).not.toBe(history);
    });
});

describe('the preload binding document', () => {
    it('round-trips both namespaces through the versioned key', () => {
        writePreloadSource('offline', 'conv-target', 'conv-source');
        writePreloadSource('online', 'sess-target', 'sess-source');

        expect(readPreloadSources()).toEqual({
            version: 1,
            online: { 'sess-target': 'sess-source' },
            offline: { 'conv-target': 'conv-source' }
        });
        expect(window.localStorage.getItem(PRELOAD_SOURCES_STORAGE_KEY)).toBe(
            JSON.stringify({
                version: 1,
                online: { 'sess-target': 'sess-source' },
                offline: { 'conv-target': 'conv-source' }
            })
        );
        expect(preloadSourceFor('offline', 'conv-target')).toBe('conv-source');
        expect(preloadSourceFor('online', 'conv-target')).toBe('');
        expect(preloadBindingsOf('offline')).toEqual({
            'conv-target': { sourceId: 'conv-source' }
        });
    });

    it('clears one target without touching the other namespace', () => {
        writePreloadSource('offline', 'conv-target', 'conv-source');
        writePreloadSource('online', 'conv-target', 'sess-source');

        clearPreloadSource('offline', 'conv-target');

        expect(readPreloadSources()).toEqual({
            version: 1,
            online: { 'conv-target': 'sess-source' },
            offline: {}
        });
        // A clear for an absent target is a silent no-op (no notification).
        const listener = vi.fn();
        const off = subscribePreloadSources(listener);
        clearPreloadSource('offline', 'conv-target');
        off();
        expect(listener).not.toHaveBeenCalled();
    });

    it('forgets a deleted id in both directions', () => {
        writePreloadSource('offline', 'conv-a', 'conv-b');
        writePreloadSource('offline', 'conv-c', 'conv-b');
        writePreloadSource('offline', 'conv-b', 'conv-a');

        forgetPreloadBindings('offline', 'conv-b');

        expect(readPreloadSources().offline).toEqual({});
        // Scoped to the namespace that deleted the record.
        writePreloadSource('online', 'sess-a', 'sess-b');
        forgetPreloadBindings('offline', 'sess-b');
        expect(readPreloadSources().online).toEqual({ 'sess-a': 'sess-b' });
    });

    it('notifies subscribers on every real write', () => {
        const listener = vi.fn();
        const off = subscribePreloadSources(listener);

        writePreloadSource('offline', 'conv-target', 'conv-source');
        expect(listener).toHaveBeenCalledTimes(1);

        clearPreloadSource('offline', 'conv-target');
        expect(listener).toHaveBeenCalledTimes(2);

        off();
        writePreloadSource('offline', 'conv-target', 'conv-source');
        expect(listener).toHaveBeenCalledTimes(2);
    });

    it('degrades corrupt documents to an empty snapshot and rethrows a failed write', () => {
        window.localStorage.setItem(PRELOAD_SOURCES_STORAGE_KEY, 'not json');
        expect(readPreloadSources()).toEqual({ version: 1, online: {}, offline: {} });

        const setItem = vi
            .spyOn(Storage.prototype, 'setItem')
            .mockImplementation(() => {
                throw new Error('QuotaExceededError');
            });

        expect(() => writePreloadSource('offline', 'conv-target', 'conv-source')).toThrow(
            'QuotaExceededError'
        );
        setItem.mockRestore();
    });
});
