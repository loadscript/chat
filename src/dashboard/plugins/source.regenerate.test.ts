// W3 — replace-only regeneration of one assistant turn, through the REAL source
// plugin and composition. Only the ONLINE regenerate route module is mocked (its
// HTTP client is W2's tested module); the offline half runs the real SSE reader,
// the real local store and the real history-write path.
//
// The rules pinned here:
//   - the model context is EXACTLY the transcript before the target;
//   - only the target changes, every later message survives untouched;
//   - `chat.regeneratingIndex` names the target while `chat.streaming` carries
//     the accumulated replacement text;
//   - the composer draft/attachments are never read or written;
//   - the online path re-reads and adopts the canonical record (no client PUT),
//     while the offline path persists the full array through the local store;
//   - cancel/failure leave the transcript unchanged and clear the live state.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Dashboard } from '@rightless/dashboards';
import {
    CHAT_CELLS_SERVICE,
    CHAT_ERROR_EVENT,
    CHAT_MESSAGE_CANCEL_COMMAND,
    CHAT_MESSAGE_DELETE_COMMAND,
    CHAT_MESSAGE_REGENERATE_COMMAND,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_MESSAGE_UPDATE_COMMAND,
    CHAT_MODE_STATE,
    CHAT_PROVIDER_BASE_STATE,
    CHAT_STREAM_CANCELLED_EVENT,
    CHAT_STREAM_COMPLETED_EVENT,
    CHAT_STREAM_DELTA_EVENT,
    CHAT_STREAM_STARTED_EVENT,
    CHAT_SYSTEM_SAVE_COMMAND,
    CHAT_TRANSCRIPT_UPDATED_EVENT,
    type ChatCells,
    type ChatDraftAttachment,
    type ChatMessage,
    type ChatMode
} from '../contract';
import type {
    HarnessRegenerationOptions,
    HarnessRegenerationResult
} from '../../api/regenerate';
import type { HarnessTranscriptMessage } from '../../api/harness';
import {
    deleteLocalConversation,
    getLocalConversation,
    upsertLocalConversation
} from '../../api/offline';
import {
    CONVERSATION_CHANGED_WHILE_REGENERATING,
    CONVERSATION_MISSING_WHILE_REGENERATING,
    OFFLINE_BASE_REQUIRED
} from './source';
import { createConversationStore } from '../services/conversations';
import {
    createTestChat,
    errorResponse,
    installHarness,
    jsonResponse,
    payloadsOf,
    recordEvents,
    recordFixture,
    resetStorage,
    seedModel,
    seedSettings,
    seedTrackedIds,
    sseDelta,
    SSE_DONE,
    TEST_PROVIDER_URL,
    type HarnessTransport
} from './harness';

// The ONLINE route client is the only network call this suite cannot run live
// (the harness double has no regenerate route; its transcript rows carry no
// durable message ids). The module is mocked so the source plugin's own
// orchestration — index resolution, thread resolve, canonical re-read, events —
// stays the real code under test.
const { regenerateMock } = vi.hoisted(() => ({ regenerateMock: vi.fn() }));
vi.mock('../../api/regenerate', () => ({ regenerateHarnessMessage: regenerateMock }));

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

/** One regeneration call captured from the mocked online route. */
const captureRegeneration = () => {
    const pending = deferred<HarnessRegenerationResult>();
    let captured: HarnessRegenerationOptions | null = null;
    regenerateMock.mockImplementation((options: HarnessRegenerationOptions) => {
        captured = options;
        return pending.promise;
    });
    return {
        pending,
        options: (): HarnessRegenerationOptions => {
            if (captured === null) throw new Error('regenerateHarnessMessage was not called');
            return captured;
        }
    };
};

const ATTACHMENTS: readonly ChatDraftAttachment[] = Object.freeze([
    {
        id: 'attachment-1',
        kind: 'image',
        marker: '[shot]',
        name: 'shot.png',
        mime: 'image/png',
        size: 12,
        data: 'iVBORw0KGgoAAAAA'
    }
]);

/** The pre-regeneration transcript every online scenario starts from. */
const ONLINE_TRANSCRIPT: readonly ChatMessage[] = Object.freeze([
    { role: 'user', content: 'Question one' },
    { role: 'assistant', content: 'Old answer' },
    { role: 'user', content: 'Question two' },
    { role: 'assistant', content: 'Later answer' }
]);

/** The middle assistant (index 1) plus the later pair that must not move. */
const ONLINE_MIDDLE: readonly ChatMessage[] = ONLINE_TRANSCRIPT;

const onlineRecord = (messages: readonly ChatMessage[]) =>
    recordFixture('conv-1', {
        title: 'Question one',
        model: 'alpha/flash',
        messages: messages.map((message) => ({ ...message }))
    });

type PassthroughRoute = NonNullable<
    Parameters<typeof installHarness>[0]['passthrough']
>[number];

/**
 * A streamed response that waits between frames AND honours the caller's abort
 * signal, like undici: the offline cancel case can observe a delta, abort, and
 * assert that the partial text reached the surface but nothing was persisted.
 * Copied from source.test.ts's local helper (not exported by that file).
 */
function pacedStream(frames: readonly string[], signal: AbortSignal | null): Response {
    const bytes = frames.map((frame) => new TextEncoder().encode(frame));
    let cursor = 0;
    let cancelled = false;
    const aborted = () => cancelled || signal?.aborted === true;
    return {
        ok: true,
        status: 200,
        json: async () => ({}),
        body: {
            getReader: () => ({
                read: async (): Promise<{ done: boolean; value?: Uint8Array }> => {
                    if (aborted()) throw abortError();
                    await new Promise((resolve) => setTimeout(resolve, 25));
                    if (aborted()) throw abortError();
                    if (cursor >= bytes.length) return { done: true };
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

/**
 * A stream that answers its FIRST frame immediately and holds every later read
 * until `gate` resolves. This makes "the stream is still in flight" deterministic:
 * the test can observe the first delta, perform its own storage/command actions,
 * and only then let the generator finish. Copied shape from `pacedStream`, with a
 * caller-controlled gate instead of a timer.
 */
function gatedStream(
    first: string,
    rest: string,
    gate: Promise<void>,
    signal: AbortSignal | null
): Response {
    const bytes = [first, rest].map((frame) => new TextEncoder().encode(frame));
    let cursor = 0;
    let cancelled = false;
    const aborted = () => cancelled || signal?.aborted === true;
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

/** The platform abort shape undici/jsdom surface: a DOMException named AbortError. */
function abortError(): Error & { name: string } {
    const error = new Error('The operation was aborted.') as Error & { name: string };
    error.name = 'AbortError';
    return error;
}

describe('chat source — regenerate online (W3)', () => {
    let instance: Dashboard | null = null;
    let transport: HarnessTransport | null = null;

    beforeEach(() => {
        resetStorage();
        regenerateMock.mockReset();
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        transport = null;
        vi.unstubAllGlobals();
    });

    /** Build the composition against a canonical record, then open it. */
    const openOnline = async (
        transcript: readonly ChatMessage[] = ONLINE_MIDDLE,
        canonical: readonly ChatMessage[] = transcript,
        // Extra routes in front of the harness double (one case injects a failing
        // transcript read; the harness's own `readErrors` applies to every
        // session sub-read, which would fail the thread resolve first).
        passthrough?: NonNullable<Parameters<typeof installHarness>[0]['passthrough']>
    ): Promise<{ cells: ChatCells; events: ReturnType<typeof recordEvents> }> => {
        // The online sidebar is scoped to this browser's tracked ids; without the
        // seed the mount listing answers [] and the row assertion below would be
        // waiting on a conversation the double filters away.
        seedTrackedIds(['conv-1']);
        transport = installHarness({
            records: [onlineRecord(canonical)],
            models: ['alpha/flash'],
            ...(passthrough === undefined ? {} : { passthrough })
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        await vi.waitFor(() =>
            expect(cells.sessions.get().map((row) => row.conversationId)).toEqual(['conv-1'])
        );
        await vi.waitFor(() => expect(cells.status.get()).toBe('idle'));

        cells.activeSessionId.set('conv-1');
        cells.transcript.set(Object.freeze(transcript.map((message) => ({ ...message }))));
        // The target starts folded and open in the editor: regeneration must expand
        // it and close that editor, while leaving the OTHER fold (index 0) alone.
        cells.collapsedTurns.set(Object.freeze([0, 1]));
        cells.editingIndex.set(1);
        cells.draft.set('composer draft');
        cells.attachments.set(ATTACHMENTS);

        const events = recordEvents(instance, [
            CHAT_STREAM_STARTED_EVENT,
            CHAT_STREAM_DELTA_EVENT,
            CHAT_STREAM_COMPLETED_EVENT,
            CHAT_STREAM_CANCELLED_EVENT,
            CHAT_TRANSCRIPT_UPDATED_EVENT,
            CHAT_ERROR_EVENT
        ]);
        return { cells, events };
    };

    it('streams a middle assistant replacement, then adopts the canonical re-read', async () => {
        const { cells, events } = await openOnline(ONLINE_MIDDLE, [
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'NEW ANSWER' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer' }
        ]);
        const { pending, options } = captureRegeneration();

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );

        await vi.waitFor(() => expect(cells.regeneratingIndex.get()).toBe(1));
        await vi.waitFor(() => expect(regenerateMock).toHaveBeenCalledTimes(1));
        const captured = options();
        const { signal, onDelta, onReset, ...fixed } = captured;
        // The PROJECTED index is what the client receives; W2 maps it to the raw
        // message id itself. The thread is the conversation's one host thread, and
        // the stale-selection guard carries the content the row displayed.
        expect(fixed).toEqual({
            sessionId: 'conv-1',
            threadId: 'thread-1',
            messageIndex: 1,
            expectedContent: 'Old answer',
            model: 'alpha/flash'
        });
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(false);
        expect(typeof onDelta).toBe('function');
        expect(typeof onReset).toBe('function');

        // Live state: target set, tail buffer empty, no user bubble, editor closed,
        // target expanded, other fold untouched, composer untouched.
        expect(cells.status.get()).toBe('sending');
        expect(cells.streaming.get()).toBe('');
        expect(cells.pending.get()).toBeNull();
        expect(cells.editingIndex.get()).toBe(null);
        expect(cells.collapsedTurns.get()).toEqual([0]);
        expect(cells.draft.get()).toBe('composer draft');
        expect(cells.attachments.get()).toBe(ATTACHMENTS);
        expect(payloadsOf(events, CHAT_STREAM_STARTED_EVENT)).toEqual([
            { sessionId: 'conv-1', requestId: 'request-1' }
        ]);

        onDelta!('NEW');
        expect(cells.streaming.get()).toBe('NEW');
        // A `reset` frame restarts the answer: the live buffer clears and observers
        // receive a '' snapshot rather than keeping stale text.
        onReset!();
        expect(cells.streaming.get()).toBe('');
        onDelta!('NEW ANSWER');
        expect(cells.streaming.get()).toBe('NEW ANSWER');
        expect(payloadsOf(events, CHAT_STREAM_DELTA_EVENT)).toEqual([
            { sessionId: 'conv-1', requestId: 'request-1', text: 'NEW' },
            { sessionId: 'conv-1', requestId: 'request-1', text: '' },
            { sessionId: 'conv-1', requestId: 'request-1', text: 'NEW ANSWER' }
        ]);

        // The server wrote the replacement; the canonical read is what the pane
        // adopts. The harness projection carries role/content only.
        pending.resolve({ content: 'NEW ANSWER', aborted: false, revision: 2 });
        await run;

        expect(cells.transcript.get()).toEqual([
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'NEW ANSWER' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer' }
        ]);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.streaming.get()).toBe('');
        expect(cells.status.get()).toBe('idle');
        expect(cells.pending.get()).toBe(null);
        expect(cells.draft.get()).toBe('composer draft');
        expect(cells.attachments.get()).toBe(ATTACHMENTS);
        expect(cells.collapsedTurns.get()).toEqual([0]);
        expect(payloadsOf(events, CHAT_STREAM_COMPLETED_EVENT)).toEqual([
            { sessionId: 'conv-1', requestId: 'request-1', text: 'NEW ANSWER' }
        ]);
        expect(payloadsOf(events, CHAT_TRANSCRIPT_UPDATED_EVENT)).toEqual([
            { sessionId: 'conv-1', turnCount: 4 }
        ]);
        // No client-side history write online: the regenerate route owns the raw
        // transcript, and `ConversationStore.replace` is a lossy whole-PUT.
        expect(transport!.calls().filter((call) => call.method === 'PUT')).toEqual([]);
        // N-T3: an unchanged pick writes no model either — `alpha/flash` already is
        // the conversation's last-used model.
        expect(transport!.calls().filter((call) => call.method === 'PATCH')).toEqual([]);
    });

    it('saves only the entry-agent model after a successful regeneration and never rewrites the raw transcript', async () => {
        // The raw transcript the server's regenerate route committed: a completed
        // tool call/result pair, reasoning and durable message ids — exactly the
        // metadata a projected `ChatMessage` has no field for. A model save that
        // went through `store.replace` would PUT the PROJECTION of this document
        // and irreversibly drop all of it.
        const raw: HarnessTranscriptMessage[] = [
            { role: 'user', content: 'Question one', messageId: 'msg-1' },
            {
                role: 'assistant',
                content: 'NEW ANSWER',
                reasoning: 'I should answer directly',
                reasoningIncluded: false,
                toolCalls: [{ id: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' }],
                messageId: 'msg-2'
            },
            {
                role: 'tool',
                content: 'file body',
                toolCallId: 'call-1',
                name: 'read',
                messageId: 'msg-3'
            },
            { role: 'user', content: 'Question two', messageId: 'msg-4' },
            { role: 'assistant', content: 'Later answer', reasoning: 'final thought', messageId: 'msg-5' }
        ];
        // A JSON copy of the seed: the assertion below proves no request rewrote it.
        const rawSnapshot: unknown = JSON.parse(JSON.stringify(raw));
        // The canonical reads answer this RAW document; the pane's transcript is its
        // projection (the tool row is dropped and no reasoning/toolCalls/messageId
        // is copied onto a `ChatMessage`).
        const { cells } = await openOnline(ONLINE_MIDDLE, ONLINE_MIDDLE, [
            {
                match: (url, method) =>
                    method === 'GET' && url.includes('/transcript/messages'),
                reply: () =>
                    jsonResponse(200, {
                        items: raw,
                        next_cursor: null,
                        revision: 1,
                        limit: 100,
                        thread_id: 'thread-1',
                        agent: 'instruct',
                        transcript_state: 'ok',
                        total: raw.length
                    })
            }
        ]);
        const { pending, options } = captureRegeneration();
        // The picker moved to a model this conversation has not run yet: exactly the
        // "regenerate with another model" gap.
        cells.model.set('beta/new');

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.regeneratingIndex.get()).toBe(1));
        await vi.waitFor(() => expect(regenerateMock).toHaveBeenCalledTimes(1));
        expect(options().model).toBe('beta/new');

        pending.resolve({ content: 'NEW ANSWER', aborted: false, revision: 2 });
        await run;

        // N-T6: the model save is EXACTLY one entry-agent metadata PATCH — the same
        // write the send handshake uses. There is NO transcript PUT at all: the
        // route's raw document (tool row, toolCalls, reasoning, messageIds) stays
        // canonical, and the client only reads it for the record.
        const writes = transport!
            .calls()
            .filter((call) => call.method === 'PUT' || call.method === 'PATCH')
            .map((call) => [call.method, call.url, call.body]);
        expect(writes).toEqual([
            [
                'PATCH',
                '/v1/harness/sessions/conv-1',
                { agent_models: { instruct: 'beta/new' } }
            ]
        ]);
        expect(transport!.calls().filter((call) => call.method === 'PUT')).toEqual([]);
        // The model save is a PURE metadata PATCH: the entry identity was warmed in
        // parallel with the generation, so the four calls immediately before it are
        // the canonical adoption read (session, threads, transcript, usage) — no
        // definition read and no transcript-document revision read for the save.
        const callLog = transport!.calls().map((call) => `${call.method} ${call.url}`);
        const patchIndex = callLog.indexOf('PATCH /v1/harness/sessions/conv-1');
        expect(callLog.slice(patchIndex - 4, patchIndex + 1)).toEqual([
            'GET /v1/harness/sessions/conv-1',
            'GET /v1/harness/sessions/conv-1/threads?limit=100',
            'GET /v1/harness/sessions/conv-1/threads/thread-1/transcript/messages?limit=100',
            'GET /v1/harness/sessions/conv-1/usage',
            'PATCH /v1/harness/sessions/conv-1'
        ]);
        // The refresh after the PATCH is a read-only canonical re-read: no second
        // definition resolve, no transcript write.
        expect(callLog.slice(patchIndex + 1, patchIndex + 5)).toEqual([
            'GET /v1/harness/sessions/conv-1',
            'GET /v1/harness/sessions/conv-1/threads?limit=100',
            'GET /v1/harness/sessions/conv-1/threads/thread-1/transcript/messages?limit=100',
            'GET /v1/harness/sessions/conv-1/usage'
        ]);
        // The raw seed is byte-identical: nothing rewrote the transcript document.
        expect(raw).toEqual(rawSnapshot);

        // The pane adopted the PROJECTION of the server's committed document (the
        // tool row is invisible to the three-role surface, and the assistant row
        // carries no reasoning/toolCalls).
        expect(cells.transcript.get()).toEqual([
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'NEW ANSWER' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer' }
        ]);
        // The only transcript requests are the two canonical record reads: the
        // adoption read after `done`, then the refresh read after the model PATCH.
        // No write exists, so no `if_revision` (transcript document) read precedes
        // one either.
        expect(
            transport!
                .calls()
                .filter((call) => call.method === 'GET' && call.url.includes('/transcript/messages'))
                .map((call) => call.url)
        ).toEqual([
            '/v1/harness/sessions/conv-1/threads/thread-1/transcript/messages?limit=100',
            '/v1/harness/sessions/conv-1/threads/thread-1/transcript/messages?limit=100'
        ]);

        // The refreshed canonical record (and therefore the sidebar summary) states
        // the saved model.
        expect(cells.sessions.get().map((row) => row.model)).toEqual(['beta/new']);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.status.get()).toBe('idle');

        // ANOTHER client of the same server (a fresh store) reads and lists the
        // conversation's model: the last-used model is now `beta/new`, and its own
        // canonical read still projects the SAME raw document.
        const other = createConversationStore('online', {});
        expect((await other.read('conv-1')).model).toBe('beta/new');
        expect((await other.list(['conv-1'])).map((row) => row.model)).toEqual(['beta/new']);
        expect(raw).toEqual(rawSnapshot);
    });

    it('does not repeat the model PATCH on the next send after a changed-model regeneration', async () => {
        // N-T6 cache seam: the regenerate saved `beta/new` through its own PATCH and
        // reported it to the provider client (`rememberModel`). The next normal send
        // of the SAME pick must therefore cost no second write; only the regenerate's
        // one PATCH may appear in the log.
        const regenerated: readonly ChatMessage[] = [
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'NEW ANSWER' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer' }
        ];
        const { cells } = await openOnline(ONLINE_MIDDLE, regenerated);
        const { pending } = captureRegeneration();
        cells.model.set('beta/new');

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.regeneratingIndex.get()).toBe(1));
        pending.resolve({ content: 'NEW ANSWER', aborted: false, revision: 2 });
        await run;

        // A normal send with the same pick: the handshake finds the cached model.
        cells.draft.set('Question three');
        await instance!.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(
            transport!
                .calls()
                .filter((call) => call.method === 'PATCH')
                .map((call) => [call.url, call.body])
        ).toEqual([
            [
                '/v1/harness/sessions/conv-1',
                { agent_models: { instruct: 'beta/new' } }
            ]
        ]);
        // The send still ran: one task submitted and the canonical record adopted.
        expect(transport!.callsFor('/tasks')).toHaveLength(1);
        expect(cells.status.get()).toBe('idle');
        expect(cells.draft.get()).toBe('');
    });

    it('does not mark another model used when the regeneration never completes', async () => {
        const { cells } = await openOnline();
        cells.model.set('beta/new');

        // A FAILED regeneration.
        regenerateMock.mockImplementation(() => Promise.reject(new Error('regenerate failed')));
        await instance!.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 1);
        expect(cells.error.get()).toBe('regenerate failed');

        // A CANCELLED regeneration of the same surface.
        const { pending } = captureRegeneration();
        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.regeneratingIndex.get()).toBe(1));
        expect(instance!.execute<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND)).toBe(true);
        pending.resolve({ content: 'PARTIAL', aborted: true, revision: 0 });
        await run;

        // Neither operation completed, so the conversation still records the model
        // it actually ran last: `alpha/flash`. No write of any kind was issued.
        expect(transport!.recordOf('conv-1')?.model).toBe('alpha/flash');
        expect(cells.sessions.get().map((row) => row.model)).toEqual(['alpha/flash']);
        expect(
            transport!.calls().filter((call) => call.method === 'PUT' || call.method === 'PATCH')
        ).toEqual([]);
    });

    it('regenerates the LAST assistant block too', async () => {
        const messages: readonly ChatMessage[] = [
            { role: 'user', content: 'Only question' },
            { role: 'assistant', content: 'Old last answer' }
        ];
        const { cells } = await openOnline(messages, [
            { role: 'user', content: 'Only question' },
            { role: 'assistant', content: 'New last answer' }
        ]);
        const { pending } = captureRegeneration();

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.regeneratingIndex.get()).toBe(1));
        pending.resolve({ content: 'New last answer', aborted: false, revision: 3 });
        await run;

        expect(cells.transcript.get()).toEqual([
            { role: 'user', content: 'Only question' },
            { role: 'assistant', content: 'New last answer' }
        ]);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.status.get()).toBe('idle');
    });

    it('cancel aborts the request and leaves the target and later rows unchanged', async () => {
        const { cells, events } = await openOnline();
        const { pending, options } = captureRegeneration();

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.regeneratingIndex.get()).toBe(1));
        await vi.waitFor(() => expect(regenerateMock).toHaveBeenCalledTimes(1));

        expect(instance!.execute<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND)).toBe(true);
        // The stop control aborts the SAME controller the route received.
        expect(options().signal?.aborted).toBe(true);

        pending.resolve({ content: 'PARTIAL', aborted: true, revision: 0 });
        await run;

        expect(cells.transcript.get()).toEqual(ONLINE_MIDDLE);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.streaming.get()).toBe('');
        expect(cells.status.get()).toBe('idle');
        expect(cells.pending.get()).toBe(null);
        expect(cells.draft.get()).toBe('composer draft');
        expect(cells.attachments.get()).toBe(ATTACHMENTS);
        expect(payloadsOf(events, CHAT_STREAM_CANCELLED_EVENT)).toEqual([
            { sessionId: 'conv-1', requestId: 'request-1', text: 'PARTIAL' }
        ]);
        expect(payloadsOf(events, CHAT_STREAM_COMPLETED_EVENT)).toEqual([]);
    });

    it('adopts the canonical conversation when the server committed before the stop landed', async () => {
        // The stop races the server's own commit: the abort arrives after the
        // replacement was written but before this client read `done`. The cancel
        // path re-reads the canonical record, so the committed row is adopted
        // instead of leaving the old answer visible until a reload.
        const { cells, events } = await openOnline();
        const { pending } = captureRegeneration();

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.regeneratingIndex.get()).toBe(1));
        await vi.waitFor(() => expect(regenerateMock).toHaveBeenCalledTimes(1));

        // The server wrote the replacement while this client was still rendering
        // the live row.
        transport!.putConversation(
            onlineRecord([
                { role: 'user', content: 'Question one' },
                { role: 'assistant', content: 'COMMITTED ANSWER' },
                { role: 'user', content: 'Question two' },
                { role: 'assistant', content: 'Later answer' }
            ])
        );

        expect(instance!.execute<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND)).toBe(true);
        pending.resolve({ content: 'PARTIAL', aborted: true, revision: 0 });
        await run;

        expect(cells.transcript.get()).toEqual([
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'COMMITTED ANSWER' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer' }
        ]);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.streaming.get()).toBe('');
        expect(cells.status.get()).toBe('idle');
        expect(payloadsOf(events, CHAT_STREAM_CANCELLED_EVENT)).toEqual([
            { sessionId: 'conv-1', requestId: 'request-1', text: 'PARTIAL' }
        ]);
        expect(payloadsOf(events, CHAT_STREAM_COMPLETED_EVENT)).toEqual([]);
    });

    it('reports a real failure and leaves the transcript unchanged', async () => {
        const { cells, events } = await openOnline();
        regenerateMock.mockImplementation(() => Promise.reject(new Error('regenerate failed')));

        await instance!.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 1);

        expect(cells.transcript.get()).toEqual(ONLINE_MIDDLE);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.streaming.get()).toBe('');
        expect(cells.status.get()).toBe('idle');
        expect(cells.error.get()).toBe('regenerate failed');
        expect(payloadsOf(events, CHAT_ERROR_EVENT)).toEqual([
            { message: 'regenerate failed', key: 'online\u0000session:conv-1' }
        ]);
        expect(cells.draft.get()).toBe('composer draft');
        expect(cells.attachments.get()).toBe(ATTACHMENTS);
    });

    it('patches the target locally when the post-done canonical re-read fails', async () => {
        const { cells, events } = await openOnline(ONLINE_MIDDLE, ONLINE_MIDDLE, [
            {
                match: (url, method) =>
                    method === 'GET' && url.includes('/transcript/messages'),
                reply: () => errorResponse(500, 'canonical read failed')
            }
        ]);
        const { pending } = captureRegeneration();

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.regeneratingIndex.get()).toBe(1));

        // The server's done frame is authoritative, but the follow-up read loses
        // the transcript. The pane must keep the whole transcript, patch only the
        // target from the streamed result, and report the read failure.
        pending.resolve({
            content: 'NEW ANSWER',
            aborted: false,
            revision: 4,
            model: 'beta/new'
        });
        await run;

        expect(cells.transcript.get()).toEqual([
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'NEW ANSWER', model: 'beta/new' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer' }
        ]);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.streaming.get()).toBe('');
        expect(cells.status.get()).toBe('idle');
        expect(payloadsOf(events, CHAT_STREAM_COMPLETED_EVENT)).toEqual([
            { sessionId: 'conv-1', requestId: 'request-1', text: 'NEW ANSWER' }
        ]);
        // The banner survives the completed event (the notices plugin clears
        // `chat.error` on success), so the source emits the failure AFTER it.
        expect(cells.error.get()).toBe('canonical read failed');
        expect(payloadsOf(events, CHAT_ERROR_EVENT)).toEqual([
            { message: 'canonical read failed', key: 'online\u0000session:conv-1' }
        ]);
    });

    it('refuses regeneration while a generation is in flight, and refuses a bad target', async () => {
        const { cells } = await openOnline(ONLINE_MIDDLE, [
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'NEW ANSWER' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer' }
        ]);
        const { pending } = captureRegeneration();
        cells.draft.set('draft kept');

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.regeneratingIndex.get()).toBe(1));
        await vi.waitFor(() => expect(regenerateMock).toHaveBeenCalledTimes(1));

        // A send cannot interleave into the running regeneration.
        await instance!.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        expect(cells.pending.get()).toBe(null);
        expect(cells.draft.get()).toBe('draft kept');
        expect(cells.regeneratingIndex.get()).toBe(1);
        expect(transport!.callsFor('/tasks')).toEqual([]);

        // A second regeneration is refused by the same inflight slot.
        await instance!.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 3);
        expect(regenerateMock).toHaveBeenCalledTimes(1);

        pending.resolve({ content: 'NEW ANSWER', aborted: false, revision: 2 });
        await run;

        // A user/system/out-of-range target never reaches the route at all.
        const before = cells.transcript.get();
        const calls = regenerateMock.mock.calls.length;
        await instance!.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 0);
        await instance!.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 99);
        expect(regenerateMock.mock.calls.length).toBe(calls);
        expect(cells.transcript.get()).toBe(before);
        expect(cells.regeneratingIndex.get()).toBe(null);
    });

    // (No local helper hangs off this describe: every captured call is read
    // through the handle `captureRegeneration` returns.)
});

describe('chat source — regenerate offline (W3)', () => {
    let instance: Dashboard | null = null;
    let transport: HarnessTransport | null = null;

    beforeEach(() => {
        resetStorage();
        seedSettings('offline', TEST_PROVIDER_URL);
        seedModel('alpha/flash');
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        transport = null;
        vi.unstubAllGlobals();
    });

    const OFFLINE_TRANSCRIPT: readonly ChatMessage[] = Object.freeze([
        { role: 'user', content: 'Question one' },
        { role: 'assistant', content: 'Old answer', model: 'alpha/flash' },
        { role: 'user', content: 'Question two' },
        { role: 'assistant', content: 'Later answer', model: 'alpha/flash' }
    ]);

    const openOffline = async (
        messages: readonly ChatMessage[] = OFFLINE_TRANSCRIPT,
        passthrough?: readonly PassthroughRoute[]
    ): Promise<ChatCells> => {
        upsertLocalConversation(recordFixture('conv-1', {
            title: 'Question one',
            model: 'alpha/flash',
            messages: messages.map((message) => ({ ...message }))
        }));
        transport = installHarness({
            records: [],
            models: ['alpha/flash'],
            reply: 'NEW ANSWER',
            ...(passthrough === undefined ? {} : { passthrough: [...passthrough] })
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.models.get()).toEqual(['alpha/flash']));
        await vi.waitFor(() =>
            expect(cells.sessions.get().map((row) => row.conversationId)).toEqual(['conv-1'])
        );
        await vi.waitFor(() => expect(cells.status.get()).toBe('idle'));

        cells.activeSessionId.set('conv-1');
        cells.transcript.set(Object.freeze(messages.map((message) => ({ ...message }))));
        cells.collapsedTurns.set(Object.freeze([0, 1]));
        cells.editingIndex.set(1);
        cells.draft.set('composer draft');
        cells.attachments.set(ATTACHMENTS);
        return cells;
    };

    it('sends exactly the preceding transcript and replaces only the target', async () => {
        const cells = await openOffline();
        const before = cells.transcript.get();

        await instance!.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 1);

        // The provider received EXACTLY the rows before the target. No target, no
        // later rows, no rebuilt prefix; storage-only `model` fields are stripped
        // by the provider client (api/provider.ts `toProviderMessages`).
        const completions = transport!.callsFor('/chat/completions');
        expect(completions).toHaveLength(1);
        expect(completions[0].body).toEqual({
            model: 'alpha/flash',
            stream: true,
            stream_options: { include_usage: true },
            messages: [{ role: 'user', content: 'Question one' }]
        });

        const expected: readonly ChatMessage[] = [
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'NEW ANSWER', model: 'alpha/flash' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer', model: 'alpha/flash' }
        ];
        expect(cells.transcript.get()).toEqual(expected);
        // The later rows are the SAME objects the command snapshotted: regeneration
        // cannot rewrite them.
        expect(cells.transcript.get()[2]).toBe(before[2]);
        expect(cells.transcript.get()[3]).toBe(before[3]);

        const persisted = await getLocalConversation('conv-1');
        expect(persisted.conversation.messages).toEqual(expected);
        // N-T3: the successful regeneration states the pick it ran, so the record's
        // last-used model stays exactly that model (here the unchanged pick).
        expect(persisted.conversation.model).toBe('alpha/flash');
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.streaming.get()).toBe('');
        expect(cells.status.get()).toBe('idle');
        expect(cells.collapsedTurns.get()).toEqual([0]);
        expect(cells.editingIndex.get()).toBe(null);
        expect(cells.draft.get()).toBe('composer draft');
        expect(cells.attachments.get()).toBe(ATTACHMENTS);
        // The local history write is a store operation, never a network PUT.
        expect(transport!.calls().filter((call) => call.method === 'PUT')).toEqual([]);
    });

    it('records the picked model on a successful regeneration and keeps the record conventions', async () => {
        const cells = await openOffline();
        // The picker moved to another model: the gap this change closes.
        cells.model.set('beta/new');

        await instance!.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 1);

        // The generation itself ran on the pick (one-shot provider request).
        expect(transport!.callsFor('/chat/completions')[0].body).toEqual({
            model: 'beta/new',
            stream: true,
            stream_options: { include_usage: true },
            messages: [{ role: 'user', content: 'Question one' }]
        });

        const expected: readonly ChatMessage[] = [
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'NEW ANSWER', model: 'beta/new' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer', model: 'alpha/flash' }
        ];
        expect(cells.transcript.get()).toEqual(expected);
        // The sidebar row is the canonical record, so it reports the new model too.
        expect(cells.sessions.get().map((row) => row.model)).toEqual(['beta/new']);

        // The persisted record: the model follows the pick, while the transcript,
        // status, title and usage conventions are the ones a history rewrite always
        // has (a completed replace settles the record and keeps the stored usage).
        const persisted = (await getLocalConversation('conv-1')).conversation;
        expect(persisted.conversationId).toBe('conv-1');
        expect(persisted.title).toBe('Question one');
        expect(persisted.model).toBe('beta/new');
        expect(persisted.status).toBe('complete');
        expect(persisted.messageCount).toBe(4);
        expect(persisted.messages).toEqual(expected);
        expect(persisted.createdAt).toBe('2026-11-07T00:00:00.000Z');
        expect(persisted.usage).toBeUndefined();
        expect(persisted.error).toBeUndefined();
        // A fresh offline store (the other reader in this browser) sees it.
        expect((await createConversationStore('offline', {}).read('conv-1')).model).toBe('beta/new');
    });

    it('regenerates the LAST assistant block too', async () => {
        const messages: readonly ChatMessage[] = [
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'Old first answer', model: 'alpha/flash' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Old last answer', model: 'alpha/flash' }
        ];
        const cells = await openOffline(messages);
        cells.collapsedTurns.set(Object.freeze([0, 2, 3]));

        await instance!.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 3);

        expect(transport!.callsFor('/chat/completions')[0].body).toEqual({
            model: 'alpha/flash',
            stream: true,
            stream_options: { include_usage: true },
            messages: [
                { role: 'user', content: 'Question one' },
                { role: 'assistant', content: 'Old first answer' },
                { role: 'user', content: 'Question two' }
            ]
        });
        const expected: readonly ChatMessage[] = [
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'Old first answer', model: 'alpha/flash' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'NEW ANSWER', model: 'alpha/flash' }
        ];
        expect(cells.transcript.get()).toEqual(expected);
        expect((await getLocalConversation('conv-1')).conversation.messages).toEqual(expected);
        expect(cells.collapsedTurns.get()).toEqual([0, 2]);
    });

    it('refuses transcript mutations while an offline regeneration is in flight', async () => {
        // The reviewer's lost-update probe: a delete of a LATER turn ran during the
        // stream and the regeneration's snapshot write resurrected the row. The
        // command guards must refuse both the delete and an edit while the target
        // is live, and the normal settle must still replace only the target.
        const gate = deferred<void>();
        const cells = await openOffline(OFFLINE_TRANSCRIPT, [
            {
                match: (url, method) =>
                    method === 'POST' && url === `${TEST_PROVIDER_URL}/chat/completions`,
                reply: (_url, init) =>
                    gatedStream(
                        sseDelta('NEW ANSWER'),
                        SSE_DONE,
                        gate.promise,
                        init?.signal ?? null
                    )
            }
        ]);
        const before = cells.transcript.get();

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('NEW ANSWER'), {
            interval: 1,
            timeout: 5_000
        });
        expect(cells.regeneratingIndex.get()).toBe(1);

        await instance!.execute<number, Promise<void>>(CHAT_MESSAGE_DELETE_COMMAND, 2);
        await instance!.execute<{ index: number; content: string }, Promise<void>>(
            CHAT_MESSAGE_UPDATE_COMMAND,
            { index: 3, content: 'edited while regenerating' }
        );

        // Both commands were refused before any write: the in-memory transcript is
        // untouched and the local record still has every later row.
        expect(cells.transcript.get()).toBe(before);
        expect((await getLocalConversation('conv-1')).conversation.messages).toEqual([
            ...OFFLINE_TRANSCRIPT
        ]);

        gate.resolve();
        await run;

        const expected: readonly ChatMessage[] = [
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'NEW ANSWER', model: 'alpha/flash' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer', model: 'alpha/flash' }
        ];
        expect(cells.transcript.get()).toEqual(expected);
        expect((await getLocalConversation('conv-1')).conversation.messages).toEqual(expected);
        // The later rows are still the pre-request objects: nothing was resurrected
        // and nothing was rewritten.
        expect(cells.transcript.get()[2]).toBe(before[2]);
        expect(cells.transcript.get()[3]).toBe(before[3]);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.status.get()).toBe('idle');
    });

    it('refuses a system-prompt history save while an offline regeneration is in flight', async () => {
        const gate = deferred<void>();
        const cells = await openOffline(OFFLINE_TRANSCRIPT, [
            {
                match: (url, method) =>
                    method === 'POST' && url === `${TEST_PROVIDER_URL}/chat/completions`,
                reply: (_url, init) =>
                    gatedStream(
                        sseDelta('NEW ANSWER'),
                        SSE_DONE,
                        gate.promise,
                        init?.signal ?? null
                    )
            }
        ]);
        cells.systemDraft.set('Be terse.');

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('NEW ANSWER'), {
            interval: 1,
            timeout: 5_000
        });

        await instance!.execute<void, Promise<void>>(CHAT_SYSTEM_SAVE_COMMAND);

        // The offline save is a whole-history PUT; it must not race the
        // regeneration's snapshot write. The draft stays for a retry.
        expect(cells.systemDraft.get()).toBe('Be terse.');
        expect((await getLocalConversation('conv-1')).conversation.messages).toEqual([
            ...OFFLINE_TRANSCRIPT
        ]);

        gate.resolve();
        await run;
    });

    it('refuses to overwrite a local record changed out-of-band while streaming', async () => {
        // A cross-tab / out-of-band localStorage write is invisible to the command
        // guards (the visible surface is untouched). The completion-time reread is
        // the safety net: the newer record wins and the stale snapshot is dropped.
        const gate = deferred<void>();
        const cells = await openOffline(OFFLINE_TRANSCRIPT, [
            {
                match: (url, method) =>
                    method === 'POST' && url === `${TEST_PROVIDER_URL}/chat/completions`,
                reply: (_url, init) =>
                    gatedStream(
                        sseDelta('NEW ANSWER'),
                        SSE_DONE,
                        gate.promise,
                        init?.signal ?? null
                    )
            }
        ]);
        const before = cells.transcript.get();
        // Another tab deleted the later user+assistant pair while this tab streamed.
        const external: readonly ChatMessage[] = [
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'Old answer', model: 'alpha/flash' }
        ];

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('NEW ANSWER'), {
            interval: 1,
            timeout: 5_000
        });

        upsertLocalConversation(
            recordFixture('conv-1', {
                title: 'Question one',
                model: 'alpha/flash',
                messages: external.map((message) => ({ ...message }))
            })
        );

        gate.resolve();
        await run;

        // The stale snapshot is NOT written: the error is explicit and the newer
        // local record is intact.
        expect(cells.error.get()).toBe(CONVERSATION_CHANGED_WHILE_REGENERATING);
        expect((await getLocalConversation('conv-1')).conversation.messages).toEqual([
            ...external
        ]);
        expect(cells.transcript.get()).toBe(before);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.streaming.get()).toBe('');
        expect(cells.status.get()).toBe('idle');
    });

    it('errors without writing when the local record is removed while streaming', async () => {
        const gate = deferred<void>();
        const cells = await openOffline(OFFLINE_TRANSCRIPT, [
            {
                match: (url, method) =>
                    method === 'POST' && url === `${TEST_PROVIDER_URL}/chat/completions`,
                reply: (_url, init) =>
                    gatedStream(
                        sseDelta('NEW ANSWER'),
                        SSE_DONE,
                        gate.promise,
                        init?.signal ?? null
                    )
            }
        ]);
        const before = cells.transcript.get();

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('NEW ANSWER'), {
            interval: 1,
            timeout: 5_000
        });

        // Another tab deleted the conversation outright.
        await deleteLocalConversation('conv-1');

        gate.resolve();
        await run;

        expect(cells.error.get()).toBe(CONVERSATION_MISSING_WHILE_REGENERATING);
        await expect(getLocalConversation('conv-1')).rejects.toThrow(
            "Conversation 'conv-1' not found"
        );
        // The stale snapshot was never re-created.
        expect(cells.transcript.get()).toBe(before);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.status.get()).toBe('idle');
    });

    it('cancels mid-stream without touching the transcript or the composer', async () => {
        const cells = await openOffline(OFFLINE_TRANSCRIPT, [
            {
                match: (url, method) =>
                    method === 'POST' && url === `${TEST_PROVIDER_URL}/chat/completions`,
                reply: (_url, init) =>
                    pacedStream([sseDelta('PARTIAL'), SSE_DONE], init?.signal ?? null)
            }
        ]);
        const before = cells.transcript.get();
        const events = recordEvents(instance!, [
            CHAT_STREAM_CANCELLED_EVENT,
            CHAT_STREAM_COMPLETED_EVENT
        ]);

        const run = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => expect(cells.streaming.get()).toBe('PARTIAL'), {
            interval: 1,
            timeout: 5_000
        });
        expect(instance!.execute<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND)).toBe(true);
        await run;

        // The stop resolves the stream with its partial text but persists nothing:
        // the target and every later row are the exact same objects as before.
        expect(cells.transcript.get()).toBe(before);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.streaming.get()).toBe('');
        expect(cells.status.get()).toBe('idle');
        expect(cells.collapsedTurns.get()).toEqual([0]);
        expect(cells.draft.get()).toBe('composer draft');
        expect(cells.attachments.get()).toBe(ATTACHMENTS);
        expect(payloadsOf(events, CHAT_STREAM_CANCELLED_EVENT)).toEqual([
            { sessionId: 'conv-1', requestId: 'request-1', text: 'PARTIAL' }
        ]);
        expect(payloadsOf(events, CHAT_STREAM_COMPLETED_EVENT)).toEqual([]);
        expect(transport!.calls().filter((call) => call.method === 'PUT')).toEqual([]);
    });

    it('does not mistake the local store whitespace normalization for a concurrent edit', async () => {
        const cells = await openOffline();
        // The UI adopts the array a previous regeneration wrote; a provider's raw
        // answer may carry surrounding whitespace the local store trims on
        // persistence. That harmless normalization must not look like another tab's
        // edit.
        const raw: readonly ChatMessage[] = OFFLINE_TRANSCRIPT.map((message) => ({
            ...message,
            content: `  ${message.content}  `
        }));
        cells.transcript.set(Object.freeze(raw.map((message) => ({ ...message }))));

        await instance!.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 1);

        expect(cells.error.get()).toBe('');
        expect(cells.transcript.get()).toEqual([
            { role: 'user', content: '  Question one  ' },
            { role: 'assistant', content: 'NEW ANSWER', model: 'alpha/flash' },
            { role: 'user', content: '  Question two  ' },
            { role: 'assistant', content: '  Later answer  ', model: 'alpha/flash' }
        ]);
        // The store's canonical copy is the normalized form of that same history.
        expect((await getLocalConversation('conv-1')).conversation.messages).toEqual([
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'NEW ANSWER', model: 'alpha/flash' },
            { role: 'user', content: 'Question two' },
            { role: 'assistant', content: 'Later answer', model: 'alpha/flash' }
        ]);
    });

    it('refuses a blank offline provider base without issuing a request', async () => {
        // Re-seed the namespace with no base: the source must surface the same
        // configuration explanation the send flow uses and never dial anything.
        seedSettings('offline', '');
        transport = installHarness({ records: [], models: ['alpha/flash'] });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        // The mount listing is queued a microtask after setup; settle it explicitly
        // (there is no record to wait for on this blank-base fixture).
        await vi.waitFor(() => expect(cells.status.get()).toBe('idle'));
        await Promise.resolve();
        await vi.waitFor(() => expect(cells.status.get()).toBe('idle'));

        cells.activeSessionId.set('conv-1');
        cells.transcript.set(Object.freeze([
            { role: 'user', content: 'Question one' },
            { role: 'assistant', content: 'Old answer' }
        ]));
        const before = cells.transcript.get();
        const events = recordEvents(instance, [CHAT_ERROR_EVENT]);

        await instance.execute<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, 1);

        expect(cells.error.get()).toBe(OFFLINE_BASE_REQUIRED);
        expect(payloadsOf(events, CHAT_ERROR_EVENT)).toEqual([
            { message: OFFLINE_BASE_REQUIRED, key: 'offline\u0000session:conv-1' }
        ]);
        expect(cells.transcript.get()).toBe(before);
        expect(cells.regeneratingIndex.get()).toBe(null);
        expect(cells.streaming.get()).toBe('');
        expect(cells.status.get()).toBe('idle');
        expect(transport.callsFor('/chat/completions')).toEqual([]);
        expect(instance.state<string>(CHAT_PROVIDER_BASE_STATE).get()).toBe('');
        expect(instance.state<ChatMode>(CHAT_MODE_STATE).get()).toBe('offline');
    });
});
