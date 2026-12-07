// R4 — the send pipeline's attachment half.
//
// These cases pin the exact ONLINE request body, the pending snapshot, the
// cleared draft state, the failure/cancel restore rules, the orphan-marker guard
// and the OFFLINE rejection. The transport is the same harness double the source
// suite uses, so the request body is the real `submitHarnessTask` output.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Dashboard } from '@rightless/dashboards';
import {
    CHAT_ACTIVE_SESSION_STATE,
    CHAT_ATTACHMENTS_STATE,
    CHAT_CELLS_SERVICE,
    CHAT_DRAFT_STATE,
    CHAT_ERROR_STATE,
    CHAT_MESSAGE_CANCEL_COMMAND,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_MODE_STATE,
    CHAT_MODEL_STATE,
    CHAT_PENDING_STATE,
    CHAT_RUNTIME_SERVICE,
    CHAT_SESSION_CLEAR_COMMAND,
    CHAT_SESSION_SELECT_COMMAND,
    CHAT_STATUS_STATE,
    CHAT_TRANSCRIPT_STATE,
    type ChatAttachment,
    type ChatCells,
    type ChatDraftAttachment,
    type ChatPendingTurn
} from '../contract';
import type { ChatMode } from '../contract';
import type { ChatRuntime } from '../runtime';
import {
    createTestChat,
    errorResponse,
    installHarness,
    readTrackedIds,
    recordFixture,
    resetStorage,
    seedModel,
    seedSettings,
    seedTrackedIds,
    TEST_HARNESS_ROOT,
    type FetchDouble
} from './harness';

const PDF_DATA = 'JVBERi0xLjcK';

const pdfDraft = (overrides: Partial<ChatDraftAttachment> = {}): ChatDraftAttachment => ({
    id: 'attachment-1',
    kind: 'pdf',
    marker: '[PDF 1]',
    name: 'report.pdf',
    mime: 'application/pdf',
    size: 9,
    data: PDF_DATA,
    ...overrides
});

const pdfRecord: ChatAttachment = {
    id: 'attachment-1',
    kind: 'pdf',
    marker: '[PDF 1]',
    name: 'report.pdf',
    mime: 'application/pdf',
    size: 9,
    data: PDF_DATA
};

const TASK_PATH = `${TEST_HARNESS_ROOT}/sessions/conv-1/tasks`;

const taskBody = (double: FetchDouble) => double.callsFor(TASK_PATH)[0]?.body;

describe('online submit carries the exact wire records', () => {
    let instance: Dashboard | null = null;
    let double: FetchDouble | null = null;

    beforeEach(() => resetStorage());

    afterEach(() => {
        instance?.dispose();
        instance = null;
        double = null;
        vi.unstubAllGlobals();
    });

    it('posts attachments beside the marker text, publishes them in pending, and clears the draft', async () => {
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'Read the report'
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => {
            expect(cells.model.get()).toBe('alpha/flash');
        });
        double.reset();

        cells.attachments.set(Object.freeze([pdfDraft()]));
        cells.draft.set('Please summarize [PDF 1]');
        const send = instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        // The in-flight snapshot is taken synchronously: the pending bubble owns
        // the records while the reply runs, and the composer is empty again.
        const pending = cells.pending.get() as ChatPendingTurn;
        expect(pending.text).toBe('Please summarize [PDF 1]');
        expect(typeof pending.at).toBe('number');
        expect(pending.attachments).toEqual([pdfRecord]);
        expect(cells.draft.get()).toBe('');
        expect(cells.attachments.get()).toEqual([]);

        await send;

        // EXACT wire body: the seven fields, no previewUrl and no UI-only member.
        expect(taskBody(double!)).toEqual({
            input: 'Please summarize [PDF 1]',
            attachments: [pdfRecord]
        });
        // Pending and recorded state share the same record; the completed turn
        // clears the in-flight bubble and leaves no draft attachments behind.
        expect(cells.pending.get()).toBeNull();
        expect(cells.attachments.get()).toEqual([]);
        expect(cells.draft.get()).toBe('');
        expect(cells.status.get()).toBe('idle');
        expect(cells.error.get()).toBe('');
        expect(cells.transcript.get()).toEqual([
            {
                role: 'user',
                content: 'Please summarize [PDF 1]',
                attachments: [pdfRecord]
            },
            { role: 'assistant', content: 'Read the report' }
        ]);
        // EVIDENCE GAP (T4b): the fake `/tasks`/history must itself carry the
        // attachment, otherwise a loss between request and canonical record would
        // be invisible. The server table now commits the submitted records onto
        // the user row and the follow-up transcript read replays them.
        expect(double!.recordOf('conv-1')?.messages).toEqual([
            {
                role: 'user',
                content: 'Please summarize [PDF 1]',
                attachments: [pdfRecord]
            },
            { role: 'assistant', content: 'Read the report' }
        ]);
    });

    it('refuses a duplicated marker locally: no request, draft and chip stay', async () => {
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'unused'
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        double.reset();

        const draft = pdfDraft();
        cells.attachments.set(Object.freeze([draft]));
        cells.draft.set('Read [PDF 1] and [PDF 1] again');
        await instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        // The programmatic guard is the same exactly-once rule the composer shows:
        // a clear local error, no network write, and the staged record survives so
        // correcting the text is enough to send.
        expect(cells.error.get()).toBe(
            'The attachment marker [PDF 1] for "report.pdf" appears more than once. Each attachment can be referenced exactly once; remove the duplicate marker and try again.'
        );
        expect(double.calls()).toEqual([]);
        expect(cells.pending.get()).toBeNull();
        expect(cells.draft.get()).toBe('Read [PDF 1] and [PDF 1] again');
        expect(cells.attachments.get()).toEqual([draft]);
        expect(cells.transcript.get()).toEqual([]);
        expect(cells.status.get()).toBe('idle');
    });

    it('keeps a text-only body unchanged (no attachments field at all)', async () => {
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'Hello there'
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        double.reset();

        cells.draft.set('Hello there');
        await instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(taskBody(double!)).toEqual({ input: 'Hello there' });
        expect(cells.pending.get()).toBeNull();
        expect(cells.attachments.get()).toEqual([]);
    });

    it('never submits bytes whose marker was deleted by hand', async () => {
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'No attachment seen'
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        double.reset();

        // A stale chip/state entry survived, but the prompt no longer contains its
        // marker: this is exactly the orphan the send flow must prune.
        cells.attachments.set(Object.freeze([pdfDraft()]));
        cells.draft.set('The marker is gone');
        await instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(taskBody(double!)).toEqual({ input: 'The marker is gone' });
        expect(cells.attachments.get()).toEqual([]);
        const pending = cells.pending.get();
        // After completion pending is null; the point is the request carried no
        // attachment and the orphan left the cell.
        expect(pending).toBeNull();
    });

    it('refuses a send while an attachment is still reading', async () => {
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'unused'
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        double.reset();

        cells.attachments.set(Object.freeze([pdfDraft({ data: undefined })]));
        cells.draft.set('Wait [PDF 1]');
        await instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(cells.error.get()).toBe(
            'Wait for the attachments to finish reading before sending.'
        );
        expect(double.calls()).toEqual([]);
        expect(cells.pending.get()).toBeNull();
        expect(cells.draft.get()).toBe('Wait [PDF 1]');
        expect(cells.attachments.get()).toHaveLength(1);
        expect(cells.transcript.get()).toEqual([]);
    });
});

describe('failure and cancel restore the sent snapshot safely', () => {
    let instance: Dashboard | null = null;
    let double: FetchDouble | null = null;

    beforeEach(() => resetStorage());

    afterEach(() => {
        instance?.dispose();
        instance = null;
        double = null;
        vi.unstubAllGlobals();
    });

    it('restores text + attachments after a failed online submit', async () => {
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'unused',
            passthrough: [
                {
                    match: (url: string, method?: string) =>
                        method === 'POST' && url.split('?')[0] === TASK_PATH,
                    reply: () => errorResponse(500, 'Attachment rejected by server')
                }
            ]
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        double.reset();

        const draft = pdfDraft();
        cells.attachments.set(Object.freeze([draft]));
        cells.draft.set('Retry [PDF 1]');
        await instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(taskBody(double!)).toEqual({
            input: 'Retry [PDF 1]',
            attachments: [pdfRecord]
        });
        expect(cells.error.get()).toBe('Attachment rejected by server');
        expect(cells.draft.get()).toBe('Retry [PDF 1]');
        expect(cells.attachments.get()).toEqual([draft]);
        expect(cells.pending.get()).toBeNull();
        expect(cells.transcript.get()).toEqual([]);
    });

    it('does NOT overwrite a newer draft written while the failed request was in flight', async () => {
        let releaseTask: () => void = () => undefined;
        const parked = new Promise<void>((resolve) => {
            releaseTask = resolve;
        });
        const revokeObjectURL = vi.fn();
        Object.defineProperty(URL, 'revokeObjectURL', {
            configurable: true,
            writable: true,
            value: revokeObjectURL
        });
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'unused',
            passthrough: [
                {
                    match: (url: string, method?: string) =>
                        method === 'POST' && url.split('?')[0] === TASK_PATH,
                    reply: async () => {
                        await parked;
                        return errorResponse(500, 'late failure');
                    }
                }
            ]
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        double.reset();

        cells.attachments.set(
            Object.freeze([pdfDraft({ previewUrl: 'blob:stale-attachment' })])
        );
        cells.draft.set('Old [PDF 1]');
        const send = instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() => expect(cells.pending.get()).not.toBeNull());

        // The user started a NEW draft while the old request was still running.
        cells.draft.set('A newer question');
        releaseTask();
        await send;

        // The newer composer state wins; the stale snapshot's preview URL is
        // released instead of being reattached to a draft the user did not write.
        expect(cells.draft.get()).toBe('A newer question');
        expect(cells.attachments.get()).toEqual([]);
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:stale-attachment');
        expect(cells.error.get()).toBe('late failure');
        expect(cells.pending.get()).toBeNull();
    });

    it('keeps the sent snapshot IN THE SENDING NAMESPACE when the failure lands after a mode switch', async () => {
        let releaseTask: () => void = () => undefined;
        const parked = new Promise<void>((resolve) => {
            releaseTask = resolve;
        });
        const revokeObjectURL = vi.fn();
        Object.defineProperty(URL, 'revokeObjectURL', {
            configurable: true,
            writable: true,
            value: revokeObjectURL
        });
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'unused',
            passthrough: [
                {
                    match: (url: string, method?: string) =>
                        method === 'POST' && url.split('?')[0] === TASK_PATH,
                    reply: async () => {
                        await parked;
                        return errorResponse(500, 'late failure');
                    }
                }
            ]
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        const runtime = instance.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        double.reset();

        const draft = pdfDraft({ previewUrl: 'blob:switched-away' });
        cells.attachments.set(Object.freeze([draft]));
        cells.draft.set('Old [PDF 1]');
        const send = instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() =>
            expect(runtime.surface()).toBe('session:conv-1')
        );

        // A mode switch detaches the sending namespace while the POST is parked.
        // B1: the failure restores the snapshot onto the ORIGIN conversation's key
        // in the ONLINE namespace, which the operator can re-enter by selecting its
        // row — releasing the preview here would leave that recovered chip pointing
        // at a revoked URL, so ownership must survive the switch.
        instance.state<ChatMode>(CHAT_MODE_STATE).set('offline');
        releaseTask();
        await send;

        // The OFFLINE composer stays empty; nothing crossed namespaces.
        expect(cells.attachments.get()).toEqual([]);
        expect(cells.draft.get()).toBe('');
        expect(cells.error.get()).toBe('');
        expect(cells.pending.get()).toBeNull();
        expect(cells.status.get()).toBe('idle');
        // The snapshot is still owned by the online conversation; no release yet.
        expect(revokeObjectURL).not.toHaveBeenCalled();
        const recovered = runtime.snapshot(
            runtime.keyFor('online', runtime.sessionSurface('conv-1'))
        );
        expect(recovered.draft).toBe('Old [PDF 1]');
        expect(recovered.attachments).toEqual([draft]);
        expect(recovered.error).toBe('late failure');

        // Re-entering ONLINE and opening the conversation shows all three.
        instance.state<ChatMode>(CHAT_MODE_STATE).set('online');
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');
        expect(cells.activeSessionId.get()).toBe('conv-1');
        expect(cells.draft.get()).toBe('Old [PDF 1]');
        expect(cells.attachments.get()).toEqual([draft]);
        expect(cells.error.get()).toBe('late failure');
        expect(revokeObjectURL).not.toHaveBeenCalled();
    });

    it('releases the sent preview when the failure settles after dispose', async () => {
        let releaseTask: () => void = () => undefined;
        const parked = new Promise<void>((resolve) => {
            releaseTask = resolve;
        });
        const revokeObjectURL = vi.fn();
        Object.defineProperty(URL, 'revokeObjectURL', {
            configurable: true,
            writable: true,
            value: revokeObjectURL
        });
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'unused',
            passthrough: [
                {
                    match: (url: string, method?: string) =>
                        method === 'POST' && url.split('?')[0] === TASK_PATH,
                    reply: async () => {
                        await parked;
                        return errorResponse(500, 'late failure');
                    }
                }
            ]
        });
        const chat = createTestChat({ pollIntervalMs: 5_000 });
        instance = chat;
        const cells = chat.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        double.reset();

        cells.attachments.set(
            Object.freeze([pdfDraft({ previewUrl: 'blob:disposed-away' })])
        );
        cells.draft.set('Old [PDF 1]');
        const send = chat.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() => expect(cells.pending.get()).not.toBeNull());

        chat.dispose();
        instance = null;
        releaseTask();
        await send;

        expect(revokeObjectURL).toHaveBeenCalledTimes(1);
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:disposed-away');
    });

    it('restores the snapshot after a cancel', async () => {
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'partial'
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        double.reset();

        const draft = pdfDraft();
        cells.attachments.set(Object.freeze([draft]));
        cells.draft.set('Stop [PDF 1]');
        const send = instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() => expect(cells.pending.get()).not.toBeNull());
        const pending = cells.pending.get() as ChatPendingTurn;
        expect(pending.attachments).toEqual([pdfRecord]);

        expect(instance.execute<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND)).toBe(true);
        await send;

        expect(cells.draft.get()).toBe('Stop [PDF 1]');
        expect(cells.attachments.get()).toEqual([draft]);
        expect(cells.pending.get()).toBeNull();
        expect(cells.transcript.get()).toEqual([]);
    });
});

describe('sent preview ownership', () => {
    let instance: Dashboard | null = null;
    let double: FetchDouble | null = null;

    beforeEach(() => resetStorage());

    afterEach(() => {
        instance?.dispose();
        instance = null;
        double = null;
        vi.unstubAllGlobals();
    });

    it('releases the committed snapshot previews exactly once on success', async () => {
        const revokeObjectURL = vi.fn();
        Object.defineProperty(URL, 'revokeObjectURL', {
            configurable: true,
            writable: true,
            value: revokeObjectURL
        });
        double = installHarness({
            records: [],
            createdIds: ['conv-1'],
            models: ['alpha/flash'],
            reply: 'Saved'
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        double.reset();

        cells.attachments.set(
            Object.freeze([pdfDraft({ previewUrl: 'blob:committed-preview' })])
        );
        cells.draft.set('Keep [PDF 1]');
        await instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        // The turn is committed, so both the cell and the snapshot stop referencing
        // the object URL; the send flow is its owner until this exact revocation.
        expect(cells.attachments.get()).toEqual([]);
        expect(cells.pending.get()).toBeNull();
        expect(revokeObjectURL).toHaveBeenCalledTimes(1);
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:committed-preview');
    });
});

describe('offline mode rejects attachments before sending', () => {
    let instance: Dashboard | null = null;

    beforeEach(() => resetStorage());

    afterEach(() => {
        instance?.dispose();
        instance = null;
        vi.unstubAllGlobals();
    });

    it('sets an explicit error, sends nothing, and leaves the transcript intact', async () => {
        seedModel('alpha/flash');
        seedSettings('offline', '');
        const double = installHarness({ records: [], models: ['alpha/flash'] });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        expect(cells.mode.get()).toBe<ChatMode>('offline');
        // The mount read settles before this test judges what the SEND left behind.
        await vi.waitFor(() => expect(cells.status.get()).toBe('idle'));

        cells.attachments.set(Object.freeze([pdfDraft()]));
        cells.draft.set('Offline [PDF 1]');
        await instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        expect(cells.error.get()).toBe(
            'Attachments can only be sent in online mode. Switch to online in Settings, or remove the attachments before sending.'
        );
        // No request of any kind, no pending turn, no transcript write; the draft
        // and its staged records survive for an online retry.
        expect(double.calls()).toEqual([]);
        expect(cells.pending.get()).toBeNull();
        await vi.waitFor(() => expect(cells.status.get()).toBe('idle'));
        expect(cells.draft.get()).toBe('Offline [PDF 1]');
        expect(cells.attachments.get()).toHaveLength(1);
        expect(cells.transcript.get()).toEqual([]);
        expect(cells.activeSessionId.get()).toBeNull();
    });
});

describe('B1 — a failed create keeps the input recoverable', () => {
    let instance: Dashboard | null = null;
    let double: FetchDouble | null = null;

    beforeEach(() => resetStorage());

    afterEach(() => {
        instance?.dispose();
        instance = null;
        double = null;
        vi.unstubAllGlobals();
    });

    // Scenario (b) of the review: the FIRST send's `store.create` fails while the
    // operator is looking at another conversation. No record id ever existed, so
    // there is no sidebar row to restore onto; the draft/chips/error belong to the
    // originating `new:<n>` gesture. Pre-B1 the next "New chat" minted a DIFFERENT
    // blank gesture, so the input was unreachable. The core now re-enters the
    // newest parked new-chat surface with input.
    it('restores text, chips and the keyed error to the origin gesture after opening B', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const recordB = recordFixture('conv-b', {
            title: 'Chat B',
            model: 'alpha/flash',
            messages: [{ role: 'user', content: 'B question' }]
        });
        seedTrackedIds(['conv-b']);
        double = installHarness({
            records: [recordB],
            models: ['alpha/flash'],
            reply: 'unused',
            sessionCreateGate: () => gate,
            sessionCreateStatus: 503,
            sessionCreateMessage: 'Session storage is full'
        });
        instance = createTestChat({ pollIntervalMs: 5_000 });
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        const runtime = instance.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        await vi.waitFor(() =>
            expect(cells.sessions.get().map((row) => row.conversationId)).toEqual(['conv-b'])
        );
        double.reset();

        const draft = pdfDraft();
        cells.attachments.set(Object.freeze([draft]));
        cells.draft.set('Lost but recoverable [PDF 1]');
        const send = instance.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        // The composer is cleared before the create is issued; the origin gesture
        // is the only place the snapshot can go back to.
        expect(cells.draft.get()).toBe('');
        expect(cells.attachments.get()).toEqual([]);
        expect(cells.pending.get()).toEqual({
            text: 'Lost but recoverable [PDF 1]',
            at: expect.any(Number),
            attachments: [pdfRecord]
        });

        // ——— the operator opens B while the create is parked ———————————————
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-b');
        expect(cells.activeSessionId.get()).toBe('conv-b');
        expect(cells.transcript.get()).toEqual([{ role: 'user', content: 'B question' }]);

        release();
        await send;

        // B is untouched: no draft, no chips, no banner, its own transcript.
        expect(cells.activeSessionId.get()).toBe('conv-b');
        expect(cells.draft.get()).toBe('');
        expect(cells.attachments.get()).toEqual([]);
        expect(cells.error.get()).toBe('');
        expect(cells.transcript.get()).toEqual([{ role: 'user', content: 'B question' }]);
        expect(cells.pending.get()).toBeNull();
        expect(cells.status.get()).toBe('idle');
        // The failed create produced no row and no tracked id; B stays tracked.
        expect(cells.sessions.get().map((row) => row.conversationId)).toEqual(['conv-b']);
        expect(readTrackedIds()).toEqual(['conv-b']);

        // The origin gesture is the recovery destination, and the failure is keyed
        // to it (visible only there).
        expect(runtime.recoverySurface('online')).toBe('new:1');
        expect(runtime.snapshot(runtime.keyFor('online', 'new:1'))).toMatchObject({
            draft: 'Lost but recoverable [PDF 1]',
            attachments: [draft],
            error: 'Session storage is full'
        });

        // ——— "New chat" from B re-enters that parked gesture ——————————————
        await instance.execute<void, void>(CHAT_SESSION_CLEAR_COMMAND);
        expect(cells.activeSessionId.get()).toBeNull();
        expect(runtime.surface()).toBe('new:1');
        expect(cells.draft.get()).toBe('Lost but recoverable [PDF 1]');
        expect(cells.attachments.get()).toEqual([draft]);
        expect(cells.error.get()).toBe('Session storage is full');
        expect(cells.transcript.get()).toEqual([]);
    });
});
