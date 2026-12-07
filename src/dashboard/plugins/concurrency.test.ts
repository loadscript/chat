// R3 CONCURRENCY — independent conversations, one case per transport.
//
// OFFLINE: the browser's own paced SSE connection is held open, which is the only
// transport where a test can observe a live run for two conversations at once on
// the wire. ONLINE: the harness double's manual turn delivery publishes display
// ops on demand, so the same independence rules are pinned on the real harness
// stream: both conversations run, switching restores the live overlay, Stop owns
// only its own run, and a background completion never paints the open chat. B1's
// background-failure destination is pinned here too (the sidebar row and the
// keyed draft/error must survive a navigation away).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Dashboard } from '@rightless/dashboards';
import {
    CHAT_CELLS_SERVICE,
    CHAT_MESSAGE_CANCEL_COMMAND,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_PRELOAD_SERVICE,
    CHAT_PRELOAD_SET_COMMAND,
    CHAT_RUNTIME_SERVICE,
    CHAT_SESSION_RENAME_COMMAND,
    CHAT_SESSION_SELECT_COMMAND,
    CHAT_SESSIONS_STATE,
    type ChatCells,
    type ChatPreloadFeed,
    type ChatSession
} from '../contract';
import type { ChatRuntime } from '../runtime';
import {
    createTestChat,
    installFetch,
    installHarness,
    jsonResponse,
    recordFixture,
    resetStorage,
    seedSettings,
    seedTrackedIds,
    TEST_PROVIDER_URL,
    type HarnessTransport
} from './harness';
import { readLocalConversations, upsertLocalConversation } from '../../api/offline';

const PROVIDER_MODELS = `${TEST_PROVIDER_URL}/models`;
const PROVIDER_COMPLETIONS = `${TEST_PROVIDER_URL}/chat/completions`;

const catalogRoute = {
    match: (url: string) => url === PROVIDER_MODELS,
    reply: () => jsonResponse(200, { object: 'list', data: [{ id: 'alpha/flash' }] })
};

const emptyListRoute = {
    match: (url: string) => url.startsWith('http://storage.test'),
    reply: () => jsonResponse(200, { conversations: [] })
};

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((settle) => {
        resolve = settle;
    });
    return { promise, resolve };
};

function abortError(): Error & { name: string } {
    const error = new Error('The operation was aborted.') as Error & { name: string };
    error.name = 'AbortError';
    return error;
}

/**
 * A two-frame SSE stream whose SECOND frame waits on `gate`. The first frame is
 * delivered immediately, so a test can observe "this conversation is streaming"
 * before either run is allowed to finish. The reader honours the abort signal the
 * provider passes, exactly like undici.
 */
function gatedStream(
    first: string,
    rest: string,
    gate: Promise<void>,
    signal: AbortSignal | null
): Response {
    const frames = [first, rest].map(
        (content) =>
            `data: ${JSON.stringify({
                choices: [{ delta: { content }, finish_reason: null }]
            })}\n\n`
    );
    const bytes = frames.map((frame) => new TextEncoder().encode(frame));
    let cursor = 0;
    let cancelled = false;
    const aborted = (): boolean => cancelled || signal?.aborted === true;

    return {
        ok: true,
        status: 200,
        json: async () => ({}),
        body: {
            getReader: () => ({
                read: async (): Promise<{ done: boolean; value?: Uint8Array }> => {
                    if (aborted()) throw abortError();
                    if (cursor >= bytes.length) return { done: true };
                    if (cursor > 0) await gate;
                    if (aborted()) throw abortError();
                    const value = bytes[cursor];
                    cursor += 1;
                    return { done: false, value };
                },
                cancel: async (): Promise<void> => {
                    cancelled = true;
                }
            })
        }
    } as unknown as Response;
}

describe('R3 — two conversations run independently (offline)', () => {
    let instance: Dashboard | null = null;

    beforeEach(() => resetStorage());

    afterEach(() => {
        instance?.dispose();
        instance = null;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    // The offline store mints its id through `crypto.randomUUID`; pinning it makes
    // the materialized pending record's id an exact literal in every assertion.
    const pinOfflineId = (id: string): void => {
        vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue(
            id as ReturnType<typeof globalThis.crypto.randomUUID>
        );
    };

    it('streams A, switches to B, runs B, stops B, and returns to A intact', async () => {
        pinOfflineId('00000000-0000-4000-8000-00000000000a');
        const recordB = recordFixture('conv-b', {
            title: 'Chat B',
            messages: [{ role: 'user', content: 'B question' }],
            model: 'alpha/flash'
        });
        seedSettings('offline', TEST_PROVIDER_URL);
        upsertLocalConversation(recordB);
        const gateA = deferred();
        const gateB = deferred();
        let calls = 0;
        const double = installFetch([
            catalogRoute,
            {
                match: (url: string) => url === PROVIDER_COMPLETIONS,
                reply: (_url: string, init?: RequestInit) => {
                    calls += 1;
                    return calls === 1
                        ? gatedStream('A1', 'A2', gateA.promise, init?.signal ?? null)
                        : gatedStream('B1', 'B2', gateB.promise, init?.signal ?? null);
                }
            },
            emptyListRoute
        ]);
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        const runtime = instance.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));

        // ——— A: a first send, kept running —————————————————————————————
        cells.draft.set('A question');
        const sendA = instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('A1'));
        const aId = runtime.surface().replace('session:', '');
        expect(aId).toBe('00000000-0000-4000-8000-00000000000a');
        expect(cells.pending.get()).toEqual({ text: 'A question', at: expect.any(Number) });

        // ——— switch to B: B is IDLE and owns no A overlay ————————————————
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-b');
        expect(cells.activeSessionId.get()).toBe('conv-b');
        expect(cells.streaming.get()).toBe('');
        expect(cells.pending.get()).toBeNull();
        expect(cells.status.get()).toBe('idle');
        expect(cells.draft.get()).toBe('');

        // A keeps running in its own key.
        expect(runtime.runForSession(aId)).not.toBeNull();

        // ——— B: a second, independent send ——————————————————————————————
        cells.draft.set('B question');
        const sendB = instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('B1'));
        expect(cells.status.get()).toBe('sending');

        // Stop owns only B. The second stop is a no-op, and A is untouched.
        expect(instance.execute<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND)).toBe(true);
        expect(instance.execute<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND)).toBe(false);
        // The stop flagged the run synchronously; the reader is held between the
        // two frames, so release the wire NOW. It wakes, sees the aborted signal
        // and rejects — awaiting `sendB` before this would deadlock the scenario.
        gateB.resolve();
        await sendB;

        expect(cells.draft.get()).toBe('B question');
        expect(cells.streaming.get()).toBe('');
        expect(cells.pending.get()).toBeNull();
        expect(cells.status.get()).toBe('idle');
        expect(runtime.runForSession(aId)).not.toBeNull();

        // ——— back to A: the live overlay and pending text are restored ————
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, aId);
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('A1'));
        expect(cells.pending.get()).toEqual({ text: 'A question', at: expect.any(Number) });
        expect(cells.error.get()).toBe('');
        expect(cells.status.get()).toBe('sending');

        // A finishes while the operator is looking at it.
        gateA.resolve();
        await sendA;

        const conversations = readLocalConversations();
        expect(conversations[aId].messages).toEqual([
            { role: 'user', content: 'A question' },
            { role: 'assistant', content: 'A1A2', model: 'alpha/flash' }
        ]);
        // B's cancel persisted nothing: its seeded history is byte-identical.
        expect(conversations['conv-b'].messages).toEqual([
            { role: 'user', content: 'B question' }
        ]);
        expect(cells.activeSessionId.get()).toBe(aId);
        expect(cells.pending.get()).toBeNull();
        expect(cells.status.get()).toBe('idle');
        // Both rows are addressable in the sidebar; the first send migrated the
        // new-chat gesture onto its created id.
        expect(cells.sessions.get().map((row) => row.conversationId).sort()).toEqual(
            ['conv-b', aId].sort()
        );
        expect(runtime.runForSession(aId)).toBeNull();
        expect(double.callsFor(PROVIDER_COMPLETIONS)).toHaveLength(2);
    });

    it('preloads B and renames B while A is still streaming', async () => {
        pinOfflineId('00000000-0000-4000-8000-00000000000b');
        const recordB = recordFixture('conv-b', {
            title: 'Chat B',
            messages: [{ role: 'user', content: 'B question' }],
            model: 'alpha/flash'
        });
        const recordSource = recordFixture('conv-source', {
            title: 'Source',
            messages: [{ role: 'user', content: 'Source question' }],
            model: 'alpha/flash'
        });
        seedSettings('offline', TEST_PROVIDER_URL);
        upsertLocalConversation(recordB);
        upsertLocalConversation(recordSource);
        const gateA = deferred();
        const double = installFetch([
            catalogRoute,
            {
                match: (url: string) => url === PROVIDER_COMPLETIONS,
                reply: (_url: string, init?: RequestInit) =>
                    gatedStream('A1', 'A2', gateA.promise, init?.signal ?? null)
            },
            emptyListRoute
        ]);
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        const runtime = instance.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        const preload = instance.service<ChatPreloadFeed>(CHAT_PRELOAD_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));

        cells.draft.set('A question');
        const sendA = instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('A1'));
        const aId = runtime.surface().replace('session:', '');
        expect(aId).toBe('00000000-0000-4000-8000-00000000000b');

        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-b');
        expect(runtime.runForSession(aId)).not.toBeNull();

        // A run in A must not gate a preload edit on B.
        const applied = await instance.execute<
            { targetId: string; sourceId: string },
            Promise<boolean>
        >(CHAT_PRELOAD_SET_COMMAND, { targetId: 'conv-b', sourceId: 'conv-source' });
        expect(applied).toBe(true);
        expect(preload.get().bindings['conv-b']).toEqual({ sourceId: 'conv-source' });

        // Nor a rename of B: both writes are scoped to B's own key.
        await instance.execute(CHAT_SESSION_RENAME_COMMAND, {
            sessionId: 'conv-b',
            title: 'Renamed while A ran'
        });
        expect(
            cells.sessions.get().find((row) => row.conversationId === 'conv-b')?.title
        ).toBe('Renamed while A ran');
        expect(runtime.runForSession(aId)).not.toBeNull();
        expect(cells.streaming.get()).toBe('');
        expect(cells.pending.get()).toBeNull();

        gateA.resolve();
        await sendA;
        expect(double.callsFor(PROVIDER_COMPLETIONS)).toHaveLength(1);
    });

    // B1 (background failure): the operator starts a FIRST send in A, opens B while
    // the provider is still deciding, and the provider then fails. Pre-B1 the
    // rollback deleted A's empty pending record, so the restored draft lived in a
    // `session:<id>` entry no sidebar row could select — the input was unreachable
    // unless some later New chat happened to mint the same key (it never does).
    // The kept row is the destination; B stays byte-identical and never sees A's
    // draft or A's keyed error.
    it('keeps a background failed first send recoverable on its own row (B1)', async () => {
        pinOfflineId('00000000-0000-4000-8000-00000000000c');
        const recordB = recordFixture('conv-b', {
            title: 'Chat B',
            messages: [{ role: 'user', content: 'B question' }],
            model: 'alpha/flash'
        });
        seedSettings('offline', TEST_PROVIDER_URL);
        upsertLocalConversation(recordB);
        const gate = deferred();
        // The failure is held until the test has opened B: this is a background
        // failure, not a failure the operator watched happen.
        const double = installFetch([
            catalogRoute,
            {
                match: (url: string) => url === PROVIDER_COMPLETIONS,
                reply: async () => {
                    await gate.promise;
                    return jsonResponse(500, { error: "Model 'alpha/flash' not found" });
                }
            },
            emptyListRoute
        ]);
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        const runtime = instance.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));

        cells.draft.set('A question');
        const sendA = instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        // The pending bubble proves the composer was cleared and the send owns A;
        // the surface migration proves the pending record now exists and is the
        // row the failure will restore onto.
        await vi.waitFor(() =>
            expect(cells.pending.get()).toEqual({ text: 'A question', at: expect.any(Number) })
        );
        await vi.waitFor(() =>
            expect(runtime.surface()).toBe(
                'session:00000000-0000-4000-8000-00000000000c'
            )
        );
        const aId = runtime.surface().replace('session:', '');
        expect(aId).toBe('00000000-0000-4000-8000-00000000000c');

        // ——— the operator moves to B while A is still in flight —————————————
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-b');
        expect(cells.activeSessionId.get()).toBe('conv-b');
        expect(cells.transcript.get()).toEqual([{ role: 'user', content: 'B question' }]);

        gate.resolve();
        await sendA;

        // B is untouched: no draft, no error, its own transcript.
        expect(cells.activeSessionId.get()).toBe('conv-b');
        expect(cells.draft.get()).toBe('');
        expect(cells.error.get()).toBe('');
        expect(cells.transcript.get()).toEqual([{ role: 'user', content: 'B question' }]);
        expect(cells.pending.get()).toBeNull();
        expect(cells.status.get()).toBe('idle');

        // A keeps an EMPTY PENDING row in the sidebar: the selectable destination.
        const keptRow = cells.sessions
            .get()
            .find((row) => row.conversationId === aId);
        expect(keptRow).toMatchObject({
            conversationId: aId,
            title: 'New conversation',
            status: 'pending',
            messageCount: 0
        });
        // Nothing was persisted into A by the failed turn.
        expect(readLocalConversations()[aId].messages).toEqual([]);
        expect(readLocalConversations()[aId].status).toBe('pending');

        // ——— opening A restores text and the keyed banner, not B's ————————
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, aId);
        expect(cells.activeSessionId.get()).toBe(aId);
        expect(cells.draft.get()).toBe('A question');
        expect(cells.error.get()).toBe("Model 'alpha/flash' not found");
        expect(cells.transcript.get()).toEqual([]);
        expect(cells.pending.get()).toBeNull();
        // The draft/error are keyed to A, so the retry destination is the record.
        expect(runtime.snapshot(runtime.activeKey())).toMatchObject({
            draft: 'A question',
            error: "Model 'alpha/flash' not found"
        });

        // ——— back to B: A's draft and banner do not follow ————————————————
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-b');
        expect(cells.draft.get()).toBe('');
        expect(cells.error.get()).toBe('');
        expect(cells.transcript.get()).toEqual([{ role: 'user', content: 'B question' }]);
        expect(double.callsFor(PROVIDER_COMPLETIONS)).toHaveLength(1);
    });
});

describe('R3 — two conversations run independently (online)', () => {
    let instance: Dashboard | null = null;

    beforeEach(() => resetStorage());

    afterEach(() => {
        instance?.dispose();
        instance = null;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    /** The turn ids the client subscribed to, sorted (the double records frames). */
    const turnScopes = (transport: HarnessTransport): string[] =>
        Array.from(
            new Set(
                transport
                    .clientFrames()
                    .filter((frame) => frame.type === 'subscribe' && frame.scope === 'turn')
                    .map((frame) => frame.turn_id as string)
            )
        ).sort();

    /** The canonical three-op opening every manual turn display uses. */
    const turnOps = (turnId: string, text: string) => [
        {
            op: 'section:open',
            turnId,
            section: { id: `sec-${turnId}`, rank: 'A', agent: 'instruct' }
        },
        {
            op: 'node:insert',
            turnId,
            sectionId: `sec-${turnId}`,
            node: { id: `node-${turnId}`, kind: 'text', text: '' }
        },
        {
            op: 'node:append',
            turnId,
            sectionId: `sec-${turnId}`,
            nodeId: `node-${turnId}`,
            delta: text
        }
    ];

    // A REAL online A/B concurrency case: two submits on one harness stream,
    // paced independently, with a background completion and a Stop that owns only
    // its own run. The instructions are the two error-prone halves of R3 — a
    // background settle repainting the open chat, and Stop reaching a sibling.
    it('streams A and B independently, stops only B, and completes A in the background', async () => {
        const recordA = recordFixture('conv-a', {
            title: 'Chat A',
            messages: [{ role: 'user', content: 'A earlier' }]
        });
        const recordB = recordFixture('conv-b', {
            title: 'Chat B',
            messages: [{ role: 'user', content: 'B earlier' }]
        });
        seedTrackedIds(['conv-a', 'conv-b']);
        const transport = installHarness({
            records: [recordA, recordB],
            models: ['alpha/flash'],
            reply: 'Committed reply',
            // Manual delivery: every delta is published by this test, so the two
            // conversations' buffers are paced independently.
            turnDelivery: 'manual'
        });
        instance = createTestChat({ pollIntervalMs: 60_000 });
        const dashboard = instance;
        const cells = dashboard.service<ChatCells>(CHAT_CELLS_SERVICE);
        const runtime = dashboard.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        const rows = (): readonly { conversationId: string }[] =>
            dashboard.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get();

        await vi.waitFor(() =>
            expect(rows().map((row) => row.conversationId)).toEqual(['conv-a', 'conv-b'])
        );

        // ——— A: select, send, and stay in flight ——————————————————————————
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-a');
        expect(cells.transcript.get()).toEqual([{ role: 'user', content: 'A earlier' }]);
        cells.draft.set('A live question');
        const sendA = dashboard.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() =>
            expect(cells.pending.get()).toEqual({ text: 'A live question', at: expect.any(Number) })
        );

        // ——— switch to B while A follows, then start B ————————————————————
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-b');
        expect(cells.activeSessionId.get()).toBe('conv-b');
        expect(runtime.runForSession('conv-a', 'online')).not.toBeNull();
        expect(cells.streaming.get()).toBe('');
        expect(cells.pending.get()).toBeNull();

        cells.draft.set('B live question');
        const sendB = dashboard.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() =>
            expect(cells.pending.get()).toEqual({ text: 'B live question', at: expect.any(Number) })
        );

        // Both turns exist server-side even though neither has a terminal row.
        // A's submit was the first task (turn-1), B's the second (turn-2).
        await vi.waitFor(() => expect(turnScopes(transport)).toEqual(['turn-1', 'turn-2']));
        expect(transport.recordOf('conv-a')?.messages).toEqual([
            { role: 'user', content: 'A earlier' },
            { role: 'user', content: 'A live question' },
            { role: 'assistant', content: 'Committed reply' }
        ]);

        // ——— paced deltas: A's op lands while B is open and paints nothing ——
        transport.publishOps({
            sessionId: 'conv-a',
            turnId: 'turn-1',
            ops: turnOps('turn-1', 'A partial')
        });
        // Observable only on A, after switching there.
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-a');
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('A partial'));
        expect(cells.pending.get()).toEqual({ text: 'A live question', at: expect.any(Number) });

        // Back to B: A's live buffer belongs to A's key only.
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-b');
        expect(cells.streaming.get()).toBe('');
        transport.publishOps({
            sessionId: 'conv-b',
            turnId: 'turn-2',
            ops: turnOps('turn-2', 'B partial')
        });
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('B partial'));

        // ——— Stop owns only B ————————————————————————————————————————————
        expect(dashboard.execute<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND)).toBe(true);
        expect(dashboard.execute<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND)).toBe(false);
        await sendB;
        expect(cells.draft.get()).toBe('B live question');
        expect(cells.streaming.get()).toBe('');
        expect(cells.pending.get()).toBeNull();
        expect(cells.status.get()).toBe('idle');
        expect(runtime.runForSession('conv-a', 'online')).not.toBeNull();

        // The harness commits a submitted turn server-side even before it settles,
        // so the OPEN chat legitimately shows B's committed pair here. Capture that
        // exact reference: A's background settle must not replace it.
        const openTranscript = cells.transcript.get();
        expect(openTranscript).toEqual([
            { role: 'user', content: 'B earlier' },
            { role: 'user', content: 'B live question' },
            { role: 'assistant', content: 'Committed reply' }
        ]);

        // ——— A completes in the BACKGROUND while B is open ————————————————
        transport.settleTurn({ sessionId: 'conv-a', turnId: 'turn-1' });
        await sendA;

        // The open chat is still B and was never repainted by A's settle — not even
        // with an equal-valued array.
        expect(cells.activeSessionId.get()).toBe('conv-b');
        expect(cells.transcript.get()).toBe(openTranscript);
        expect(cells.streaming.get()).toBe('');
        expect(cells.pending.get()).toBeNull();
        expect(cells.error.get()).toBe('');
        expect(cells.status.get()).toBe('idle');

        // A's SIDEBAR row followed its canonical record; B's row is unchanged.
        const rowA = rows().find((row) => row.conversationId === 'conv-a');
        expect(rowA).toMatchObject({ status: 'complete', messageCount: 3 });
        expect(rows().find((row) => row.conversationId === 'conv-b')).toMatchObject({
            status: 'complete',
            messageCount: 1
        });

        // ——— returning to A adopts the canonical transcript ——————————————
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-a');
        expect(cells.transcript.get()).toEqual([
            { role: 'user', content: 'A earlier' },
            { role: 'user', content: 'A live question' },
            { role: 'assistant', content: 'Committed reply' }
        ]);
        expect(cells.streaming.get()).toBe('');
        expect(cells.draft.get()).toBe('');
        expect(cells.pending.get()).toBeNull();
        // The stopped run's retry text is keyed to B, untouched by the return.
        expect(
            runtime.snapshot(runtime.keyFor('online', runtime.sessionSurface('conv-b'))).draft
        ).toBe('B live question');
    });
});
