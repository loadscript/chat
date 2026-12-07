// Chat SESSIONS plugin tests: the conversation lifecycle.
//
// Headless, no render: `createTestChat()` builds the real composition, `fetch` is
// the harness's route-matched double, and jsdom's own localStorage backs the
// persisted keys (settings / remembered model / tracked-id cache) — cleared before
// every case, so each test starts from a known browser.
//
// Every assertion is an EXACT value: the sidebar rows, the adopted transcript, the
// collapse defaults, the request log (method + url + parsed body) and the event
// payloads. The request log is what proves the namespace rules, which no amount of
// state-asserting can show on its own.
//
// The listing also owns two BANNER rules (R2c): the sentence a failed listing wrote is
// retired by the next successful listing, and a sentence another flow wrote is never
// touched by that clear (plugins/sessions.ts:147-165 + :192).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Dashboard } from '@rightless/dashboards';
import type { ChatRuntime } from '../runtime';
import {
    CHAT_ACTIVE_SESSION_STATE,
    CHAT_AUTOSCROLL_STATE,
    CHAT_CELLS_SERVICE,
    CHAT_COLLAPSED_TURNS_STATE,
    CHAT_DRAWER_OPEN_STATE,
    CHAT_EDITING_INDEX_STATE,
    CHAT_EDITING_SYSTEM_STATE,
    CHAT_ERROR_EVENT,
    CHAT_ERROR_STATE,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_MODE_STATE,
    CHAT_MODELS_STATE,
    CHAT_MODEL_STATE,
    CHAT_RUNTIME_SERVICE,
    CHAT_SESSION_CLEAR_COMMAND,
    CHAT_SESSION_CREATE_COMMAND,
    CHAT_SESSION_DELETE_COMMAND,
    CHAT_SESSION_RENAME_COMMAND,
    CHAT_SESSION_SELECT_COMMAND,
    CHAT_SESSION_CREATED_EVENT,
    CHAT_SESSION_SELECTED_EVENT,
    CHAT_SESSIONS_STATE,
    CHAT_STATUS_STATE,
    CHAT_SYSTEM_DRAFT_STATE,
    CHAT_TRANSCRIPT_STATE,
    CHAT_TRANSCRIPT_UPDATED_EVENT,
    CHAT_TURNS_STATE,
    CHAT_USAGE_STATE,
    type ChatCells,
    type ChatMode,
    type ChatSession,
    type ChatTurn,
    type NoticeEvent,
    type TranscriptUpdatedEvent
} from '../contract';
import { readLocalConversations, upsertLocalConversation } from '../../api/offline';
import {
    installFetch,
    jsonResponse,
    installHarnessFrom,
    installHarness,
    errorResponse,
    payloadsOf,
    recordEvents,
    readRememberedModel,
    readTrackedIds,
    resetStorage,
    createTestChat,
    seedModel,
    seedTrackedIds,
    TEST_BASE_URL,
    TEST_HARNESS_ROOT,
    TEST_PROVIDER_URL,
    recordFixture,
    summaryFixture,
    type FetchCall,
    type FetchDouble,
    type HarnessTransport,
    type HarnessTransportOptions,
} from './harness';

const PROVIDER_MODELS = `${TEST_PROVIDER_URL}/models`;

/**
 * The transcript an online record projects.
 *
 * `HarnessMessage` has no per-message model field (the harness attributes models
 * per TURN SECTION, on the turn display), so an online record's rows carry role +
 * content only — the documented gap in MISSING-FEATURES.md. Tests compare against
 * this projection instead of the fixture, which keeps the difference visible
 * rather than hidden behind a loose assertion.
 */
const wireMessages = (record: ReturnType<typeof recordFixture>) =>
    record.messages.map(({ role, content }) => ({ role, content }));

/** The catalog every case answers, so the model cell is never empty by accident. */
const catalogRoute = {
    match: (url: string) => url === PROVIDER_MODELS,
    reply: () =>
        jsonResponse(200, {
            object: 'list',
            data: [{ id: 'alpha/flash' }, { id: 'zeta/turbo' }]
        })
};

describe('chat sessions — tracked-id listing on mount', () => {
    let instance: Dashboard | null = null;
    let fetchDouble: FetchDouble | null = null;

    beforeEach(() => {
        resetStorage();
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        fetchDouble = null;
        vi.unstubAllGlobals();
    });

    it('asks for exactly the tracked ids and adopts the rows it gets back', async () => {
        seedTrackedIds(['conv-1']);
        const record = recordFixture('conv-1');
        fetchDouble = installHarnessFrom([
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(200, { conversations: [summaryFixture(record)] })
            }
        ]);
        instance = createTestChat();
        const events = recordEvents(instance, [CHAT_TRANSCRIPT_UPDATED_EVENT]);

        await vi.waitFor(() => {
            expect(instance?.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
                summaryFixture(record)
            ]);
        });
        // The harness collection has no id filter (parity issue 0005), so the
        // client pages the collection and applies its OWN tracked-id scope to the
        // rows: same observable sidebar, different URL.
        const list = fetchDouble.callsFor(`${TEST_HARNESS_ROOT}/sessions`)[0];

        expect(list).toEqual({
            url: `${TEST_HARNESS_ROOT}/sessions?limit=100`,
            method: 'GET',
            body: null
        });
        expect(payloadsOf(events, CHAT_TRANSCRIPT_UPDATED_EVENT)).toEqual([]);
        // A successful listing leaves no banner behind.
        expect(instance.state<string>(CHAT_ERROR_STATE).get()).toBe('');
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
    });

    it('prunes a tracked id the server no longer returns', async () => {
        // Deleted in another tab/device: the cache must not accumulate dead rows
        // (components/ChatAssistantApp.tsx:2810-2817).
        seedTrackedIds(['conv-1', 'conv-gone']);
        const live = recordFixture('conv-1');
        installHarnessFrom([
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(200, { conversations: [summaryFixture(live)] })
            }
        ]);
        instance = createTestChat();

        await vi.waitFor(() => {
            expect(readTrackedIds()).toEqual(['conv-1']);
        });
        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
            summaryFixture(live)
        ]);
    });

    it('surfaces a failed listing in chat.error and emits chat.error', async () => {
        seedTrackedIds(['conv-1']);
        installHarnessFrom([
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(500, { error: 'Storage is down' })
            }
        ]);
        instance = createTestChat();
        const events = recordEvents(instance, [CHAT_ERROR_EVENT]);

        await vi.waitFor(() => {
            expect(instance?.state<string>(CHAT_ERROR_STATE).get()).toBe(
                'Storage is down'
            );
        });
        expect(payloadsOf(events, CHAT_ERROR_EVENT)).toEqual([
            { message: 'Storage is down' } satisfies NoticeEvent
        ]);
        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([]);
    });

    /**
     * R2c — the banner a FAILED listing owns, and only that one, is retired by the next
     * successful listing.
     *
     * The listing is the background read of the sidebar, and `chat.error` is ONE shared
     * cell (plugins/core.ts registers it; ./notices.ts:156-161 mirrors every
     * `chat.error` event into it), so the clear has to be ownership-matched:
     * plugins/sessions.ts:147-165 + :192.
     *
     * The two listings are the mount read (namespace ONLINE) and the read the mode
     * switch back issues (:454-456). The second is parked by the route below so the
     * "banner still holds the failed listing's sentence" window is settled by hand
     * rather than by racing a resolved promise; the core's namespace reset blanks the
     * banner on that same write (plugins/core.ts:551), so the test re-stamps it through
     * the channel the failure itself used (`chat.error`, the event the failing listing
     * emitted) — the exact state a stale banner leaves on screen.
     */
    it('retires the banner a failed listing wrote once a later listing succeeds', async () => {
        seedTrackedIds(['conv-1']);
        const record = recordFixture('conv-1');
        const gates: Array<{ settle: (response: Response) => void }> = [];
        let listCalls = 0;
        let transport: HarnessTransport | null = null;

        transport = installHarness({
            records: [record],
            passthrough: [
                {
                    match: (url: string, method?: string) =>
                        method === 'GET' && url.split('?')[0] === `${TEST_HARNESS_ROOT}/sessions`,
                    reply: () => {
                        listCalls += 1;
                        // The first read is refused: that is the banner under test.
                        if (listCalls === 1) return errorResponse(500, 'Storage is down');

                        // Every later read waits for this test to release it.
                        return new Promise<Response>((resolve) => gates.push({ settle: resolve }));
                    }
                }
            ]
        });
        instance = createTestChat();

        await vi.waitFor(() => {
            expect(instance?.state<string>(CHAT_ERROR_STATE).get()).toBe('Storage is down');
        });

        // Away and back: the offline namespace's listing issues no request at all
        // (services/conversations.ts:179-185), so the switch back is the recovery read.
        instance.state<ChatMode>(CHAT_MODE_STATE).set('offline');
        await vi.waitFor(() => {
            expect(instance?.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
        });
        instance.state<ChatMode>(CHAT_MODE_STATE).set('online');
        await vi.waitFor(() => {
            expect(gates).toHaveLength(1);
        });
        instance.emit<NoticeEvent>(CHAT_ERROR_EVENT, { message: 'Storage is down' });
        expect(instance.state<string>(CHAT_ERROR_STATE).get()).toBe('Storage is down');

        gates[0].settle(
            jsonResponse(200, { items: transport.sessions(), next_cursor: null, revision: 1, limit: 100 })
        );

        await vi.waitFor(() => {
            expect(instance?.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
                summaryFixture(record)
            ]);
        });
        // THE FIX: a listing that succeeded does not leave its own failure behind.
        expect(instance.state<string>(CHAT_ERROR_STATE).get()).toBe('');
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
    });

    it('keeps a banner another flow owns when a listing succeeds', async () => {
        // The other half of R2c: the sidebar refresh runs in the background of every
        // flow, so a blanket clear would wipe a failure the operator has not seen. A
        // refused conversation read owns the cell here, in the SAME namespace as the
        // parked listing, and the successful listing must leave it standing
        // (sessions.ts:192 compares the banner against the listing's own sentence).
        seedTrackedIds(['conv-1']);
        const record = recordFixture('conv-1');
        let settle: (response: Response) => void = () => undefined;
        const parked = new Promise<Response>((resolve) => {
            settle = resolve;
        });
        const transport = installHarness({
            records: [record],
            passthrough: [
                {
                    match: (url: string, method?: string) =>
                        method === 'GET' && url.split('?')[0] === `${TEST_HARNESS_ROOT}/sessions`,
                    reply: () => parked
                }
            ]
        });
        instance = createTestChat();

        // Parked, not settled: the sidebar has no rows yet.
        await vi.waitFor(() => {
            expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions?`)).toHaveLength(1);
        });
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-missing');
        expect(instance.state<string>(CHAT_ERROR_STATE).get()).toContain('Unknown session');

        settle(jsonResponse(200, { items: transport.sessions(), next_cursor: null, revision: 1, limit: 100 }));

        await vi.waitFor(() => {
            expect(instance?.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
                summaryFixture(record)
            ]);
        });
        // The listing succeeded, and the sentence it never wrote is untouched.
        expect(instance.state<string>(CHAT_ERROR_STATE).get()).toContain('Unknown session');
    });

    it('re-lists for the new namespace when the mode flips', async () => {        // Each mode's sidebar owns its own namespace, so the two histories never
        // mix (:2827-2831: the effect deps include `offline`).
        seedTrackedIds(['conv-online']);
        const online = recordFixture('conv-online');
        const double = installHarnessFrom([
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(200, { conversations: [summaryFixture(online)] })
            }
        ]);
        instance = createTestChat();
        await vi.waitFor(() => {
            expect(instance?.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toHaveLength(1);
        });

        // Offline listing reads the browser-local store, so the storage endpoint
        // must not be called again after the switch.
        const before = double.callsFor(TEST_BASE_URL).length;
        instance.state<ChatMode>(CHAT_MODE_STATE).set('offline');
        await vi.waitFor(() => {
            expect(instance?.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([]);
        });
        expect(double.callsFor(TEST_BASE_URL)).toHaveLength(before);
    });
});

describe('chat sessions — select', () => {
    let instance: Dashboard | null = null;
    let double: FetchDouble | null = null;
    const record = recordFixture('conv-1');

    beforeEach(() => {
        resetStorage();
        seedTrackedIds(['conv-1']);
        double = installHarnessFrom([
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-missing`,
                reply: () =>
                    jsonResponse(404, { error: "Conversation 'conv-missing' not found" })
            },
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-1` ,
                reply: () => jsonResponse(200, { conversationId: 'conv-1', conversation: record })
            },
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(200, { conversations: [summaryFixture(record)] })
            }
        ]);
        instance = createTestChat();
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        double = null;
        vi.unstubAllGlobals();
    });

    it('loads the record into the surface with the documented defaults', async () => {
        const events = recordEvents(instance!, [
            CHAT_SESSION_SELECTED_EVENT,
            CHAT_TRANSCRIPT_UPDATED_EVENT
        ]);
        await instance!.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');

        expect(instance!.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe('conv-1');
        expect(instance!.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual(
            wireMessages(record)
        );
        // Every turn folds except the LATEST assistant reply (:2355-2366).
        expect(instance!.state<readonly number[]>(CHAT_COLLAPSED_TURNS_STATE).get()).toEqual([0]);
        expect(instance!.state<unknown>(CHAT_USAGE_STATE).get()).toBe(null);
        // An opened chat pins to its latest turn and closes the mobile drawer.
        expect(instance!.state<boolean>(CHAT_AUTOSCROLL_STATE).get()).toBe(true);
        expect(instance!.state<boolean>(CHAT_DRAWER_OPEN_STATE).get()).toBe(false);
        expect(instance!.state<boolean>(CHAT_EDITING_SYSTEM_STATE).get()).toBe(false);
        expect(instance!.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
        expect(payloadsOf(events, CHAT_SESSION_SELECTED_EVENT)).toEqual([
            { sessionId: 'conv-1' }
        ]);
        expect(payloadsOf(events, CHAT_TRANSCRIPT_UPDATED_EVENT)).toEqual([
            { sessionId: 'conv-1', turnCount: 2 } satisfies TranscriptUpdatedEvent
        ]);
        // The derived view model followed the transcript with no component work.
        expect(
            instance!
                .state<readonly ChatTurn[]>(CHAT_TURNS_STATE)
                .get()
                .map((turn) => [turn.index, turn.role, turn.collapsed, turn.model])
        ).toEqual([
            [0, 'user', true, ''],
            // Online the producing model is NOT on a transcript row (see
            // `wireMessages`), so the caption of an assistant turn is empty until
            // the display projection lands (MISSING-FEATURES.md entry 6).
            [1, 'assistant', false, '']
        ]);
        // A harness "record read" is an ASSEMBLY, and the order is the contract's:
        // the identified session row, the thread roster, the paged transcript of the
        // selected thread, then the lazy usage fold.
        expect(
            double!.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-1`).map((call) => [
                call.method,
                call.url
            ])
        ).toEqual([
            // The editable prompt is a SESSION resource online (the ENTRY agent's
            // instruction), so it is read beside the record, not after it. Its first
            // leg is `GET …/definition`: the frozen definition is the row that names
            // the entry agent (the roster states `rank`, which is authority and shared
            // by any number of members), and the roster read can only follow it —
            // hence definition first, and `agents` between the two record reads the
            // parallel prompt read races against.
            ['GET', `${TEST_HARNESS_ROOT}/sessions/conv-1/definition`],
            ['GET', `${TEST_HARNESS_ROOT}/sessions/conv-1`],
            ['GET', `${TEST_HARNESS_ROOT}/sessions/conv-1/threads?limit=100`],
            ['GET', `${TEST_HARNESS_ROOT}/sessions/conv-1/agents`],
            ['GET', `${TEST_HARNESS_ROOT}/sessions/conv-1/threads/thread-1/transcript/messages?limit=100`],
            ['GET', `${TEST_HARNESS_ROOT}/sessions/conv-1/usage`],
            // T2: selecting a conversation hydrates its stored preload source id
            // (the badge), so the preload plugin reads the session-plugin row after
            // the surface is adopted. It is a settings read, not a transcript read.
            ['GET', `${TEST_HARNESS_ROOT}/sessions/conv-1/plugins/chat-preload`]
        ]);
    });

    it('surfaces a missing conversation as the 404-equivalent banner', async () => {
        const events = recordEvents(instance!, [CHAT_ERROR_EVENT]);
        await instance!.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-missing');
        // The harness contract's own 404 sentence, surfaced verbatim: the error
        // envelope is `{error: {message}}` and `requestResource` flattens it to the
        // server's sentence (packages/underload/harness/src/frontend/api.ts:547-556).
        expect(instance!.state<string>(CHAT_ERROR_STATE).get()).toContain('Unknown session');
        const runtime = instance!.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        expect(payloadsOf(events, CHAT_ERROR_EVENT)).toEqual([
            { message: 'Unknown session "conv-missing".', key: runtime.activeKey() }
        ]);
        // The failed read left the surface exactly where it was.
        expect(instance!.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe(null);
        expect(instance!.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual([]);
    });
});

describe('chat sessions — create, rename, delete', () => {
    let instance: Dashboard | null = null;
    let double: FetchDouble | null = null;

    beforeEach(() => {
        resetStorage();
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        double = null;
        vi.unstubAllGlobals();
    });

    it('create posts, tracks and selects the new conversation', async () => {
        const created = recordFixture('conv-new', {
            title: 'New conversation',
            messages: [],
            model: 'alpha/flash',
            status: 'pending'
        });
        double = installHarnessFrom([
            {
                match: (url: string) => url === TEST_BASE_URL,
                reply: () => jsonResponse(201, { conversationId: 'conv-new' })
            },
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-new`,
                reply: () => jsonResponse(200, { conversationId: 'conv-new', conversation: created })
            },
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(200, { conversations: [summaryFixture(created)] })
            }
        ]);
        instance = createTestChat();
        // The catalog effect adopts the first sorted entry when nothing is
        // remembered, so the create request carries a real model.
        await vi.waitFor(() => {
            expect(instance?.state<string>(CHAT_MODEL_STATE).get()).toBe('alpha/flash');
        });
        const events = recordEvents(instance, [CHAT_SESSION_CREATED_EVENT, CHAT_SESSION_SELECTED_EVENT]);

        const sessionId = await instance.execute<void, Promise<string | null>>(
            CHAT_SESSION_CREATE_COMMAND
        );
        expect(sessionId).toBe('conv-new');
        // create -> TRACK -> select: the id is cached BEFORE the canonical read, so
        // a reload mid-flow still restores the conversation (services/conversations.ts:157-164).
        const create = double
            .calls()
            .find((call) => call.method === 'POST' && call.url === `${TEST_HARNESS_ROOT}/sessions`);

        // The model travels as the session's provider settings (the harness routes
        // by the session model), and the preset name is the `chat` toolbox.
        expect(create).toEqual({
            url: `${TEST_HARNESS_ROOT}/sessions`,
            method: 'POST',
            body: { harness: 'chat', settings: { model: 'alpha/flash' } }
        });
        // A harness session is created EMPTY, so the POST answer IS the canonical
        // record: the identified GET the old storage client issued after every
        // create is gone (only the Tool tab's per-session listing follows, and that
        // belongs to another plugin).
        expect(
            double
                .calls()
                .filter((call) => call.method === 'GET' && call.url === `${TEST_HARNESS_ROOT}/sessions/conv-new`)
        ).toEqual([]);
        expect(readTrackedIds()).toEqual(['conv-new']);
        expect(instance.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe('conv-new');
        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
            summaryFixture(created)
        ]);
        expect(payloadsOf(events, CHAT_SESSION_CREATED_EVENT)).toEqual([
            { sessionId: 'conv-new', title: 'New conversation' }
        ]);
        expect(payloadsOf(events, CHAT_SESSION_SELECTED_EVENT)).toEqual([
            { sessionId: 'conv-new' }
        ]);
    });

    it('rename PUTs the whole history with the explicit title', async () => {
        const record = recordFixture('conv-1');
        const renamed = { ...record, title: 'Renamed by hand' };
        seedTrackedIds(['conv-1']);
        double = installHarnessFrom([
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-1` && true,
                reply: (url: string, init?: RequestInit) =>
                    (init?.method ?? 'GET') === 'PUT'
                        ? jsonResponse(200, { conversationId: 'conv-1', conversation: renamed })
                        : jsonResponse(200, { conversationId: 'conv-1', conversation: record }),
            },
            // The sidebar row starts at the RECORD's title: the row is what the inline
            // editor is seeded from (SessionsBoard.tsx:138), and the rename guard
            // compares the submitted title against it (oracle `saveTitle` :3761,
            // `title === record.title`). Seeding the row with the NEW title would make
            // this rename an unchanged-title no-op instead.
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(200, { conversations: [summaryFixture(record)] })
            }
        ]);
        instance = createTestChat();
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');
        double.reset();

        await instance.execute<
            { sessionId: string; title: string },
            Promise<void>
        >(CHAT_SESSION_RENAME_COMMAND, { sessionId: 'conv-1', title: '  Renamed by hand  ' });

        // The whole-history PUT split in two: the TITLE is a session PATCH, the
        // HISTORY is a per-thread transcript document PUT carrying the optimistic
        // lock. A rename therefore costs the PATCH plus the round-trip of the
        // unchanged document, and the canonical record is re-read afterwards
        // (services/conversations.ts, header note 3).
        const calls = double.calls();
        const patch = calls.find((call) => call.method === 'PATCH');
        const put = calls.find((call) => call.method === 'PUT');

        expect(patch).toEqual({
            url: `${TEST_HARNESS_ROOT}/sessions/conv-1`,
            method: 'PATCH',
            body: { title: 'Renamed by hand' }
        });
        expect(put?.url).toBe(`${TEST_HARNESS_ROOT}/sessions/conv-1/threads/thread-1/transcript`);
        expect((put?.body as { messages: unknown }).messages).toEqual(wireMessages(record));
        expect(typeof (put?.body as { if_revision: unknown }).if_revision).toBe('number');
        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
            summaryFixture(renamed)
        ]);
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
        expect(instance.state<string>(CHAT_ERROR_STATE).get()).toBe('');
    });

    it('rename never issues a request for a blank or unchanged title', async () => {
        const record = recordFixture('conv-1');
        seedTrackedIds(['conv-1']);
        double = installHarnessFrom([
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: (url: string, init?: RequestInit) =>
                    (init?.method ?? 'GET') === 'GET' && url.endsWith('/conv-1')
                        ? jsonResponse(200, { conversationId: 'conv-1', conversation: record })
                        : jsonResponse(200, { conversations: [summaryFixture(record)] })
            }
        ]);
        instance = createTestChat();
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');
        double.reset();

        await instance.execute<{ sessionId: string; title: string }, Promise<void>>(
            CHAT_SESSION_RENAME_COMMAND,
            { sessionId: 'conv-1', title: '   ' }
        );
        expect(double.calls()).toEqual([]);
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
    });

    it('delete untracks the row and clears the selection only for the open chat', async () => {
        const first = recordFixture('conv-1');
        const second = recordFixture('conv-2', {
            title: 'Second chat',
            messages: [{ role: 'user', content: 'Second chat' }],
            updatedAt: '2026-11-07T00:00:02.000Z'
        });
        seedTrackedIds(['conv-1', 'conv-2']);
        double = installHarnessFrom([
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-1`,
                reply: (url: string, init?: RequestInit) =>
                    (init?.method ?? 'GET') === 'DELETE'
                        ? jsonResponse(200, { conversationId: 'conv-1' })
                        : jsonResponse(200, { conversationId: 'conv-1', conversation: first })
            },
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-2`,
                reply: () => jsonResponse(200, { conversationId: 'conv-2', conversation: second })
            },
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () =>
                    jsonResponse(200, { conversations: [summaryFixture(second), summaryFixture(first)] })
            }
        ]);
        instance = createTestChat();
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');
        expect(instance.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe('conv-1');

        await instance.execute<string, Promise<void>>(CHAT_SESSION_DELETE_COMMAND, 'conv-1');

        // untrack happens only AFTER the store confirms (:2496-2501), and the open
        // surface resets to a fresh new chat while the model survives (:3525-3535).
        expect(readTrackedIds()).toEqual(['conv-2']);
        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
            summaryFixture(second)
        ]);
        expect(instance.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe(null);
        expect(instance.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual([]);
        expect(instance.state<unknown>(CHAT_USAGE_STATE).get()).toBe(null);
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
        expect(double.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-1`)).toContainEqual({
            url: `${TEST_HARNESS_ROOT}/sessions/conv-1`,
            method: 'DELETE',
            body: null
        });
    });

    it('delete keeps a different chat open and its own surface untouched', async () => {
        const first = recordFixture('conv-1');
        const second = recordFixture('conv-2', {
            title: 'Second chat',
            messages: [{ role: 'user', content: 'Second chat' }]
        });
        seedTrackedIds(['conv-1', 'conv-2']);
        installHarnessFrom([
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-2`,
                reply: (url: string, init?: RequestInit) =>
                    (init?.method ?? 'GET') === 'DELETE'
                        ? jsonResponse(200, { conversationId: 'conv-2' })
                        : jsonResponse(200, { conversationId: 'conv-2', conversation: second })
            },
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-1`,
                reply: () => jsonResponse(200, { conversationId: 'conv-1', conversation: first })
            },
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () =>
                    jsonResponse(200, { conversations: [summaryFixture(first), summaryFixture(second)] })
            }
        ]);
        instance = createTestChat();
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');
        await instance.execute<string, Promise<void>>(CHAT_SESSION_DELETE_COMMAND, 'conv-2');

        expect(instance.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe('conv-1');
        expect(instance.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual(
            wireMessages(first)
        );
    });

    it('a failed delete leaves the row tracked and reports the banner', async () => {
        const record = recordFixture('conv-1');
        seedTrackedIds(['conv-1']);
        double = installHarnessFrom([
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-1`,
                reply: (url: string, init?: RequestInit) =>
                    (init?.method ?? 'GET') === 'DELETE'
                        ? jsonResponse(500, { error: 'Delete refused' })
                        : jsonResponse(200, { conversationId: 'conv-1', conversation: record })
            },
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(200, { conversations: [summaryFixture(record)] })
            }
        ]);
        instance = createTestChat();
        const events = recordEvents(instance, [CHAT_ERROR_EVENT]);
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');

        await instance.execute<string, Promise<void>>(CHAT_SESSION_DELETE_COMMAND, 'conv-1');

        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
            summaryFixture(record)
        ]);
        expect(readTrackedIds()).toEqual(['conv-1']);
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
        const runtime = instance!.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        expect(payloadsOf(events, CHAT_ERROR_EVENT)).toEqual([
            {
                message: 'Delete refused',
                key: runtime.keyFor('online', runtime.sessionSurface('conv-1'))
            }
        ]);
    });
});

describe('chat sessions — clear (deselect the open chat)', () => {
    let instance: Dashboard | null = null;
    let double: FetchDouble | null = null;

    beforeEach(() => {
        resetStorage();
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        double = null;
        vi.unstubAllGlobals();
    });

    it('returns to the overview client-side, keeping the record and the sidebar list', async () => {
        const record = recordFixture('conv-1');
        const other = recordFixture('conv-2', {
            title: 'Second chat',
            messages: [{ role: 'user', content: 'Second chat' }],
            updatedAt: '2026-11-07T00:00:02.000Z'
        });
        seedTrackedIds(['conv-1', 'conv-2']);
        double = installHarnessFrom([
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-1`,
                reply: () => jsonResponse(200, { conversationId: 'conv-1', conversation: record })
            },
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () =>
                    jsonResponse(200, {
                        conversations: [summaryFixture(record), summaryFixture(other)]
                    })
            }
        ]);
        instance = createTestChat();
        await vi.waitFor(() => {
            expect(instance?.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
                summaryFixture(record),
                summaryFixture(other)
            ]);
        });
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');

        // A LIVE surface holds extra state the reset must abandon: a prompt draft, both
        // editor flags, a usage fold, a closed follow switch and an open phone drawer.
        instance.state<string>(CHAT_SYSTEM_DRAFT_STATE).set('an unsaved prompt');
        instance.state<boolean>(CHAT_EDITING_SYSTEM_STATE).set(true);
        instance.state<number | null>(CHAT_EDITING_INDEX_STATE).set(1);
        instance.state<{ total_tokens: number }>(CHAT_USAGE_STATE).set({ total_tokens: 42 });
        instance.state<boolean>(CHAT_AUTOSCROLL_STATE).set(false);
        instance.state<boolean>(CHAT_DRAWER_OPEN_STATE).set(true);

        const events = recordEvents(instance, [
            CHAT_SESSION_SELECTED_EVENT,
            CHAT_SESSION_CREATED_EVENT,
            CHAT_ERROR_EVENT
        ]);
        double.reset();

        instance.execute<void>(CHAT_SESSION_CLEAR_COMMAND);

        // Exactly the reset delete-active proves (`adoptRecord(cells, null, [], null)`).
        expect(instance.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe(null);
        expect(instance.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual([]);
        expect(instance.state<readonly number[]>(CHAT_COLLAPSED_TURNS_STATE).get()).toEqual([]);
        expect(instance.state<unknown>(CHAT_USAGE_STATE).get()).toBe(null);
        expect(instance.state<string>(CHAT_SYSTEM_DRAFT_STATE).get()).toBe('');
        expect(instance.state<boolean>(CHAT_EDITING_SYSTEM_STATE).get()).toBe(false);
        expect(instance.state<number | null>(CHAT_EDITING_INDEX_STATE).get()).toBe(null);
        expect(instance.state<boolean>(CHAT_AUTOSCROLL_STATE).get()).toBe(true);
        expect(instance.state<boolean>(CHAT_DRAWER_OPEN_STATE).get()).toBe(false);
        expect(instance.state<string>(CHAT_ERROR_STATE).get()).toBe('');
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
        // NON-DESTRUCTIVE: the same rows in the same order, and the ids stay tracked.
        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
            summaryFixture(record),
            summaryFixture(other)
        ]);
        expect(readTrackedIds()).toEqual(['conv-1', 'conv-2']);
        // CLIENT-ONLY: the clear mutates no storage. Zeroing the selection cell makes
        // OTHER plugins re-list their own online catalogs (plugins/tools.ts:220
        // subscribes to `chat.activeSessionId`), so the log CAN carry GETs — but never
        // a POST, PUT, PATCH or DELETE, and never a read of the conversation record
        // itself (a re-read would be a select, not a clear).
        const requests = double.calls();
        expect(requests.filter((call) => call.method !== 'GET')).toEqual([]);
        expect(
            requests.filter((call) => call.url === `${TEST_HARNESS_ROOT}/sessions/conv-1`)
        ).toEqual([]);
        expect(
            requests.filter((call) => call.url === `${TEST_HARNESS_ROOT}/sessions?limit=100`)
        ).toEqual([]);
        // SILENT: `chat.session.selected` carries `{ sessionId: string }` and a clear has
        // no id to announce, so nothing is emitted and nothing failed.
        expect(payloadsOf(events, CHAT_SESSION_SELECTED_EVENT)).toEqual([]);
        expect(payloadsOf(events, CHAT_SESSION_CREATED_EVENT)).toEqual([]);
        expect(payloadsOf(events, CHAT_ERROR_EVENT)).toEqual([]);
    });

    it('refuses while a reply is in flight and clears once it settles', async () => {
        const record = recordFixture('conv-1');
        seedTrackedIds(['conv-1']);
        double = installHarnessFrom([
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-1`,
                reply: () => jsonResponse(200, { conversationId: 'conv-1', conversation: record })
            },
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(200, { conversations: [summaryFixture(record)] })
            }
        ]);
        instance = createTestChat();
        await vi.waitFor(() => {
            expect(instance?.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
                summaryFixture(record)
            ]);
        });
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');

        // The send/regenerate flows hold the 'sending' phase for the whole run. The
        // clear policy (issue 0003, decision B) refuses while it is live: the open
        // record still owns the surface, so silently abandoning the stream would
        // strand it behind the null surface.
        const runtime = instance!.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        const openKey = runtime.activeKey();
        runtime.beginPhase(openKey, 'sending');
        instance.state<string>(CHAT_SYSTEM_DRAFT_STATE).set('still typing');
        double.reset();

        instance.execute<void>(CHAT_SESSION_CLEAR_COMMAND);

        // Untouched surface: the same conversation, transcript and prompt draft, and
        // no store call attempted.
        expect(instance.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe('conv-1');
        expect(instance.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual(
            wireMessages(record)
        );
        expect(instance.state<string>(CHAT_SYSTEM_DRAFT_STATE).get()).toBe('still typing');
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('sending');
        expect(double.calls()).toEqual([]);

        // Once the reply settles, the same clear succeeds and performs the reset.
        runtime.endPhase(openKey, 'sending');
        instance.execute<void>(CHAT_SESSION_CLEAR_COMMAND);

        expect(instance.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe(null);
        expect(instance.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual([]);
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
    });

    it('is a no-op on the null surface, leaving its prompt draft in place', async () => {
        const record = recordFixture('conv-1');
        seedTrackedIds(['conv-1']);
        double = installHarnessFrom([
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(200, { conversations: [summaryFixture(record)] })
            }
        ]);
        instance = createTestChat();
        await vi.waitFor(() => {
            expect(instance?.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
                summaryFixture(record)
            ]);
        });
        // `null` is the ONLINE system-prompt's own editing surface (the null-surface
        // create in plugins/system-prompt.ts), so a draft typed there must survive a
        // redundant clear; re-adopting would wipe it.
        instance.state<string>(CHAT_SYSTEM_DRAFT_STATE).set('overview prompt');
        const events = recordEvents(instance, [CHAT_SESSION_SELECTED_EVENT]);
        double.reset();

        instance.execute<void>(CHAT_SESSION_CLEAR_COMMAND);

        expect(instance.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe(null);
        expect(instance.state<string>(CHAT_SYSTEM_DRAFT_STATE).get()).toBe('overview prompt');
        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
            summaryFixture(record)
        ]);
        expect(double.calls()).toEqual([]);
        expect(payloadsOf(events, CHAT_SESSION_SELECTED_EVENT)).toEqual([]);
    });
});

describe('chat sessions — the namespace an operation belongs to', () => {
    let instance: Dashboard | null = null;
    let double: FetchDouble | null = null;

    beforeEach(() => {
        resetStorage();
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        double = null;
        vi.unstubAllGlobals();
    });

    it('reads offline through the browser-local store, never the endpoint', async () => {
        // The mode-routing facade resolves `chat.mode` at CALL time, so a session
        // selected while offline must not touch the storage endpoint at all.
        const { upsertLocalConversation } = await import('../../api/offline');
        const record = recordFixture('local-1', { model: 'alpha/flash' });
        upsertLocalConversation(record as never);
        double = installHarnessFrom([catalogRoute]);
        instance = createTestChat();
        instance.state<ChatMode>(CHAT_MODE_STATE).set('offline');
        // The offline sidebar reads the browser-local store, so the local row is
        // what proves the namespace switch landed (a blank `chat.providerBase` means
        // the offline catalog issues no request at all — the documented degradation).
        await vi.waitFor(() => {
            expect(instance?.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
                summaryFixture(record)
            ]);
        });
        double.reset();

        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'local-1');

        expect(instance.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe('local-1');
        expect(instance.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual(
            record.messages
        );
        expect(double.calls()).toEqual([]);
        const cells = instance.service<ChatCells>(CHAT_CELLS_SERVICE);
        expect(cells.sessions.get()).toEqual([summaryFixture(record)]);
    });
});

// ——— the rules T8 pinned down after the rebuild ————————————————————————————————
// Three behaviors the pre-rebuild monolith had and the rebuilt graph had drifted
// from. Each case names the oracle line it restores.
describe('chat sessions — the remembered model vs the catalog default', () => {
    let instance: Dashboard | null = null;
    // The cases below hand this handle to `createTestChat({ transport })`, which
    // needs the WHOLE double (its stream seam), so the variable is typed as the
    // transport and not as its fetch half.
    let double: HarnessTransport | null = null;

    beforeEach(() => {
        resetStorage();
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        double = null;
        vi.unstubAllGlobals();
    });

    /**
     * A catalog whose two ids sort by STRIPPED name ('alpha' < 'beta') into the
     * opposite order of their routing prefixes, so the auto-adopted default is
     * `zz/alpha` while the conversation below carries `aa/beta`.
     */
    // The catalog is a HARNESS read online (`POST /models`), so the two ids come
    // from the transport option rather than from a provider route.
    const catalogFor = (): HarnessTransportOptions => ({ models: ['zz/alpha', 'aa/beta'] });

    const routesFor = (record: ReturnType<typeof recordFixture>) => ({
        records: [record],
        ...catalogFor()
    });

    it('a conversation model outranks an unpersisted catalog default and becomes the remembered one', async () => {
        // S3 — oracle `applyModelMemory` (:3169-3176) gates on NOTHING REMEMBERED.
        // The catalog effect adopts its default into the cell WITHOUT persisting it
        // (plugins/source.ts `adoptSilently` + `persistSuppressed`), so a fresh
        // browser's cell already holds a model nobody chose; gating the inheritance
        // on the CELL would let that silent default beat the conversation's own
        // recorded model.
        seedTrackedIds(['conv-model']);
        const record = recordFixture('conv-model', { model: 'aa/beta' });
        double = installHarness(routesFor(record));
        instance = createTestChat({ pollIntervalMs: 5_000, transport: double });

        // The state the reviewer reproduced: cell = the catalog default, storage =
        // nothing at all.
        await vi.waitFor(() => {
            expect(instance?.state<string>(CHAT_MODEL_STATE).get()).toBe('zz/alpha');
        });
        expect(readRememberedModel()).toBe(null);

        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-model');

        // Opening the record moves BOTH halves: the picker shows the conversation's
        // model, and the browser now remembers it.
        expect(instance.state<string>(CHAT_MODEL_STATE).get()).toBe('aa/beta');
        expect(readRememberedModel()).toBe('aa/beta');
    });

    it('leaves a remembered model alone when the conversation records a different one', async () => {
        // The other half of the same gate — the fix must not overcorrect into
        // "the record always wins": a model the operator actually picked (or that
        // produced a turn) keeps its priority (:3172 `!readRememberedModel()`).
        seedTrackedIds(['conv-model']);
        seedModel('zz/alpha');
        const record = recordFixture('conv-model', { model: 'aa/beta' });
        double = installHarness(routesFor(record));
        instance = createTestChat({ pollIntervalMs: 5_000, transport: double });
        await vi.waitFor(() => {
            expect(instance?.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toHaveLength(1);
        });
        expect(instance.state<string>(CHAT_MODEL_STATE).get()).toBe('zz/alpha');

        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-model');

        expect(instance.state<string>(CHAT_MODEL_STATE).get()).toBe('zz/alpha');
        expect(readRememberedModel()).toBe('zz/alpha');
        // The chat itself still opened — only the model inheritance was declined.
        expect(instance.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe('conv-model');
    });
});

describe('chat sessions — the busy label belongs to its own namespace', () => {
    let instance: Dashboard | null = null;

    beforeEach(() => {
        resetStorage();
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        vi.unstubAllGlobals();
    });

    /** One in-flight request a test settles by hand. */
    type Gate = { settle: (response: Response) => void };

    /**
     * Real timers, not fake ones: the settle has to travel through the fetch double
     * and the plugin's awaits, and the harness forbids fake clocks (they deadlock a
     * streamed flow). 30ms is orders of magnitude more than the microtask chain a
     * settled response takes, and adds no flake because nothing else is scheduled.
     */
    const settleMicrotasks = (): Promise<void> =>
        new Promise<void>((resolve) => setTimeout(resolve, 30));

    it('a stale settle cannot clear the busy label of the namespace that replaced it', async () => {
        // S4 — every `finally` is epoch-gated, exactly like the oracle's
        // `if (modeEpoch() === epochAtStart) flag(false)` at :3296 / :3599 / :3787 /
        // :4143. A mode switch calls `activity.reset()` for the NEW namespace
        // (plugins/core.ts:550), so the count the stale flow took is already gone;
        // calling `end()` anyway decrements the count the NEW namespace just took.
        const gates: Gate[] = [];
        installFetch([
            {
                // The listing route, gated by hand: the test settles it AFTER a mode
                // switch, which is the whole point of the case.
                match: (url: string) => url.split('?')[0] === `${TEST_HARNESS_ROOT}/sessions`,
                reply: () => {
                    let settle: (response: Response) => void = () => {};
                    const promise = new Promise<Response>((resolve) => {
                        settle = resolve;
                    });
                    gates.push({ settle });
                    return promise;
                }
            }
        ]);
        instance = createTestChat({ pollIntervalMs: 5_000 });

        // Namespace A: the mount listing is parked mid-flight with 'loading' taken.
        await vi.waitFor(() => {
            expect(gates).toHaveLength(1);
        });
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('loading');

        // Away and back: two namespace bumps (each resets the tracker), and the
        // second one arms a NEW listing that is still running when we settle A.
        instance.state<ChatMode>(CHAT_MODE_STATE).set('offline');
        await vi.waitFor(() => {
            expect(instance?.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
        });
        instance.state<ChatMode>(CHAT_MODE_STATE).set('online');
        await vi.waitFor(() => {
            expect(gates).toHaveLength(2);
        });
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('loading');

        // Settle the STALE attempt from namespace A.
        gates[0].settle(jsonResponse(200, { items: [], next_cursor: null, revision: 1, limit: 100 }));
        await settleMicrotasks();

        // THE REGRESSION: with an unguarded `activity.end('loading')` in that finally,
        // the new namespace's count is zeroed here and `chat.status` reads 'idle'
        // while namespace B's listing is genuinely still in flight.
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('loading');

        // And the tracker is still balanced: the current attempt releases it alone.
        gates[1].settle(jsonResponse(200, { items: [], next_cursor: null, revision: 1, limit: 100 }));
        await vi.waitFor(() => {
            expect(instance?.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
        });
    });
});

describe('chat sessions — an unchanged title is not a write', () => {
    let instance: Dashboard | null = null;
    let double: FetchDouble | null = null;

    beforeEach(() => {
        resetStorage();
    });

    afterEach(() => {
        instance?.dispose();
        instance = null;
        double = null;
        vi.unstubAllGlobals();
    });

    it('rename issues no request at all when the trimmed title matches the stored one', async () => {
        // N1 — the comment on the rename guard has always claimed a
        // `title === record.title` check; the oracle really has it (:3761), and the
        // rebuild only ever had the blank check. The rename rides the WHOLE-HISTORY
        // PUT, so every no-op blur used to re-send the entire conversation and bump
        // `updatedAt` for nothing.
        const record = recordFixture('conv-1');
        seedTrackedIds(['conv-1']);
        double = installHarnessFrom([
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: (url: string, init?: RequestInit) =>
                    (init?.method ?? 'GET') === 'GET' && url.endsWith('/conv-1')
                        ? jsonResponse(200, { conversationId: 'conv-1', conversation: record })
                        : jsonResponse(200, { conversations: [summaryFixture(record)] })
            }
        ]);
        instance = createTestChat({ pollIntervalMs: 5_000 });
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');
        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
            summaryFixture(record)
        ]);
        double.reset();

        // The editor's raw value, whitespace and all: the trim runs BEFORE the
        // comparison, which is why "the same title with padding" is still a no-op.
        await instance.execute<{ sessionId: string; title: string }, Promise<void>>(
            CHAT_SESSION_RENAME_COMMAND,
            { sessionId: 'conv-1', title: '  Hello assistant  ' }
        );

        expect(double.calls()).toEqual([]);
        expect(instance.state<string>(CHAT_STATUS_STATE).get()).toBe('idle');
        expect(instance.state<string>(CHAT_ERROR_STATE).get()).toBe('');
        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
            summaryFixture(record)
        ]);
    });

    it('rename still writes when the title genuinely changed', async () => {
        // The guard must not swallow real renames (the check compares against the
        // row's stored title, not against any value the caller might pass).
        const record = recordFixture('conv-1');
        const renamed = { ...record, title: 'A different name' };
        seedTrackedIds(['conv-1']);
        double = installHarnessFrom([
            {
                match: (url: string) => url === `${TEST_BASE_URL}/conv-1`,
                reply: (url: string, init?: RequestInit) =>
                    (init?.method ?? 'GET') === 'PUT'
                        ? jsonResponse(200, { conversationId: 'conv-1', conversation: renamed })
                        : jsonResponse(200, { conversationId: 'conv-1', conversation: record })
            },
            {
                match: (url: string) => url.startsWith(TEST_BASE_URL),
                reply: () => jsonResponse(200, { conversations: [summaryFixture(record)] })
            }
        ]);
        instance = createTestChat({ pollIntervalMs: 5_000 });
        await instance.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-1');
        double.reset();

        await instance.execute<{ sessionId: string; title: string }, Promise<void>>(
            CHAT_SESSION_RENAME_COMMAND,
            { sessionId: 'conv-1', title: 'A different name' }
        );

        const patch = double.calls().find((call) => call.method === 'PATCH');

        expect(patch).toEqual({
            url: `${TEST_HARNESS_ROOT}/sessions/conv-1`,
            method: 'PATCH',
            body: { title: 'A different name' }
        });
        expect(instance.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get()).toEqual([
            summaryFixture(renamed)
        ]);
    });
});

// B4 — a listing answers with the server's snapshot at REQUEST time. Before the
// mutation generation, a slow `GET /sessions` that overlapped a create/delete/
// rename replaced the whole cell with that older snapshot: the new row vanished,
// the deleted row came back, the rename reverted. The mode bounce is the only
// production trigger for a re-list, so every case parks the ONLINE listing that
// the bounce issues and mutates while it is genuinely in flight.
describe('chat sessions — a stale listing cannot overwrite row mutations (B4)', () => {
    let instance: Dashboard | null = null;

    beforeEach(() => resetStorage());

    afterEach(() => {
        instance?.dispose();
        instance = null;
        vi.unstubAllGlobals();
    });

    /** One held ONLINE listing, plus the counter that parks only the second call. */
    const parkableListing = () => {
        let listCalls = 0;
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });

        return {
            // The MOUNT listing answers immediately; every later one is parked
            // until the test releases it. The page is snapshotted before the gate
            // (plugins/harness.ts sessionsGate), which is what makes it stale.
            sessionsGate: () => {
                listCalls += 1;
                return listCalls === 1 ? undefined : gate;
            },
            calls: () => listCalls,
            release
        };
    };

    /** Switch away and back, which is the production trigger for a fresh ONLINE list. */
    const bounceMode = async (dashboard: Dashboard): Promise<void> => {
        dashboard.state<ChatMode>(CHAT_MODE_STATE).set('offline');
        dashboard.state<ChatMode>(CHAT_MODE_STATE).set('online');
    };

    it('keeps a created row when the parked page predates it', async () => {
        const first = recordFixture('conv-1', { title: 'First', messages: [] });
        const second = recordFixture('conv-2', { title: 'Second', messages: [] });
        seedTrackedIds(['conv-1', 'conv-2']);
        const listing = parkableListing();
        const transport = installHarness({
            records: [first, second],
            models: ['alpha/flash'],
            createdIds: ['conv-new'],
            sessionsGate: listing.sessionsGate
        });
        instance = createTestChat();
        const rows = (): readonly ChatSession[] =>
            instance!.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get();

        await vi.waitFor(() =>
            expect(rows().map((row) => row.conversationId)).toEqual(['conv-1', 'conv-2'])
        );
        await bounceMode(instance);
        await vi.waitFor(() => expect(listing.calls()).toBe(2));

        // The create lands while the page (which predates it) is parked.
        const created = await instance.execute<void, Promise<string | null>>(
            CHAT_SESSION_CREATE_COMMAND
        );
        expect(created).toBe('conv-new');
        expect(rows().map((row) => row.conversationId)).toEqual(['conv-new']);
        expect(transport.recordOf('conv-new')).toBeDefined();

        listing.release();

        // The parked page is reconciled: the NEW row survives, the untouched rows
        // follow the server, and no duplicate is inserted.
        await vi.waitFor(() =>
            expect(rows().map((row) => row.conversationId)).toEqual([
                'conv-new',
                'conv-1',
                'conv-2'
            ])
        );
    });

    it('does not resurrect a row deleted while the page was parked', async () => {
        const first = recordFixture('conv-1', { title: 'First', messages: [] });
        const second = recordFixture('conv-2', { title: 'Second', messages: [] });
        seedTrackedIds(['conv-1', 'conv-2']);
        const listing = parkableListing();
        const transport = installHarness({
            records: [first, second],
            models: ['alpha/flash'],
            sessionsGate: listing.sessionsGate
        });
        instance = createTestChat();
        const rows = (): readonly ChatSession[] =>
            instance!.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get();

        await vi.waitFor(() =>
            expect(rows().map((row) => row.conversationId)).toEqual(['conv-1', 'conv-2'])
        );
        await bounceMode(instance);
        await vi.waitFor(() => expect(listing.calls()).toBe(2));

        // The parked page still CONTAINS conv-1; the DELETE removes it meanwhile.
        await instance.execute<string, Promise<void>>(CHAT_SESSION_DELETE_COMMAND, 'conv-1');
        expect(transport.recordOf('conv-1')).toBeUndefined();

        listing.release();

        await vi.waitFor(() =>
            expect(rows().map((row) => row.conversationId)).toEqual(['conv-2'])
        );
        expect(readTrackedIds()).toEqual(['conv-2']);
    });

    it('keeps a first-turn record created while the MOUNT page was parked (B1+B4)', async () => {
        // The send's own create is a row mutation at the SOURCE seam, not the
        // sessions command seam. The listing's requested-id watermark is what keeps
        // it: the id was not requested, it is tracked now, so the row is newer than
        // the page. Without it a slow mount read would erase the ONLY sidebar row
        // that makes a failed first send's draft recoverable.
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const transport = installHarness({
            records: [],
            models: ['alpha/flash'],
            createdIds: ['conv-1'],
            reply: 'unused',
            sessionsGate: () => gate,
            passthrough: [
                {
                    match: (url: string, method?: string) =>
                        method === 'POST' &&
                        url.split('?')[0] === `${TEST_HARNESS_ROOT}/sessions/conv-1/tasks`,
                    reply: () => errorResponse(500, 'Turn refused')
                }
            ]
        });
        instance = createTestChat({ pollIntervalMs: 60_000 });
        const dashboard = instance;
        const cells = dashboard.service<ChatCells>(CHAT_CELLS_SERVICE);
        const runtime = dashboard.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        const rows = (): readonly ChatSession[] =>
            dashboard.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get();

        await vi.waitFor(() => expect(cells.model.get()).toBe('alpha/flash'));
        // The mount read is genuinely parked: no rows yet, and its page is the
        // empty snapshot the create below will postdate.
        expect(rows()).toEqual([]);
        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions?`).length).toBe(1);

        cells.draft.set('A question');
        await dashboard.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);

        // The create committed a record, the turn failed, and B1 kept the record as
        // the selectable destination.
        const keptId = runtime.surface().replace('session:', '');
        expect(keptId).toBe('conv-1');
        expect(rows().map((row) => row.conversationId)).toEqual(['conv-1']);
        expect(cells.draft.get()).toBe('A question');
        expect(cells.error.get()).toBe('Turn refused');
        expect(readTrackedIds()).toEqual(['conv-1']);

        const beforePage = rows();
        release();
        // The parked page applies (a fresh list reference) but cannot drop the row
        // that was created after its snapshot.
        await vi.waitFor(() => expect(rows()).not.toBe(beforePage));
        expect(rows().map((row) => row.conversationId)).toEqual(['conv-1']);
        // The online create answers an empty COMPLETE session (the harness
        // preset); what matters is that the row itself survives the stale page.
        expect(rows()[0]).toMatchObject({ conversationId: 'conv-1', messageCount: 0 });
        // The draft/error destination is still the kept record.
        expect(cells.activeSessionId.get()).toBe('conv-1');
        expect(cells.draft.get()).toBe('A question');
        expect(cells.error.get()).toBe('Turn refused');
    });

    it('keeps a rename applied while the page was parked', async () => {
        const first = recordFixture('conv-1', { title: 'First', messages: [] });
        const second = recordFixture('conv-2', { title: 'Second', messages: [] });
        seedTrackedIds(['conv-1', 'conv-2']);
        const listing = parkableListing();
        const transport = installHarness({
            records: [first, second],
            models: ['alpha/flash'],
            sessionsGate: listing.sessionsGate
        });
        instance = createTestChat();
        const rows = (): readonly ChatSession[] =>
            instance!.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get();

        await vi.waitFor(() =>
            expect(rows().map((row) => row.conversationId)).toEqual(['conv-1', 'conv-2'])
        );
        await bounceMode(instance);
        await vi.waitFor(() => expect(listing.calls()).toBe(2));

        await instance.execute(CHAT_SESSION_RENAME_COMMAND, {
            sessionId: 'conv-2',
            title: 'Renamed while parked'
        });
        expect(transport.recordOf('conv-2')?.title).toBe('Renamed while parked');

        listing.release();

        // The fetched page still carries "Second"; the local rename is newer.
        await vi.waitFor(() =>
            expect(
                rows().map((row) => [row.conversationId, row.title])
            ).toEqual([
                ['conv-1', 'First'],
                ['conv-2', 'Renamed while parked']
            ])
        );
    });
});

// B5 — delete/select race. The delete's completion must clear the deleted
// conversation when it is the CURRENTLY open one, even if it was idle when the
// DELETE started; and it must not steal a different conversation selected
// afterwards.
describe('chat sessions — delete/select race (B5)', () => {
    let instance: Dashboard | null = null;

    beforeEach(() => resetStorage());

    afterEach(() => {
        instance?.dispose();
        instance = null;
        vi.unstubAllGlobals();
    });

    const setupRace = () => {
        const recordA = recordFixture('conv-a', {
            title: 'Chat A',
            messages: [{ role: 'user', content: 'A question' }]
        });
        const recordB = recordFixture('conv-b', {
            title: 'Chat B',
            messages: [{ role: 'user', content: 'B question' }]
        });
        seedTrackedIds(['conv-a', 'conv-b']);
        let deleteStarted = false;
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const transport = installHarness({
            records: [recordA, recordB],
            models: ['alpha/flash'],
            sessionDeleteGate: () => {
                deleteStarted = true;
                return gate;
            }
        });
        return {
            transport,
            started: () => deleteStarted,
            release,
            recordA,
            recordB
        };
    };

    it('clears the deleted row selected while its DELETE was in flight', async () => {
        const race = setupRace();
        instance = createTestChat();
        const dashboard = instance;
        const runtime = dashboard.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        const rows = (): readonly ChatSession[] =>
            dashboard.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get();

        await vi.waitFor(() =>
            expect(rows().map((row) => row.conversationId)).toEqual(['conv-a', 'conv-b'])
        );
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-a');
        expect(dashboard.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual([
            { role: 'user', content: 'A question' }
        ]);

        // The DELETE starts while B is IDLE (`wasActive` false) and parks.
        const deletion = dashboard.execute<string, Promise<void>>(
            CHAT_SESSION_DELETE_COMMAND,
            'conv-b'
        );
        await vi.waitFor(() => expect(race.started()).toBe(true));

        // The operator selects the doomed row while the removal is in flight.
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-b');
        expect(dashboard.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe('conv-b');
        expect(dashboard.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual([
            { role: 'user', content: 'B question' }
        ]);

        race.release();
        await deletion;

        // The CURRENT id at completion is the deleted one, so the surface clears
        // (even though the stale `wasActive` flag said B was closed at start).
        expect(dashboard.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBeNull();
        expect(dashboard.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual([]);
        expect(rows().map((row) => row.conversationId)).toEqual(['conv-a']);
        expect(readTrackedIds()).toEqual(['conv-a']);
        // The deleted conversation's keyed entry is gone, not restorable.
        expect(
            runtime.peek(runtime.keyFor('online', runtime.sessionSurface('conv-b')))
        ).toBeUndefined();
    });

    it('leaves a different conversation selected during the DELETE open', async () => {
        const race = setupRace();
        instance = createTestChat();
        const dashboard = instance;
        const rows = (): readonly ChatSession[] =>
            dashboard.state<readonly ChatSession[]>(CHAT_SESSIONS_STATE).get();

        await vi.waitFor(() =>
            expect(rows().map((row) => row.conversationId)).toEqual(['conv-a', 'conv-b'])
        );
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-a');

        const deletion = dashboard.execute<string, Promise<void>>(
            CHAT_SESSION_DELETE_COMMAND,
            'conv-b'
        );
        await vi.waitFor(() => expect(race.started()).toBe(true));

        // Select the doomed B, then move to A again: the LATEST intent is A.
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-b');
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-a');
        expect(dashboard.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe('conv-a');

        race.release();
        await deletion;

        // The deleted id is not the CURRENT selection: A keeps the surface and
        // its transcript; only the row disappears.
        expect(dashboard.state<string | null>(CHAT_ACTIVE_SESSION_STATE).get()).toBe('conv-a');
        expect(dashboard.state<readonly unknown[]>(CHAT_TRANSCRIPT_STATE).get()).toEqual([
            { role: 'user', content: 'A question' }
        ]);
        expect(rows().map((row) => row.conversationId)).toEqual(['conv-a']);
    });
});

// B6 — the same conversation id may be tracked in BOTH namespaces (the store
// supports same-string dual ownership). A run in one transport must not be found
// by the other's delete/clear/preload guard, while the SAME namespace's guard
// must stay exactly as conservative as before.
describe('chat sessions — run guards are namespace-scoped (B6)', () => {
    let instance: Dashboard | null = null;

    beforeEach(() => resetStorage());

    afterEach(() => {
        instance?.dispose();
        instance = null;
        vi.unstubAllGlobals();
    });

    it('allows an ONLINE delete while the same id runs OFFLINE, and still refuses ONLINE', async () => {
        const shared = recordFixture('shared-id', { title: 'Online copy', messages: [] });
        const guarded = recordFixture('guarded-id', { title: 'Guarded', messages: [] });
        seedTrackedIds(['shared-id', 'guarded-id']);
        const transport = installHarness({
            records: [shared, guarded],
            models: ['alpha/flash']
        });
        instance = createTestChat();
        const dashboard = instance;
        const runtime = dashboard.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        const offlineCopy = recordFixture('shared-id', { title: 'Offline copy', messages: [] });

        await vi.waitFor(() =>
            expect(
                dashboard
                    .state<readonly ChatSession[]>(CHAT_SESSIONS_STATE)
                    .get()
                    .map((row) => row.conversationId)
            ).toEqual(['shared-id', 'guarded-id'])
        );
        upsertLocalConversation(offlineCopy);

        // The OFFLINE namespace is busy with the same string id; the ONLINE delete
        // targets the online record and must not be blocked by it.
        const offlineKey = runtime.keyFor('offline', runtime.sessionSurface('shared-id'));
        const offlineRun = runtime.beginRun(offlineKey, {
            requestId: 'request-offline',
            kind: 'send',
            sessionId: 'shared-id',
            mode: 'offline',
            providerBase: 'http://provider.test/v1',
            controller: null
        });
        expect(offlineRun).not.toBeNull();
        // The default lookup is the ACTIVE namespace (online), so it sees nothing.
        expect(runtime.runForSession('shared-id')).toBeNull();
        expect(runtime.runForSession('shared-id', 'offline')).toBe(offlineRun);

        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_DELETE_COMMAND, 'shared-id');
        expect(transport.recordOf('shared-id')).toBeUndefined();
        // The other transport keeps its record AND its run.
        expect(readLocalConversations()['shared-id']?.title).toBe('Offline copy');
        expect(runtime.run(offlineKey)).toBe(offlineRun);

        // The SAME namespace's guard is unchanged: an ONLINE run on another id
        // refuses its delete (the record stays listed and on the server).
        const onlineKey = runtime.keyFor('online', runtime.sessionSurface('guarded-id'));
        const onlineRun = runtime.beginRun(onlineKey, {
            requestId: 'request-online',
            kind: 'send',
            sessionId: 'guarded-id',
            mode: 'online',
            providerBase: '',
            controller: null
        });
        expect(onlineRun).not.toBeNull();
        await dashboard.execute<string, Promise<void>>(CHAT_SESSION_DELETE_COMMAND, 'guarded-id');
        expect(transport.recordOf('guarded-id')).toBeDefined();
        expect(runtime.run(onlineKey)).toBe(onlineRun);
        expect(
            dashboard
                .state<readonly ChatSession[]>(CHAT_SESSIONS_STATE)
                .get()
                .map((row) => row.conversationId)
        ).toEqual(['guarded-id']);
    });
});
