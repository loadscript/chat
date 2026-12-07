// T2 — the hidden preload source: commands, feed, hydration and cleanup.
//
// WHAT IS PINNED HERE (the contract the UI worker builds against):
//   - arm needs an OPEN conversation; cancel disarms and KEEPS the binding;
//   - set refuses self, a missing source, a stale target and an overlapping
//     mutation, writes ONLINE `source_id` before publishing state, disarms and
//     never navigates (the active id + transcript are untouched);
//   - clear works with a deleted source and resets ONLINE with
//     `{ source_id: null }`;
//   - hydration paints a fresh browser's badge (server or local document), drops a
//     stale async result, and classifies an older server as `unsupported`;
//   - delete removes local bindings in both directions.
//
// Only the network is a double (./harness.ts); the plugin, the storage document and
// the real composition run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Dashboard } from '@rightless/dashboards';
import {
    CHAT_CELLS_SERVICE,
    CHAT_ERROR_STATE,
    CHAT_MESSAGE_REGENERATE_COMMAND,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_PRELOAD_ARM_COMMAND,
    CHAT_PRELOAD_CANCEL_COMMAND,
    CHAT_PRELOAD_CLEAR_COMMAND,
    CHAT_PRELOAD_SERVICE,
    CHAT_PRELOAD_SET_COMMAND,
    CHAT_RUNTIME_SERVICE,
    CHAT_SESSION_DELETE_COMMAND,
    CHAT_SESSION_SELECT_COMMAND,
    type ChatCells,
    type ChatPreloadFeed
} from '../contract';
import type { ChatRuntime } from '../runtime';
import {
    PRELOAD_ARM_NO_SESSION_MESSAGE,
    PRELOAD_BUSY_MESSAGE,
    PRELOAD_SELF_MESSAGE,
    PRELOAD_SOURCE_MISSING_MESSAGE,
    PRELOAD_SOURCE_REQUIRED_MESSAGE,
    PRELOAD_STALE_TARGET_MESSAGE,
    PRELOAD_STORAGE_FAILED_MESSAGE,
    PRELOAD_UNSUPPORTED_MESSAGE,
    PRELOAD_SOURCES_STORAGE_KEY
} from '../preload';
import {
    deleteLocalConversation,
    upsertLocalConversation
} from '../../api/offline';
import {
    TEST_HARNESS_ROOT,
    TEST_PROVIDER_URL,
    createTestChat,
    installHarness,
    readPreloadBindings,
    recordFixture,
    resetStorage,
    seedModel,
    seedPreloadBindings,
    seedSettings,
    seedTrackedIds,
    type HarnessTransport,
    type HarnessTransportOptions
} from './harness';

const PLUGIN_ROW = `${TEST_HARNESS_ROOT}/sessions/conv-target/plugins/chat-preload`;

const TARGET = recordFixture('conv-target', {
    title: 'Target',
    model: 'alpha/flash',
    messages: [
        { role: 'user', content: 'Target question' },
        { role: 'assistant', content: 'Target answer' }
    ]
});

const SOURCE = recordFixture('conv-source', {
    title: 'Source',
    model: 'alpha/flash',
    messages: [
        { role: 'system', content: 'Source prompt' },
        { role: 'user', content: 'Source question' },
        { role: 'assistant', content: 'Source answer' }
    ]
});

const OTHER = recordFixture('conv-other', {
    title: 'Other',
    model: 'alpha/flash',
    messages: [{ role: 'user', content: 'Other question' }]
});

type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
};

const deferred = <T>(): Deferred<T> => {
    let resolve: (value: T) => void = () => undefined;
    let reject: (reason?: unknown) => void = () => undefined;
    const promise = new Promise<T>((settle, fail) => {
        resolve = settle;
        reject = fail;
    });
    return { promise, resolve, reject };
};

type OnlineOptions = HarnessTransportOptions;

describe('chat preload — offline commands', () => {
    let instance: Dashboard | null = null;
    let transport: HarnessTransport | null = null;

    beforeEach(() => {
        resetStorage();
        seedSettings('offline', TEST_PROVIDER_URL);
        seedModel('alpha/flash');
        upsertLocalConversation(TARGET);
        upsertLocalConversation(SOURCE);
        upsertLocalConversation(OTHER);
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        transport = null;
        vi.unstubAllGlobals();
    });

    const openChat = async (): Promise<{
        instance: Dashboard;
        cells: ChatCells;
        feed: ChatPreloadFeed;
    }> => {
        transport = installHarness({ records: [] });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => {
            expect(cells.model.get()).toBe('alpha/flash');
        });
        return {
            instance,
            cells,
            feed: instance.service<ChatPreloadFeed>(CHAT_PRELOAD_SERVICE)
        };
    };

    const select = (target: Dashboard, id: string) =>
        target.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, id);

    const set = (target: Dashboard, targetId: string, sourceId: string) =>
        target.execute<{ targetId: string; sourceId: string }, Promise<boolean>>(
            CHAT_PRELOAD_SET_COMMAND,
            { targetId, sourceId }
        );

    const clear = (target: Dashboard, targetId: string) =>
        target.execute<{ targetId: string }, Promise<boolean>>(CHAT_PRELOAD_CLEAR_COMMAND, {
            targetId
        });

    it('arms only an open conversation; cancel disarms and keeps the binding', async () => {
        const chat = await openChat();

        // The null surface has no record to bind: refused with the exact sentence.
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(false);
        expect(chat.cells.error.get()).toBe(PRELOAD_ARM_NO_SESSION_MESSAGE);
        expect(chat.feed.get().armedTargetId).toBeNull();

        await select(chat.instance, 'conv-target');
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);
        expect(chat.feed.get()).toEqual({
            bindings: {},
            armedTargetId: 'conv-target',
            support: 'supported',
            hydratingTargetId: null,
            applyingTargetId: null,
            applyingPhase: 'idle'
        });

        // Cancel is silent (no error) and does not write or clear anything.
        chat.instance.execute<void, void>(CHAT_PRELOAD_CANCEL_COMMAND);
        expect(chat.feed.get().armedTargetId).toBeNull();
        expect(chat.cells.error.get()).toBe('');
        expect(readPreloadBindings()?.offline ?? {}).toEqual({});
    });

    it('binds a source, persists it locally and never navigates or edits a transcript', async () => {
        const chat = await openChat();
        await select(chat.instance, 'conv-target');
        const before = chat.cells.transcript.get();
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);

        await expect(set(chat.instance, 'conv-target', 'conv-source')).resolves.toBe(true);

        expect(chat.feed.get()).toEqual({
            bindings: { 'conv-target': { sourceId: 'conv-source' } },
            armedTargetId: null,
            support: 'supported',
            hydratingTargetId: null,
            applyingTargetId: null,
            applyingPhase: 'idle'
        });
        // LOCAL STORAGE IS THE OFFLINE AUTHORITY: the versioned document, both maps.
        expect(readPreloadBindings()).toEqual({
            version: 1,
            online: {},
            offline: { 'conv-target': 'conv-source' }
        });
        // The selection did not move and neither transcript changed.
        expect(chat.cells.activeSessionId.get()).toBe('conv-target');
        expect(chat.cells.transcript.get()).toEqual(before);
        expect(chat.cells.error.get()).toBe('');
        expect(transport!.preloadValueOf('conv-target')).toBeNull();
    });

    it('refuses a self binding, a missing source, a stale target and a blank source', async () => {
        const chat = await openChat();
        await select(chat.instance, 'conv-target');

        await expect(set(chat.instance, 'conv-target', 'conv-target')).resolves.toBe(false);
        expect(chat.cells.error.get()).toBe(PRELOAD_SELF_MESSAGE);

        await expect(set(chat.instance, 'conv-target', 'conv-gone')).resolves.toBe(false);
        expect(chat.cells.error.get()).toBe(PRELOAD_SOURCE_MISSING_MESSAGE);

        // The armed target is the OPEN one; naming another conversation is stale.
        await expect(set(chat.instance, 'conv-other', 'conv-source')).resolves.toBe(false);
        expect(chat.cells.error.get()).toBe(PRELOAD_STALE_TARGET_MESSAGE);

        await expect(set(chat.instance, 'conv-target', '  ')).resolves.toBe(false);
        expect(chat.cells.error.get()).toBe(PRELOAD_SOURCE_REQUIRED_MESSAGE);

        // Nothing was written by any refusal.
        expect(readPreloadBindings()?.offline ?? {}).toEqual({});
        expect(chat.feed.get().bindings).toEqual({});
    });

    it('refuses an overlapping mutation instead of racing two writes', async () => {
        const chat = await openChat();
        await select(chat.instance, 'conv-target');

        // Both start in the same tick: the first owns the mutation before its first
        // await, so the second is refused with the busy sentence.
        const first = set(chat.instance, 'conv-target', 'conv-source');
        const second = set(chat.instance, 'conv-target', 'conv-other');

        await expect(first).resolves.toBe(true);
        await expect(second).resolves.toBe(false);
        expect(chat.cells.error.get()).toBe(PRELOAD_BUSY_MESSAGE);
        expect(readPreloadBindings()?.offline).toEqual({ 'conv-target': 'conv-source' });
    });

    it('clears a binding, including after the source conversation was deleted', async () => {
        const chat = await openChat();
        await select(chat.instance, 'conv-target');
        await set(chat.instance, 'conv-target', 'conv-source');

        // Delete the SOURCE out of band, then clear: clear never reads the source.
        await deleteLocalConversation('conv-source');
        await expect(clear(chat.instance, 'conv-target')).resolves.toBe(true);

        expect(chat.feed.get().bindings).toEqual({});
        expect(readPreloadBindings()?.offline).toEqual({});
        expect(chat.cells.error.get()).toBe('');
    });

    it('fails an offline set clearly when the durable write cannot land', async () => {
        const chat = await openChat();
        await select(chat.instance, 'conv-target');
        // A quota/blocked profile: the read still works, the write cannot land.
        const spy = vi
            .spyOn(Storage.prototype, 'setItem')
            .mockImplementation(() => {
                throw new Error('quota');
            });
        try {
            await expect(set(chat.instance, 'conv-target', 'conv-source')).resolves.toBe(false);
        } finally {
            spy.mockRestore();
        }

        // The failure is explicit and the feed never claims a binding that would
        // not survive a reload (F3).
        expect(chat.cells.error.get()).toBe(PRELOAD_STORAGE_FAILED_MESSAGE);
        expect(chat.feed.get().bindings).toEqual({});
        expect(readPreloadBindings()?.offline ?? {}).toEqual({});
        expect(chat.cells.status.get()).toBe('idle');
    });

    it('delete removes local bindings in both directions', async () => {
        const chat = await openChat();
        await select(chat.instance, 'conv-target');
        await set(chat.instance, 'conv-target', 'conv-source');

        // Deleting the SOURCE removes the target's binding.
        await chat.instance.execute<string, Promise<void>>(
            CHAT_SESSION_DELETE_COMMAND,
            'conv-source'
        );
        expect(readPreloadBindings()?.offline).toEqual({});
        expect(chat.feed.get().bindings).toEqual({});

        // Deleting the TARGET removes its own binding too.
        await select(chat.instance, 'conv-target');
        await set(chat.instance, 'conv-target', 'conv-other');
        expect(readPreloadBindings()?.offline).toEqual({ 'conv-target': 'conv-other' });

        await chat.instance.execute<string, Promise<void>>(
            CHAT_SESSION_DELETE_COMMAND,
            'conv-target'
        );
        expect(readPreloadBindings()?.offline).toEqual({});
        expect(chat.feed.get().bindings).toEqual({});
        expect(chat.cells.activeSessionId.get()).toBeNull();
    });
});

describe('chat preload — offline hydration and storage tolerance', () => {
    let instance: Dashboard | null = null;

    beforeEach(() => {
        resetStorage();
        seedSettings('offline', TEST_PROVIDER_URL);
        seedModel('alpha/flash');
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        vi.unstubAllGlobals();
    });

    const open = async (): Promise<{ cells: ChatCells; feed: ChatPreloadFeed }> => {
        installHarness({ records: [] });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => {
            expect(cells.model.get()).toBe('alpha/flash');
        });
        return { cells, feed: instance.service<ChatPreloadFeed>(CHAT_PRELOAD_SERVICE) };
    };

    it('hydrates the badge from the local document at setup, before any selection', async () => {
        seedPreloadBindings({ offline: { 'conv-target': 'conv-source' } });
        const chat = await open();

        expect(chat.feed.get()).toEqual({
            bindings: { 'conv-target': { sourceId: 'conv-source' } },
            armedTargetId: null,
            support: 'supported',
            hydratingTargetId: null,
            applyingTargetId: null,
            applyingPhase: 'idle'
        });
    });

    it('publishes only the ACTIVE namespace when the mode flips', async () => {
        seedPreloadBindings({
            offline: { 'conv-target': 'conv-source' },
            online: { 'sess-target': 'sess-source' }
        });
        const chat = await open();
        expect(Object.keys(chat.feed.get().bindings)).toEqual(['conv-target']);

        chat.cells.mode.set('online');
        await vi.waitFor(() => {
            expect(Object.keys(chat.feed.get().bindings)).toEqual(['sess-target']);
        });

        chat.cells.mode.set('offline');
        await vi.waitFor(() => {
            expect(Object.keys(chat.feed.get().bindings)).toEqual(['conv-target']);
        });
    });

    it('tolerates corrupt JSON, a future version and malformed entries', async () => {
        window.localStorage.setItem(PRELOAD_SOURCES_STORAGE_KEY, '{ not json');
        const first = await open();
        expect(first.feed.get().bindings).toEqual({});

        window.localStorage.setItem(
            PRELOAD_SOURCES_STORAGE_KEY,
            JSON.stringify({ version: 99, offline: { a: 'b' } })
        );
        instance?.dispose();
        const second = await open();
        expect(second.feed.get().bindings).toEqual({});

        // Only string -> nonblank-string entries survive: a numeric value, a blank
        // source and a blank target are dropped (an id is an identity).
        window.localStorage.setItem(
            PRELOAD_SOURCES_STORAGE_KEY,
            JSON.stringify({
                version: 1,
                offline: { good: 'conv-source', numeric: 42, blank: '   ', '  ': 'x' },
                online: null
            })
        );
        instance?.dispose();
        const third = await open();
        expect(third.feed.get().bindings).toEqual({
            good: { sourceId: 'conv-source' }
        });
    });
});

describe('chat preload — online hydration and server writes', () => {
    let instance: Dashboard | null = null;
    let transport: HarnessTransport | null = null;

    const online = async (options: OnlineOptions = {}): Promise<{
        instance: Dashboard;
        cells: ChatCells;
        feed: ChatPreloadFeed;
        transport: HarnessTransport;
    }> => {
        seedTrackedIds(['conv-target', 'conv-source', 'conv-other']);
        transport = installHarness({
            records: [TARGET, SOURCE, OTHER],
            models: ['alpha/flash'],
            ...options
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => {
            expect(cells.model.get()).toBe('alpha/flash');
        });
        return {
            instance,
            cells,
            feed: instance.service<ChatPreloadFeed>(CHAT_PRELOAD_SERVICE),
            transport
        };
    };

    const select = (target: Dashboard, id: string) =>
        target.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, id);

    const set = (target: Dashboard, targetId: string, sourceId: string) =>
        target.execute<{ targetId: string; sourceId: string }, Promise<boolean>>(
            CHAT_PRELOAD_SET_COMMAND,
            { targetId, sourceId }
        );

    const clear = (target: Dashboard, targetId: string) =>
        target.execute<{ targetId: string }, Promise<boolean>>(CHAT_PRELOAD_CLEAR_COMMAND, {
            targetId
        });

    beforeEach(() => {
        resetStorage();
        seedSettings('online', '');
        seedModel('alpha/flash');
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        transport = null;
        vi.unstubAllGlobals();
    });

    it('hydrates the open conversation’s stored source id for the badge', async () => {
        const chat = await online({ preloadSources: { 'conv-target': 'conv-source' } });
        // A FRESH browser: nothing local yet, so the badge can only come from the
        // server's session-plugin row.
        expect(chat.feed.get().bindings).toEqual({});

        await select(chat.instance, 'conv-target');

        await vi.waitFor(() => {
            expect(chat.feed.get().bindings).toEqual({
                'conv-target': { sourceId: 'conv-source' }
            });
        });
        expect(chat.feed.get().support).toBe('supported');
        expect(chat.feed.get().hydratingTargetId).toBeNull();
        // The server's value is mirrored for an immediate paint after a reload.
        expect(readPreloadBindings()?.online).toEqual({ 'conv-target': 'conv-source' });
        expect(chat.cells.error.get()).toBe('');
    });

    it('writes the exact PATCH body before publishing, then disarms without navigating', async () => {
        const chat = await online();
        await select(chat.instance, 'conv-target');
        const before = chat.cells.transcript.get();
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);
        chat.transport.reset();

        await expect(set(chat.instance, 'conv-target', 'conv-source')).resolves.toBe(true);

        // Only the settings write is a MUTATION; the source-existence read is a GET.
        expect(
            chat.transport
                .calls()
                .filter((call) => call.method !== 'GET')
                .map((call) => [call.method, call.url.split('?')[0]])
        ).toEqual([
            [
                'PATCH',
                `${TEST_HARNESS_ROOT}/sessions/conv-target/plugins/chat-preload`
            ]
        ]);
        expect(
            chat.transport.calls().filter((call) => call.method === 'PATCH')[0].body
        ).toEqual({ settings: { source_id: 'conv-source' } });
        // The source was resolved by ONE session-row read (it must exist); the
        // browser never downloads its transcript and never sends its rows online.
        expect(
            chat.transport
                .calls()
                .filter((call) => call.url.includes('/sessions/conv-source'))
                .map((call) => [call.method, call.url])
        ).toEqual([['GET', `${TEST_HARNESS_ROOT}/sessions/conv-source`]]);
        expect(chat.transport.callsFor('/sessions/conv-source/threads')).toEqual([]);
        expect(chat.transport.preloadValueOf('conv-target')).toBe('conv-source');
        expect(chat.feed.get()).toEqual({
            bindings: { 'conv-target': { sourceId: 'conv-source' } },
            armedTargetId: null,
            support: 'supported',
            hydratingTargetId: null,
            applyingTargetId: null,
            applyingPhase: 'idle'
        });
        expect(readPreloadBindings()?.online).toEqual({ 'conv-target': 'conv-source' });
        expect(chat.cells.activeSessionId.get()).toBe('conv-target');
        expect(chat.cells.transcript.get()).toEqual(before);
    });

    it('clears with the null reset form and succeeds even when the source vanished', async () => {
        const chat = await online({ preloadSources: { 'conv-target': 'conv-source' } });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().bindings).toEqual({
                'conv-target': { sourceId: 'conv-source' }
            });
        });
        // The source disappears server-side AFTER the badge was hydrated. Clear
        // must never read it, so the removal still works.
        chat.transport.dropSession('conv-source');
        chat.transport.reset();

        await expect(clear(chat.instance, 'conv-target')).resolves.toBe(true);

        expect(
            chat.transport.calls().map((call) => [call.method, call.url.split('?')[0]])
        ).toEqual([
            [
                'PATCH',
                `${TEST_HARNESS_ROOT}/sessions/conv-target/plugins/chat-preload`
            ]
        ]);
        expect(chat.transport.calls()[0].body).toEqual({ settings: { source_id: null } });
        expect(chat.transport.preloadValueOf('conv-target')).toBeNull();
        expect(chat.feed.get().bindings).toEqual({});
        expect(readPreloadBindings()?.online).toEqual({});
        // The clear never read the source conversation.
        expect(chat.transport.callsFor('/sessions/conv-source')).toEqual([]);
    });

    it('surfaces a refused server write and keeps the previous binding', async () => {
        const chat = await online({
            preloadSources: { 'conv-target': 'conv-source' },
            preloadErrors: { 'conv-target': { status: 500, message: 'Preload store is down' } }
        });
        await select(chat.instance, 'conv-target');
        // The hydration read is refused too, so the badge is not published; the
        // banner carries the server's sentence verbatim.
        await vi.waitFor(() => {
            expect(chat.cells.error.get()).toBe('Preload store is down');
        });
        expect(chat.feed.get().bindings).toEqual({});

        await expect(set(chat.instance, 'conv-target', 'conv-other')).resolves.toBe(false);
        expect(chat.cells.error.get()).toBe('Preload store is down');
        expect(chat.transport.preloadValueOf('conv-target')).toBe('conv-source');
    });

    it('classifies an older server as unsupported and refuses set without a request', async () => {
        const chat = await online({ preloadPlugin: false });
        await select(chat.instance, 'conv-target');

        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('unsupported');
        });
        expect(chat.feed.get().bindings).toEqual({});
        expect(chat.feed.get().hydratingTargetId).toBeNull();
        // A missing plugin is not an error the operator must act on: the UI explains
        // the state instead (no banner).
        expect(chat.cells.error.get()).toBe('');

        chat.transport.reset();
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(false);
        expect(chat.cells.error.get()).toBe(PRELOAD_UNSUPPORTED_MESSAGE);
        await expect(set(chat.instance, 'conv-target', 'conv-source')).resolves.toBe(false);
        expect(chat.cells.error.get()).toBe(PRELOAD_UNSUPPORTED_MESSAGE);
        expect(chat.transport.calls()).toEqual([]);

        // Clearing is the reached goal (nothing is stored server-side).
        await expect(clear(chat.instance, 'conv-target')).resolves.toBe(true);
        expect(chat.transport.calls()).toEqual([]);
    });

    it('cancels a set that is still reading its source and keeps the old binding', async () => {
        const gate = deferred<void>();
        let gated = false;
        const chat = await online({
            // The target already has a committed binding; the cancelled attempt
            // names a new source, so the old binding must survive the cancel.
            preloadSources: { 'conv-target': 'conv-other' },
            readGate: ({ sessionId }) => {
                if (sessionId !== 'conv-source' || gated) return Promise.resolve();
                gated = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().bindings).toEqual({
                'conv-target': { sourceId: 'conv-other' }
            });
        });
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);
        chat.transport.reset();

        const pending = set(chat.instance, 'conv-target', 'conv-source');
        await vi.waitFor(() => {
            expect(chat.feed.get().applyingPhase).toBe('reading');
        });
        // The read owns the existing 'saving' slot: a send cannot interleave.
        expect(chat.cells.status.get()).toBe('saving');

        // Cancel is available while reading: no durable write exists yet, so the
        // attempt is invalidated and the busy slot is released at once.
        chat.instance.execute<void, void>(CHAT_PRELOAD_CANCEL_COMMAND);
        expect(chat.feed.get()).toEqual({
            bindings: { 'conv-target': { sourceId: 'conv-other' } },
            armedTargetId: null,
            support: 'supported',
            hydratingTargetId: null,
            applyingTargetId: null,
            applyingPhase: 'idle'
        });
        expect(chat.cells.status.get()).toBe('idle');

        // The late read may finish, but it can no longer write.
        gate.resolve();
        await expect(pending).resolves.toBe(false);
        expect(chat.transport.calls().filter((call) => call.method === 'PATCH')).toEqual([]);
        expect(chat.transport.preloadValueOf('conv-target')).toBe('conv-other');
        expect(readPreloadBindings()?.online).toEqual({ 'conv-target': 'conv-other' });
        expect(chat.cells.error.get()).toBe('');
    });

    it('cannot abort a durable PATCH: cancel is a no-op and the write reconciles', async () => {
        const gate = deferred<void>();
        let gated = false;
        const chat = await online({
            preloadWriteGate: ({ sessionId }) => {
                if (sessionId !== 'conv-target' || gated) return Promise.resolve();
                gated = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);

        const pending = set(chat.instance, 'conv-target', 'conv-source');
        await vi.waitFor(() => {
            expect(chat.feed.get().applyingPhase).toBe('applying');
        });
        // The double commits before it answers, exactly like the durable server.
        expect(chat.transport.preloadValueOf('conv-target')).toBe('conv-source');
        expect(chat.cells.status.get()).toBe('saving');

        // Cancel cannot abort the PATCH, so it must NOT pretend to: the applying
        // phase and the picker stay published until the server settles.
        chat.instance.execute<void, void>(CHAT_PRELOAD_CANCEL_COMMAND);
        expect(chat.feed.get().applyingTargetId).toBe('conv-target');
        expect(chat.feed.get().applyingPhase).toBe('applying');
        expect(chat.feed.get().armedTargetId).toBe('conv-target');

        gate.resolve();
        await expect(pending).resolves.toBe(true);
        expect(chat.feed.get()).toEqual({
            bindings: { 'conv-target': { sourceId: 'conv-source' } },
            armedTargetId: null,
            support: 'supported',
            hydratingTargetId: null,
            applyingTargetId: null,
            applyingPhase: 'idle'
        });
        expect(chat.cells.status.get()).toBe('idle');
    });

    it('a surface change during the source read publishes the disarm and aborts', async () => {
        const gate = deferred<void>();
        let gated = false;
        const chat = await online({
            readGate: ({ sessionId }) => {
                if (sessionId !== 'conv-source' || gated) return Promise.resolve();
                gated = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);

        const pending = set(chat.instance, 'conv-target', 'conv-source');
        await vi.waitFor(() => {
            expect(chat.feed.get().applyingPhase).toBe('reading');
        });

        // The operator moves on: the OLD picker and reading phase are unpublished
        // in the same tick, and the released reading slot no longer blocks.
        await select(chat.instance, 'conv-other');
        expect(chat.feed.get().armedTargetId).toBeNull();
        expect(chat.feed.get().applyingTargetId).toBeNull();
        expect(chat.feed.get().applyingPhase).toBe('idle');
        expect(chat.cells.activeSessionId.get()).toBe('conv-other');

        gate.resolve();
        await expect(pending).resolves.toBe(false);
        expect(chat.transport.calls().filter((call) => call.method === 'PATCH')).toEqual([]);
        expect(chat.transport.preloadValueOf('conv-target')).toBeNull();
        // Nothing stale landed on the new surface.
        expect(chat.feed.get().bindings).toEqual({});
        expect(chat.cells.error.get()).toBe('');
    });

    it('keeps a non-abortable PATCH scoped to its target when the surface moves', async () => {
        const gate = deferred<void>();
        let gated = false;
        const chat = await online({
            preloadWriteGate: ({ sessionId }) => {
                if (sessionId !== 'conv-target' || gated) return Promise.resolve();
                gated = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);

        const pending = set(chat.instance, 'conv-target', 'conv-source');
        await vi.waitFor(() => {
            expect(chat.feed.get().applyingPhase).toBe('applying');
        });

        await select(chat.instance, 'conv-other');
        // The new surface owns neither the picker nor the applying phase...
        expect(chat.feed.get().armedTargetId).toBeNull();
        expect(chat.feed.get().applyingTargetId).toBeNull();
        expect(chat.feed.get().applyingPhase).toBe('idle');
        // ...but the durable write is genuinely still running, so the TARGET'S
        // 'saving' slot stays taken. R3: that slot is per conversation, so the
        // visible conv-other surface is NOT busy and its own flows are free — only
        // a send/regenerate addressed to conv-target would be refused (pinned by
        // the "blocks send and regenerate" test below, which stays on the target).
        const runtime = chat.instance.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        const targetKey = runtime.keyFor('online', runtime.sessionSurface('conv-target'));

        expect(runtime.isBusy(targetKey, 'saving')).toBe(true);
        expect(chat.cells.status.get()).toBe('idle');
        expect(
            chat.transport.calls().filter((call) => call.method === 'POST' && call.url.endsWith('/tasks'))
        ).toEqual([]);

        gate.resolve();
        await expect(pending).resolves.toBe(true);

        // The server write landed for ITS target and stayed in its namespace: the
        // open conversation is still the other one, and the committed badge keeps
        // the target's name (the namespace map is shared by all its targets). The
        // target's lock is released even though it is not the visible surface.
        expect(chat.transport.preloadValueOf('conv-target')).toBe('conv-source');
        expect(chat.cells.activeSessionId.get()).toBe('conv-other');
        expect(runtime.isBusy(targetKey, 'saving')).toBe(false);
        await vi.waitFor(() => {
            expect(chat.cells.status.get()).toBe('idle');
            expect(chat.feed.get().bindings).toEqual({
                'conv-target': { sourceId: 'conv-source' }
            });
        });
    });

    it('a mode change during the source read abandons the online write', async () => {
        const gate = deferred<void>();
        let gated = false;
        const chat = await online({
            readGate: ({ sessionId }) => {
                if (sessionId !== 'conv-source' || gated) return Promise.resolve();
                gated = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);

        const pending = set(chat.instance, 'conv-target', 'conv-source');
        await vi.waitFor(() => {
            expect(chat.feed.get().applyingPhase).toBe('reading');
        });

        chat.cells.mode.set('offline');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.feed.get().armedTargetId).toBeNull();
        expect(chat.feed.get().applyingTargetId).toBeNull();
        expect(chat.feed.get().applyingPhase).toBe('idle');
        // The feed switched namespaces: the offline map is the published one.
        expect(chat.feed.get().bindings).toEqual({});

        gate.resolve();
        await expect(pending).resolves.toBe(false);
        expect(chat.transport.calls().filter((call) => call.method === 'PATCH')).toEqual([]);
        expect(chat.transport.preloadValueOf('conv-target')).toBeNull();
        expect(chat.cells.error.get()).toBe('');
    });

    it('a mode change during the PATCH keeps the write in its own namespace', async () => {
        const gate = deferred<void>();
        let gated = false;
        const chat = await online({
            preloadWriteGate: ({ sessionId }) => {
                if (sessionId !== 'conv-target' || gated) return Promise.resolve();
                gated = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);

        const pending = set(chat.instance, 'conv-target', 'conv-source');
        await vi.waitFor(() => {
            expect(chat.feed.get().applyingPhase).toBe('applying');
        });

        chat.cells.mode.set('offline');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.feed.get().applyingTargetId).toBeNull();
        expect(chat.feed.get().applyingPhase).toBe('idle');
        expect(chat.feed.get().armedTargetId).toBeNull();

        gate.resolve();
        await expect(pending).resolves.toBe(true);
        expect(chat.transport.preloadValueOf('conv-target')).toBe('conv-source');
        // The offline namespace never shows the online binding.
        expect(chat.feed.get().bindings).toEqual({});

        // Back online, the server hydration is authoritative and paints the
        // committed binding (not a stale attempt result).
        chat.cells.mode.set('online');
        await vi.waitFor(() => {
            expect(chat.feed.get().bindings).toEqual({
                'conv-target': { sourceId: 'conv-source' }
            });
        });
        expect(chat.feed.get().applyingPhase).toBe('idle');
    });

    it('blocks send and regenerate while a mutation holds the saving slot', async () => {
        const gate = deferred<void>();
        let gated = false;
        const chat = await online({
            readGate: ({ sessionId }) => {
                if (sessionId !== 'conv-source' || gated) return Promise.resolve();
                gated = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);
        const transcriptBefore = chat.cells.transcript.get();

        const pending = set(chat.instance, 'conv-target', 'conv-source');
        await vi.waitFor(() => {
            expect(chat.feed.get().applyingPhase).toBe('reading');
        });

        chat.cells.draft.set('Blocked question');
        chat.transport.reset();
        await chat.instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await chat.instance.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 1);

        // Neither flow began: the draft, the pending bubble and the transcript are
        // untouched, and no provider request was made.
        expect(chat.cells.draft.get()).toBe('Blocked question');
        expect(chat.cells.pending.get()).toBeNull();
        expect(chat.cells.streaming.get()).toBe('');
        expect(chat.cells.transcript.get()).toEqual(transcriptBefore);
        expect(chat.cells.status.get()).toBe('saving');
        expect(
            chat.transport.calls().filter((call) => call.method === 'POST' && call.url.endsWith('/tasks'))
        ).toEqual([]);
        expect(chat.transport.callsFor('/chat/completions')).toEqual([]);

        gate.resolve();
        await expect(pending).resolves.toBe(true);
        expect(chat.cells.status.get()).toBe('idle');
        // The mutation never consumed the blocked draft.
        expect(chat.cells.draft.get()).toBe('Blocked question');
    });

    it('keeps a server set when the local online mirror fails', async () => {
        const chat = await online();
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);

        const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('quota');
        });
        try {
            await expect(set(chat.instance, 'conv-target', 'conv-source')).resolves.toBe(true);
        } finally {
            spy.mockRestore();
        }

        // The server success is the authority: the badge is published from memory,
        // not from the (failed) localStorage mirror.
        expect(chat.transport.preloadValueOf('conv-target')).toBe('conv-source');
        expect(chat.feed.get().bindings).toEqual({
            'conv-target': { sourceId: 'conv-source' }
        });
        expect(readPreloadBindings()?.online ?? {}).toEqual({});
    });

    it('paints a fresh-browser hydration badge even when the mirror fails', async () => {
        const chat = await online({ preloadSources: { 'conv-target': 'conv-source' } });
        // F3: the badge comes from the SERVER answer, never from the local cache.
        expect(readPreloadBindings()?.online ?? {}).toEqual({});

        const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('blocked');
        });
        try {
            await select(chat.instance, 'conv-target');
            await vi.waitFor(() => {
                expect(chat.feed.get().bindings).toEqual({
                    'conv-target': { sourceId: 'conv-source' }
                });
            });
        } finally {
            spy.mockRestore();
        }

        expect(chat.feed.get().support).toBe('supported');
        expect(chat.feed.get().hydratingTargetId).toBeNull();
        expect(readPreloadBindings()?.online ?? {}).toEqual({});
    });

    it('keeps a server clear when the local online mirror fails', async () => {
        const chat = await online({ preloadSources: { 'conv-target': 'conv-source' } });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().bindings).toEqual({
                'conv-target': { sourceId: 'conv-source' }
            });
        });
        expect(readPreloadBindings()?.online).toEqual({ 'conv-target': 'conv-source' });

        const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('quota');
        });
        try {
            await expect(clear(chat.instance, 'conv-target')).resolves.toBe(true);
        } finally {
            spy.mockRestore();
        }

        expect(chat.transport.preloadValueOf('conv-target')).toBeNull();
        expect(chat.feed.get().bindings).toEqual({});
        // The stale cache row is exactly that — a cache: it may survive a failed
        // mirror, but it never overrode the server clear.
        expect(readPreloadBindings()?.online).toEqual({ 'conv-target': 'conv-source' });
    });

    it('clears only the failed attempt’s banner after a successful retry', async () => {
        const chat = await online();
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);

        chat.transport.setPreloadError('conv-target', {
            status: 500,
            message: 'Preload store is down'
        });
        await expect(set(chat.instance, 'conv-target', 'conv-source')).resolves.toBe(false);
        expect(chat.cells.error.get()).toBe('Preload store is down');
        expect(chat.transport.preloadValueOf('conv-target')).toBeNull();

        // The retry is still armed (a failed pick leaves the picker in place).
        expect(chat.feed.get().armedTargetId).toBe('conv-target');
        chat.transport.setPreloadError('conv-target', null);
        await expect(set(chat.instance, 'conv-target', 'conv-source')).resolves.toBe(true);

        expect(chat.cells.error.get()).toBe('');
        expect(chat.feed.get().bindings).toEqual({
            'conv-target': { sourceId: 'conv-source' }
        });
        expect(chat.feed.get().applyingPhase).toBe('idle');
    });

    it('clears only the failed clear’s banner after a successful retry', async () => {
        const chat = await online({ preloadSources: { 'conv-target': 'conv-source' } });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().bindings).toEqual({
                'conv-target': { sourceId: 'conv-source' }
            });
        });

        chat.transport.setPreloadError('conv-target', {
            status: 500,
            message: 'Preload store is down'
        });
        await expect(clear(chat.instance, 'conv-target')).resolves.toBe(false);
        expect(chat.cells.error.get()).toBe('Preload store is down');
        expect(chat.transport.preloadValueOf('conv-target')).toBe('conv-source');
        expect(chat.feed.get().bindings).toEqual({
            'conv-target': { sourceId: 'conv-source' }
        });

        chat.transport.setPreloadError('conv-target', null);
        await expect(clear(chat.instance, 'conv-target')).resolves.toBe(true);

        expect(chat.cells.error.get()).toBe('');
        expect(chat.transport.preloadValueOf('conv-target')).toBeNull();
        expect(chat.feed.get().bindings).toEqual({});
        expect(chat.feed.get().applyingPhase).toBe('idle');
    });

    it('never erases a newer unrelated banner on a successful retry', async () => {
        const chat = await online();
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND)).toBe(true);

        chat.transport.setPreloadError('conv-target', {
            status: 500,
            message: 'Preload store is down'
        });
        await expect(set(chat.instance, 'conv-target', 'conv-source')).resolves.toBe(false);
        expect(chat.cells.error.get()).toBe('Preload store is down');

        // Another flow reports a newer, unrelated failure.
        chat.cells.error.set('Unrelated failure');
        chat.transport.setPreloadError('conv-target', null);
        await expect(set(chat.instance, 'conv-target', 'conv-source')).resolves.toBe(true);

        expect(chat.cells.error.get()).toBe('Unrelated failure');
        expect(chat.feed.get().bindings).toEqual({
            'conv-target': { sourceId: 'conv-source' }
        });
    });

    it('repairs a stored source the server reports as deleted and never repaints it', async () => {
        const chat = await online({ preloadSources: { 'conv-target': 'conv-gone' } });
        chat.transport.reset();
        await select(chat.instance, 'conv-target');

        await vi.waitFor(() => {
            expect(chat.transport.preloadValueOf('conv-target')).toBeNull();
        });
        expect(chat.feed.get()).toEqual({
            bindings: {},
            armedTargetId: null,
            support: 'supported',
            hydratingTargetId: null,
            applyingTargetId: null,
            applyingPhase: 'idle'
        });
        expect(chat.cells.error.get()).toBe('');

        // It validated the source by its SESSION row, then reset the server
        // reference with the declared-default PATCH — never repainted the dead id.
        expect(
            chat.transport
                .callsFor('/plugins/chat-preload')
                .map((call) => [call.method, call.body ?? null])
        ).toEqual([
            ['GET', null],
            ['PATCH', { settings: { source_id: null } }]
        ]);
        expect(chat.transport.callsFor('/sessions/conv-gone').map((call) => call.method)).toEqual([
            'GET'
        ]);
    });

    it('keeps a valid stored source when its existence check fails transiently', async () => {
        const chat = await online({
            preloadSources: { 'conv-target': 'conv-source' },
            readErrors: {
                'conv-source': { status: 503, message: 'Session lookup unavailable' }
            }
        });
        await select(chat.instance, 'conv-target');

        await vi.waitFor(() => {
            expect(chat.cells.error.get()).toBe('Session lookup unavailable');
        });
        // A network blip is not evidence of deletion: the badge stays and the
        // server row is untouched (no reset PATCH).
        expect(chat.feed.get().bindings).toEqual({
            'conv-target': { sourceId: 'conv-source' }
        });
        expect(chat.feed.get().support).toBe('supported');
        expect(chat.feed.get().applyingPhase).toBe('idle');
        expect(chat.transport.preloadValueOf('conv-target')).toBe('conv-source');
        expect(chat.transport.calls().filter((call) => call.method === 'PATCH')).toEqual([]);
    });

    it('keeps a current repair failure visible on its original surface', async () => {
        const gate = deferred<void>();
        let held = false;
        const chat = await online({
            preloadSources: { 'conv-target': 'conv-gone' },
            preloadWriteGate: ({ sessionId, sourceId }) => {
                if (held || sessionId !== 'conv-target' || sourceId !== null) {
                    return Promise.resolve();
                }
                held = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(held).toBe(true);
        });
        expect(chat.feed.get().applyingPhase).toBe('applying');
        // The double commits before it answers: the server reference is already
        // reset while the reply is still held.
        expect(chat.transport.preloadValueOf('conv-target')).toBeNull();

        gate.reject(new Error('repair pipe broke'));
        await vi.waitFor(() => {
            // The harness client normalises a transport rejection with its own
            // prefix; the verbatim banner is the point (not a raw Error object).
            expect(chat.cells.error.get()).toBe(
                'The harness server is unreachable: repair pipe broke'
            );
        });

        // Still current: the failure is the operator's to see, the dead badge is
        // not restored, and the repair's activity slot settles.
        expect(chat.cells.activeSessionId.get()).toBe('conv-target');
        expect(chat.feed.get().bindings).toEqual({});
        expect(chat.feed.get().applyingPhase).toBe('idle');
        expect(chat.cells.status.get()).toBe('idle');
    });

    it('does not surface a repair failure after the MODE moved', async () => {
        const gate = deferred<void>();
        let held = false;
        const chat = await online({
            preloadSources: { 'conv-target': 'conv-gone' },
            preloadWriteGate: ({ sessionId, sourceId }) => {
                if (held || sessionId !== 'conv-target' || sourceId !== null) {
                    return Promise.resolve();
                }
                held = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(held).toBe(true);
        });
        expect(chat.feed.get().applyingPhase).toBe('applying');

        // The held repair outlives its namespace. The switch already invalidates
        // and unpublishes the repair; wait for the offline hydrate to settle so the
        // ONLY outstanding publication is the repair's own settle.
        chat.cells.mode.set('offline');
        await vi.waitFor(() => {
            expect(chat.feed.get().support).toBe('supported');
        });
        expect(chat.feed.get().applyingPhase).toBe('idle');
        expect(chat.cells.error.get()).toBe('');

        let publishes = 0;
        const stop = chat.feed.subscribe(() => {
            publishes += 1;
        });
        try {
            gate.reject(new Error('harness server unreachable'));
            // The repair's `finally` republishes its settled phase; that is the
            // deterministic marker that the late rejection was processed.
            await vi.waitFor(() => {
                expect(publishes).toBeGreaterThan(0);
            });
        } finally {
            stop();
        }

        // The failure belonged to the online surface that was LEFT: it must not
        // reach the offline namespace.
        expect(chat.cells.error.get()).toBe('');
        expect(chat.feed.get().bindings).toEqual({});
        expect(chat.feed.get().applyingPhase).toBe('idle');
        expect(chat.feed.get().armedTargetId).toBeNull();
    });

    it('does not surface a repair failure after the ACTIVE conversation moved', async () => {
        const gate = deferred<void>();
        let held = false;
        const chat = await online({
            preloadSources: { 'conv-target': 'conv-gone' },
            preloadWriteGate: ({ sessionId, sourceId }) => {
                if (held || sessionId !== 'conv-target' || sourceId !== null) {
                    return Promise.resolve();
                }
                held = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(held).toBe(true);
        });
        expect(chat.feed.get().applyingPhase).toBe('applying');

        await select(chat.instance, 'conv-other');
        // Wait for the new surface's own hydration to issue and settle, so the
        // only outstanding feed publication below is the repair's settle.
        await vi.waitFor(() => {
            expect(
                chat.transport.callsFor('/sessions/conv-other/plugins/chat-preload').length
            ).toBe(1);
        });
        await vi.waitFor(() => {
            expect(chat.feed.get().hydratingTargetId).toBeNull();
        });
        expect(chat.feed.get().applyingPhase).toBe('idle');

        let publishes = 0;
        const stop = chat.feed.subscribe(() => {
            publishes += 1;
        });
        try {
            gate.reject(new Error('harness server unreachable'));
            await vi.waitFor(() => {
                expect(publishes).toBeGreaterThan(0);
            });
        } finally {
            stop();
        }

        // The repair failure must not land on the conversation the operator opened.
        expect(chat.cells.activeSessionId.get()).toBe('conv-other');
        expect(chat.cells.error.get()).toBe('');
        expect(chat.feed.get().bindings).toEqual({});
        expect(chat.feed.get().applyingPhase).toBe('idle');
    });

    it('a surface change during a clear PATCH keeps the removal scoped to its target', async () => {
        const gate = deferred<void>();
        let gated = false;
        const chat = await online({
            preloadSources: { 'conv-target': 'conv-source' },
            preloadWriteGate: ({ sessionId }) => {
                if (sessionId !== 'conv-target' || gated) return Promise.resolve();
                gated = true;
                return gate.promise;
            }
        });
        await select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().bindings).toEqual({
                'conv-target': { sourceId: 'conv-source' }
            });
        });

        const pending = clear(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().applyingTargetId).toBe('conv-target');
            expect(chat.feed.get().applyingPhase).toBe('applying');
        });
        await select(chat.instance, 'conv-other');
        expect(chat.feed.get().applyingTargetId).toBeNull();
        expect(chat.feed.get().applyingPhase).toBe('idle');

        gate.resolve();
        await expect(pending).resolves.toBe(true);
        // The removal stayed scoped to the target and the new surface is intact.
        expect(chat.transport.preloadValueOf('conv-target')).toBeNull();
        expect(chat.cells.activeSessionId.get()).toBe('conv-other');
        expect(chat.feed.get().armedTargetId).toBeNull();
        await vi.waitFor(() => {
            expect(chat.cells.status.get()).toBe('idle');
        });
    });

    it('drops a stale hydration whose selection was replaced mid-read', async () => {
        const slow = deferred<void>();
        let firstRead = true;
        const chat = await online({
            preloadSources: {
                'conv-target': 'conv-source',
                'conv-other': 'conv-target'
            },
            preloadReadGate: ({ sessionId }) => {
                if (sessionId !== 'conv-target' || !firstRead) return Promise.resolve();
                firstRead = false;
                return slow.promise;
            }
        });

        // The first selection's read hangs; the operator moves on.
        const selecting = select(chat.instance, 'conv-target');
        await vi.waitFor(() => {
            expect(chat.feed.get().hydratingTargetId).toBe('conv-target');
        });
        await select(chat.instance, 'conv-other');
        await vi.waitFor(() => {
            expect(chat.feed.get().bindings).toEqual({
                'conv-other': { sourceId: 'conv-target' }
            });
        });

        // The late answer for the OLD surface must not overwrite the new one.
        slow.resolve();
        await selecting;
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(chat.cells.activeSessionId.get()).toBe('conv-other');
        expect(chat.feed.get().bindings).toEqual({
            'conv-other': { sourceId: 'conv-target' }
        });
        expect(chat.feed.get().hydratingTargetId).toBeNull();
        // The stale target's own mirror stays as the server reported it, never
        // promoted as the ACTIVE badge.
        expect(readPreloadBindings()?.online['conv-target']).toBeUndefined();
    });
});
