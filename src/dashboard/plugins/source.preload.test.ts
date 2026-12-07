// T2 — the OFFLINE preload pipeline through the real source plugin.
//
// WHAT IS PINNED HERE (the send/regenerate contract the UI and the server worker
// both rely on):
//   - the request order is: target leading system -> source leading system +
//     included, nonblank source history -> target visible history -> current turn;
//   - the source is resolved LIVE on every turn (an edit shows up on the next send);
//   - neither transcript is modified by the injection and the injected rows are
//     never persisted;
//   - a missing/self binding aborts BEFORE the composer/live rows change and
//     before any provider request;
//   - the binding is ONE LEVEL: A->B and B->A never recurse;
//   - offline regeneration prepends the SAME block to the context before the
//     regenerated row and still rewrites only that row;
//   - ONLINE the client sends the last user input only — the server resolves
//     `source_id` live, so no source transcript is read and no row is injected
//     twice.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Dashboard } from '@rightless/dashboards';
import {
    CHAT_CELLS_SERVICE,
    CHAT_MESSAGE_REGENERATE_COMMAND,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_PENDING_STATE,
    CHAT_PRELOAD_SERVICE,
    CHAT_SESSION_SELECT_COMMAND,
    CHAT_STATUS_STATE,
    type ChatCells,
    type ChatPreloadFeed
} from '../contract';
import { PRELOAD_SELF_MESSAGE, PRELOAD_SOURCE_MISSING_MESSAGE } from '../preload';
import {
    getLocalConversation,
    upsertLocalConversation
} from '../../api/offline';
import {
    TEST_PROVIDER_URL,
    createTestChat,
    installHarness,
    recordFixture,
    resetStorage,
    seedModel,
    seedPreloadBindings,
    seedSettings,
    seedTrackedIds,
    type HarnessTransport
} from './harness';

const COMPLETIONS = `${TEST_PROVIDER_URL}/chat/completions`;

const TARGET = recordFixture('conv-target', {
    title: 'Target',
    model: 'alpha/flash',
    messages: [
        { role: 'system', content: 'Target prompt' },
        { role: 'user', content: 'Target old question' },
        { role: 'assistant', content: 'Target old answer' }
    ]
});

const SOURCE = recordFixture('conv-source', {
    title: 'Source',
    model: 'alpha/flash',
    messages: [
        { role: 'system', content: 'Source prompt' },
        { role: 'user', content: 'Source old question' },
        { role: 'assistant', content: 'Source old answer' }
    ]
});

const sourceMessages = async (id = 'conv-source') =>
    (await getLocalConversation(id)).conversation.messages;

const targetMessages = async (id = 'conv-target') =>
    (await getLocalConversation(id)).conversation.messages;

const bodyOf = (transport: HarnessTransport, index = 0) =>
    transport.callsFor(COMPLETIONS)[index].body as {
        model: string;
        stream: boolean;
        stream_options: { include_usage: boolean };
        messages: Array<{ role: string; content: string }>;
    };

describe('chat source — the OFFLINE preload pipeline', () => {
    let instance: Dashboard | null = null;
    let transport: HarnessTransport | null = null;

    beforeEach(() => {
        resetStorage();
        seedSettings('offline', TEST_PROVIDER_URL);
        seedModel('alpha/flash');
        upsertLocalConversation(TARGET);
        upsertLocalConversation(SOURCE);
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        transport = null;
        vi.unstubAllGlobals();
    });

    /** Build the dashboard, settle the catalog and open the target conversation. */
    const open = async (
        bindings: Record<string, string> = { 'conv-target': 'conv-source' },
        reply = 'Fresh answer'
    ): Promise<{ instance: Dashboard; cells: ChatCells; transport: HarnessTransport }> => {
        seedPreloadBindings({ offline: bindings });
        transport = installHarness({ records: [], models: ['alpha/flash'], reply });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => {
            expect(cells.model.get()).toBe('alpha/flash');
        });
        await vi.waitFor(() => {
            expect(cells.status.get()).toBe('idle');
        });
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-target');
        return { instance, cells, transport };
    };

    it('injects the source block after the target system prompt, before its history', async () => {
        const chat = await open();
        chat.cells.draft.set('New question');

        await chat.instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(bodyOf(chat.transport)).toEqual({
            model: 'alpha/flash',
            stream: true,
            stream_options: { include_usage: true },
            messages: [
                { role: 'system', content: 'Target prompt' },
                { role: 'system', content: 'Source prompt' },
                { role: 'user', content: 'Source old question' },
                { role: 'assistant', content: 'Source old answer' },
                { role: 'user', content: 'Target old question' },
                { role: 'assistant', content: 'Target old answer' },
                { role: 'user', content: 'New question' }
            ]
        });

        // PERSISTENCE HAPPENS WITHOUT THE PRELOAD: the target gained the settled
        // pair only, and the source was never written by this flow.
        expect(await targetMessages()).toEqual([
            ...TARGET.messages,
            { role: 'user', content: 'New question' },
            { role: 'assistant', content: 'Fresh answer', model: 'alpha/flash' }
        ]);
        expect(await sourceMessages()).toEqual(SOURCE.messages);
        expect(chat.cells.transcript.get()).toEqual(await targetMessages());
        expect(chat.cells.error.get()).toBe('');
    });

    it('resolves the source LIVE, so an edit is in the very next request', async () => {
        const chat = await open();
        chat.cells.draft.set('First question');
        await chat.instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        // The source is edited after the first turn; the binding is unchanged.
        upsertLocalConversation({
            ...SOURCE,
            messages: [...SOURCE.messages, { role: 'user', content: 'Source follow-up' }]
        });

        chat.cells.draft.set('Second question');
        await chat.instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(bodyOf(chat.transport, 1).messages).toEqual([
            { role: 'system', content: 'Target prompt' },
            { role: 'system', content: 'Source prompt' },
            { role: 'user', content: 'Source old question' },
            { role: 'assistant', content: 'Source old answer' },
            { role: 'user', content: 'Source follow-up' },
            { role: 'user', content: 'Target old question' },
            { role: 'assistant', content: 'Target old answer' },
            { role: 'user', content: 'First question' },
            // The provider payload is plain `{role, content}` (api/provider.ts
            // `toProviderMessages`): the storage-only model attribution is stripped.
            { role: 'assistant', content: 'Fresh answer' },
            { role: 'user', content: 'Second question' }
        ]);
    });

    it('omits excluded and blank source rows from the block', async () => {
        const chat = await open();
        upsertLocalConversation({
            ...SOURCE,
            messages: [
                { role: 'system', content: 'Source prompt' },
                { role: 'user', content: 'Visible question' },
                // A durable placeholder row (transcript `+`) is context-tree state,
                // never a message the source's own model saw.
                { role: 'assistant', content: '', included: false },
                { role: 'user', content: 'After placeholder' }
            ]
        });
        chat.cells.draft.set('New question');

        await chat.instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(bodyOf(chat.transport).messages).toEqual([
            { role: 'system', content: 'Target prompt' },
            { role: 'system', content: 'Source prompt' },
            { role: 'user', content: 'Visible question' },
            { role: 'user', content: 'After placeholder' },
            { role: 'user', content: 'Target old question' },
            { role: 'assistant', content: 'Target old answer' },
            { role: 'user', content: 'New question' }
        ]);
    });

    it('aborts a missing source with the composer intact and no provider call', async () => {
        const chat = await open({ 'conv-target': 'conv-gone' });
        const before = chat.cells.transcript.get();
        chat.cells.draft.set('New question');

        await chat.instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(chat.cells.error.get()).toBe(PRELOAD_SOURCE_MISSING_MESSAGE);
        expect(chat.cells.draft.get()).toBe('New question');
        expect(chat.cells.pending.get()).toBeNull();
        expect(chat.cells.streaming.get()).toBe('');
        expect(chat.cells.transcript.get()).toEqual(before);
        expect(chat.cells.status.get()).toBe('idle');
        expect(chat.transport.callsFor(COMPLETIONS)).toEqual([]);
        // The target record is untouched by a refused turn.
        expect(await targetMessages()).toEqual(TARGET.messages);
    });

    it('aborts a self binding at expansion (defence in depth)', async () => {
        const chat = await open({ 'conv-target': 'conv-target' });
        chat.cells.draft.set('New question');

        await chat.instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(chat.cells.error.get()).toBe(PRELOAD_SELF_MESSAGE);
        expect(chat.cells.draft.get()).toBe('New question');
        expect(chat.transport.callsFor(COMPLETIONS)).toEqual([]);
    });

    it('is ONE LEVEL: A->B and B->A never recurse', async () => {
        const A = recordFixture('conv-a', {
            title: 'A',
            model: 'alpha/flash',
            messages: [
                { role: 'system', content: 'A prompt' },
                { role: 'user', content: 'A old question' },
                { role: 'assistant', content: 'A old answer' }
            ]
        });
        const B = recordFixture('conv-b', {
            title: 'B',
            model: 'alpha/flash',
            messages: [
                { role: 'system', content: 'B prompt' },
                { role: 'user', content: 'B old question' },
                { role: 'assistant', content: 'B old answer' }
            ]
        });
        upsertLocalConversation(A);
        upsertLocalConversation(B);

        seedPreloadBindings({ offline: { 'conv-a': 'conv-b', 'conv-b': 'conv-a' } });
        transport = installHarness({ records: [], models: ['alpha/flash'], reply: 'Fresh answer' });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => {
            expect(cells.model.get()).toBe('alpha/flash');
        });
        await vi.waitFor(() => {
            expect(cells.status.get()).toBe('idle');
        });
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-a');
        cells.draft.set('A new question');

        await instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        // B's OWN binding back to A is never expanded: the block carries B's rows
        // only, then A's own history follows once.
        expect(bodyOf(transport).messages).toEqual([
            { role: 'system', content: 'A prompt' },
            { role: 'system', content: 'B prompt' },
            { role: 'user', content: 'B old question' },
            { role: 'assistant', content: 'B old answer' },
            { role: 'user', content: 'A old question' },
            { role: 'assistant', content: 'A old answer' },
            { role: 'user', content: 'A new question' }
        ]);
        expect(await sourceMessages('conv-a')).toEqual([
            ...A.messages,
            { role: 'user', content: 'A new question' },
            { role: 'assistant', content: 'Fresh answer', model: 'alpha/flash' }
        ]);
        expect(await sourceMessages('conv-b')).toEqual(B.messages);
    });

    it('regenerate prepends the block to the context before the row and rewrites only it', async () => {
        const regenerated = recordFixture('conv-target', {
            title: 'Target',
            model: 'alpha/flash',
            messages: [
                { role: 'system', content: 'Target prompt' },
                { role: 'user', content: 'Target old question' },
                { role: 'assistant', content: 'Old answer' },
                { role: 'user', content: 'Later question' },
                { role: 'assistant', content: 'Later answer' }
            ]
        });
        upsertLocalConversation(regenerated);
        const chat = await open({ 'conv-target': 'conv-source' }, 'Replacement answer');

        await chat.instance.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 2);

        // The model context is EXACTLY [target leading system, source block, rows
        // before the target] — no target row, no later row, no rebuilt prefix.
        expect(bodyOf(chat.transport).messages).toEqual([
            { role: 'system', content: 'Target prompt' },
            { role: 'system', content: 'Source prompt' },
            { role: 'user', content: 'Source old question' },
            { role: 'assistant', content: 'Source old answer' },
            { role: 'user', content: 'Target old question' }
        ]);
        // ONLY the target row changed; the later pair is byte-identical and no
        // preload row was persisted.
        expect(await targetMessages()).toEqual([
            { role: 'system', content: 'Target prompt' },
            { role: 'user', content: 'Target old question' },
            { role: 'assistant', content: 'Replacement answer', model: 'alpha/flash' },
            { role: 'user', content: 'Later question' },
            { role: 'assistant', content: 'Later answer' }
        ]);
        expect(await sourceMessages()).toEqual(SOURCE.messages);
        expect(chat.cells.regeneratingIndex.get()).toBeNull();
        expect(chat.cells.streaming.get()).toBe('');
        expect(chat.cells.error.get()).toBe('');
    });

    it('regenerate aborts a missing source without touching the row or the provider', async () => {
        const chat = await open({ 'conv-target': 'conv-gone' });
        const before = chat.cells.transcript.get();

        // TARGET's assistant row is index 2 (system, user, assistant).
        await chat.instance.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 2);

        expect(chat.cells.error.get()).toBe(PRELOAD_SOURCE_MISSING_MESSAGE);
        expect(chat.cells.transcript.get()).toEqual(before);
        expect(chat.cells.regeneratingIndex.get()).toBeNull();
        expect(chat.transport.callsFor(COMPLETIONS)).toEqual([]);
        expect(await targetMessages()).toEqual(TARGET.messages);
    });
});

describe('chat source — an ONLINE send never injects the preload', () => {
    let instance: Dashboard | null = null;
    let transport: HarnessTransport | null = null;

    beforeEach(() => {
        resetStorage();
        seedTrackedIds(['conv-target', 'conv-source']);
        seedModel('alpha/flash');
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        transport = null;
        vi.unstubAllGlobals();
    });

    it('submits the user input only and reads no source transcript', async () => {
        transport = installHarness({
            records: [
                recordFixture('conv-target', {
                    title: 'Target',
                    model: 'alpha/flash',
                    messages: [
                        { role: 'system', content: 'Target prompt' },
                        { role: 'user', content: 'Target old question' },
                        { role: 'assistant', content: 'Target old answer' }
                    ],
                    // The SERVER holds the binding; the client must not act on it.
                    preloadSource: 'conv-source'
                }),
                recordFixture('conv-source', {
                    title: 'Source',
                    model: 'alpha/flash',
                    messages: [
                        { role: 'system', content: 'Source prompt' },
                        { role: 'user', content: 'Source old question' }
                    ]
                })
            ],
            models: ['alpha/flash'],
            reply: 'Fresh answer'
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => {
            expect(cells.model.get()).toBe('alpha/flash');
        });
        await vi.waitFor(() => {
            expect(cells.status.get()).toBe('idle');
        });
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-target');
        const preloadFeed = instance.service<ChatPreloadFeed>(CHAT_PRELOAD_SERVICE);
        await vi.waitFor(() => {
            // The select hydrates the badge: one plugin-row GET, plus the F5
            // existence check of the stored source (its SESSION row only).
            expect(preloadFeed.get().bindings).toEqual({
                'conv-target': { sourceId: 'conv-source' }
            });
        });
        expect(preloadFeed.get().applyingPhase).toBe('idle');
        const pluginReadsBefore = transport.callsFor('/plugins/chat-preload').length;
        const sourceReadsBefore = transport.callsFor('/sessions/conv-source').length;
        expect(sourceReadsBefore).toBe(1);
        cells.draft.set('New question');

        await instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        const submits = transport
            .calls()
            .filter((call) => call.method === 'POST' && call.url.endsWith('/tasks'));
        expect(submits).toHaveLength(1);
        expect(submits[0].body).toEqual({ input: 'New question', thread_id: 'thread-1' });
        // The send read no source data beyond the badge hydration's existence
        // check (one SESSION GET), downloaded no source transcript and added no
        // plugin row read/write.
        expect(
            transport.callsFor('/sessions/conv-source').map((call) => call.method)
        ).toEqual(['GET']);
        expect(transport.callsFor('/sessions/conv-source').length).toBe(sourceReadsBefore);
        expect(transport.callsFor('/sessions/conv-source/threads')).toEqual([]);
        expect(transport.callsFor('/plugins/chat-preload').length).toBe(pluginReadsBefore);
        // The surface is the canonical transcript: target rows + the settled pair.
        expect(cells.transcript.get()).toEqual([
            { role: 'system', content: 'Target prompt' },
            { role: 'user', content: 'Target old question' },
            { role: 'assistant', content: 'Target old answer' },
            { role: 'user', content: 'New question' },
            { role: 'assistant', content: 'Fresh answer' }
        ]);
    });
});
