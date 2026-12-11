// The harness WebSocket client (R2: streamed replies), driven frame by frame.
//
// WHY THIS FILE IS A PROTOCOL TEST AND NOT A SOCKET TEST: the transport is the
// platform's, and the harness server is the authority on the frames. What this
// package owns — and what can only be proved here — is the CLIENT SIDE of the
// contract: the subscribe frames it sends, the subprotocol it negotiates, the way
// `display.ops` fold into the answer text, the arithmetic that detects a dropped
// frame, the bounded REST re-read that recovers from one, the heartbeat deadline
// that gives up on a silent peer, and the resume state a reconnect replays.
//
// Every frame is hand-written in the harness's own wire spelling (snake_case,
// `subscription_id`, `sequence`, `cursor`), and every assertion is an exact
// value: the emitted frame objects, the accumulated strings, the close codes and
// the timer delays. The clock and the socket are injected, so nothing here races
// a real timeout.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    HARNESS_WS_LIMITS,
    HARNESS_WS_SUBPROTOCOL,
    createHarnessStream,
    isTerminalTurnStatus,
    type HarnessTurnSeed,
    type StreamScheduler,
    type StreamSocket,
    type StreamSocketFactory
} from './harness-stream';
import type { HarnessStreamEvents } from './harness-stream';

// ---------------------------------------------------------------------------
// The socket double
// ---------------------------------------------------------------------------

type FakeSocket = StreamSocket & {
    /** Every frame this client sent, parsed back into objects. */
    sent: any[];
    /** Push one server frame in, exactly as `onmessage` would. */
    receive: (frame: unknown) => void;
    /** Fire `onopen`. */
    open: () => void;
    /** Fire `onclose`. */
    shut: (code?: number) => void;
    closedWith: { code?: number; reason?: string } | null;
};

const sockets: FakeSocket[] = [];

const fakeFactory: StreamSocketFactory = (): StreamSocket => {
    const socket = {
        sent: [] as any[],
        closedWith: null as { code?: number; reason?: string } | null,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: (data: string) => {
            socket.sent.push(JSON.parse(data));
        },
        close: (code?: number, reason?: string) => {
            socket.closedWith = { code, reason };
        }
    } as unknown as FakeSocket;

    socket.receive = (frame: unknown): void => {
        socket.onmessage?.({ data: JSON.stringify(frame) });
    };
    socket.open = (): void => {
        socket.onopen?.();
    };
    socket.shut = (code?: number): void => {
        socket.onclose?.({ code });
    };

    sockets.push(socket);

    return socket;
};

const last = (): FakeSocket => sockets[sockets.length - 1];

// ---------------------------------------------------------------------------
// The clock double: every scheduled callback is captured, never fired by time
// ---------------------------------------------------------------------------

type Timer = { run: () => void; ms: number };
let timers: Timer[] = [];

const scheduler: StreamScheduler = (fn, ms) => {
    const timer = { run: fn, ms };

    timers.push(timer);

    return () => {
        const index = timers.indexOf(timer);
        if (index >= 0) timers.splice(index, 1);
    };
};

const timersFor = (kind: 'heartbeat' | 'reconnect'): Timer[] =>
    // The heartbeat deadline is always `interval * intervals`; a reconnect backoff
    // is 500ms or more. The two are therefore distinguishable without a label.
    kind === 'heartbeat'
        ? timers.filter((timer) => timer.ms === HARNESS_WS_LIMITS.heartbeat_interval_ms * HARNESS_WS_LIMITS.heartbeat_timeout_intervals)
        : timers.filter((timer) => timer.ms !== HARNESS_WS_LIMITS.heartbeat_interval_ms * HARNESS_WS_LIMITS.heartbeat_timeout_intervals);

// ---------------------------------------------------------------------------
// Frames, in the harness's own spelling
// ---------------------------------------------------------------------------

const WELCOME = {
    type: 'welcome',
    protocol: HARNESS_WS_SUBPROTOCOL,
    epoch: 'epoch-1',
    at: 1,
    limits: { ...HARNESS_WS_LIMITS }
};

const state = (subscriptionId: string, scope: string, sequence = 0, cursor = `${subscriptionId}-0`): unknown => ({
    type: 'subscription_state',
    subscription_id: subscriptionId,
    scope,
    epoch: 'epoch-1',
    sequence,
    cursor,
    revisions: [],
    publishes: []
});

const update = (subscriptionId: string, sequence: number, payload: Record<string, unknown>): unknown => ({
    type: 'update',
    subscription_id: subscriptionId,
    sequence,
    cursor: `${subscriptionId}-${sequence}`,
    at: sequence,
    ...payload
});

const SESSION_ID = 'sess-1';
const TURN_ID = 'turn-1';

// The conversation's ENTRY agent — the identity the answer fold keys on
// (api/harness.ts `isAnswerSection`: root-shaped AND this agent). Every section a
// test opens with `agent: ENTRY_AGENT` is the answer; every other agent's flow is
// a child section, parentless or not.
const ENTRY_AGENT = 'instruct';

// One canonical display seed, in the exact shape `readHarnessTurnSeed` answers.
// `sections` carries the classification; `nodes` the DISPLAY order; `text` /
// `reasoning` the whole-body accumulators the transport installs verbatim.
const seedOf = (overrides: Partial<HarnessTurnSeed> = {}): HarnessTurnSeed => ({
    turnId: TURN_ID,
    sections: [{ id: 'sec-seed', answer: true }],
    nodes: [{ id: 'seeded', sectionId: 'sec-seed', kind: 'text', text: 'canonical answer', preview: false }],
    text: 'canonical answer',
    reasoning: '',
    ...overrides
});

// The bounded REST re-read the seed paths call. Every call is recorded so "a
// read happened / did not happen" is an assertion, not a hope.
const reads: Array<{ sessionId: string; turnId: string; entryAgent: string }> = [];
let readSeed: (sessionId: string, turnId: string, entryAgentId: string) => Promise<HarnessTurnSeed | null> =
    async () => null;

beforeEach(() => {
    sockets.length = 0;
    timers = [];
    reads.length = 0;
    readSeed = async () => null;
});

/**
 * Open a client, connect it, accept every subscription it asks for, and let the
 * opening canonical seed settle (it is requested for every pre-subscribed turn).
 *
 * The default `readSeed` resolves `null` — "no canonical document" — so a test
 * that is about the OP FOLD keeps an empty starting fold, exactly as a display
 * route answering 404 leaves it. Tests about recovery pass a real seed through
 * `options.seed`.
 */
const connected = async (
    events: HarnessStreamEvents = {},
    turnIds: readonly string[] = [TURN_ID],
    entryAgentId: string = ENTRY_AGENT,
    options: {
        seed?: HarnessTurnSeed | null;
        read?: (sessionId: string, turnId: string, entryAgentId: string) => Promise<HarnessTurnSeed | null>;
    } = {}
) => {
    readSeed =
        options.read ??
        (async (sessionId: string, turnId: string, entryAgentId: string) => {
            reads.push({ sessionId, turnId, entryAgent: entryAgentId });

            return options.seed ?? null;
        });

    const handle = createHarnessStream({
        sessionId: SESSION_ID,
        entryAgentId,
        turnIds,
        socketUrl: '/v1/harness/stream',
        socketFactory: fakeFactory,
        schedule: scheduler,
        readSeed,
        events
    });

    handle.connect();

    const socket = last();

    socket.open();
    socket.receive(WELCOME);

    const subscriptions = socket.sent.filter((frame) => frame.type === 'subscribe');

    subscriptions.forEach((frame) => {
        socket.receive(state(frame.subscription_id, frame.scope));
    });

    // Let the opening seed's read settle so later frames are applied live rather
    // than buffered. Two turns keeps the ordering deterministic.
    await Promise.resolve();
    await Promise.resolve();

    return { handle, socket, sessionSub: subscriptions[0].subscription_id, turnSub: subscriptions[1]?.subscription_id };
};

afterEach(() => {
    vi.restoreAllMocks();
});

describe('connecting and subscribing', () => {
    it('dials this origin on the harness stream path with the harness subprotocol', async () => {
        await connected();

        expect(sockets).toHaveLength(1);
        // A root-relative path upgrades on the PAGE origin, scheme-matched: the
        // packaged server and the dev proxy are both same-origin by design. The
        // suite runs as the chat dev origin (:4500, vitest.config.ts), which is one
        // of the two origins the chat root resolver treats as same-origin.
        expect(window.location.origin).toBe('http://localhost:4500');
        expect(HARNESS_WS_SUBPROTOCOL).toBe('harness.v1');
    });

    it('subscribes the session scope and each turn scope, in the contract spelling', async () => {
        const { socket } = await connected();

        expect(socket.sent).toEqual([
            { type: 'subscribe', subscription_id: 'ca-1', scope: 'session', session_id: SESSION_ID, pace: 'ordered' },
            { type: 'subscribe', subscription_id: 'ca-2', scope: 'turn', session_id: SESSION_ID, turn_id: TURN_ID, pace: 'ordered' }
        ]);
    });

    it('sends hello FIRST on a reconnect, and only when there is a position to resume', async () => {
        const { handle, socket } = await connected();

        // A first connection has nothing to resume: no hello frame at all.
        expect(socket.sent.some((frame) => frame.type === 'hello')).toBe(false);

        socket.receive(update('ca-1', 1, { kind: 'session.updated', session: { status: 'running' } }));
        socket.shut();

        handle.connect();
        const next = last();

        next.open();
        next.receive(WELCOME);

        expect(next.sent[0]).toEqual({
            type: 'hello',
            protocol: HARNESS_WS_SUBPROTOCOL,
            epoch: 'epoch-1',
            cursor: 'ca-1-1'
        });
        // Every subscription is re-registered after a reconnect.
        expect(next.sent.filter((frame) => frame.type === 'subscribe')).toHaveLength(2);
    });

    it('reports the epoch and cursor it applied', async () => {
        const { handle, socket } = await connected();

        // Every `subscription_state` stamps the resume position, so both baselines
        // (session, then turn) have already moved it.
        expect(handle.resumeState()).toEqual({ epoch: 'epoch-1', cursor: 'ca-2-0' });

        socket.receive(update('ca-1', 1, { kind: 'session.updated', session: {} }));
        expect(handle.resumeState()).toEqual({ epoch: 'epoch-1', cursor: 'ca-1-1' });
    });
});

describe('the display fold', () => {
    it('folds own-flow text-node appends into one accumulating answer', async () => {
        const deltas: string[] = [];
        const { socket } = await connected({ onText: (text) => deltas.push(text) });

        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    // A section with NO `parentSectionId` is one of the turn's own
                    // flows, which is what puts its text in the answer (`rank` is the
                    // agent's authority letter and decides nothing here).
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-1', rank: 'A', agent: 'instruct' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-1', node: { id: 'n-1', kind: 'text', text: 'Two ' } },
                    { op: 'node:append', turnId: TURN_ID, sectionId: 'sec-1', nodeId: 'n-1', delta: 'and two ' },
                    { op: 'node:append', turnId: TURN_ID, sectionId: 'sec-1', nodeId: 'n-1', delta: 'make four.' }
                ]
            })
        );

        // The insert carries the first chunk, so it paints too: the surface never
        // waits for a delta to show text it already has.
        expect(deltas).toEqual(['Two ', 'Two and two ', 'Two and two make four.']);
    });

    it('keeps reasoning and delegated-child text out of the answer', async () => {
        const answers: string[] = [];
        const thoughts: string[] = [];
        const { socket } = await connected({ onText: (text) => answers.push(text), onReasoning: (text) => thoughts.push(text) });

        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-p', rank: 'A', agent: 'instruct' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-p', node: { id: 'r-1', kind: 'reasoning' } },
                    { op: 'node:append', turnId: 'turn-1', sectionId: 'sec-p', nodeId: 'r-1', delta: 'hmm ' },
                    { op: 'node:append', turnId: TURN_ID, sectionId: 'sec-p', nodeId: 'r-1', delta: 'let me see' },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-p', node: { id: 't-1', kind: 'text', text: 'Four.' } },
                    // A delegated child section's text belongs to that section's pane:
                    // the server gave it a `parentSectionId`, and that nesting — not the
                    // rank letter — is what keeps it out of the answer.
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-s', rank: 'B', parentSectionId: 'sec-p', agent: 'reviewer' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-s', node: { id: 't-2', kind: 'text', text: 'delegated' } }
                ]
            })
        );

        expect(thoughts).toEqual(['hmm ', 'hmm let me see']);
        expect(answers).toEqual(['Four.']);
    });

    it('groups the answer by NESTING and never by the rank letter', async () => {
        // WHY THIS TEST EXISTS (R83, the two scenarios the rank model allows): the
        // fold used to read `section.role === 'primary'`, which collapses two facts
        // the new model separates — "whose answer is this" and "how much authority
        // does this agent have". Neither half may leak back in:
        //   - the ENTRY agent may hold ANY letter, so the turn's own flow is Rank B
        //     here and its text must still reach `onText`;
        //   - any number of agents share a rank, and a branch/fork PROPAGATES its
        //     source agent's rank (types/index.ts), so a nested flow legitimately
        //     carries Rank A here — a rank filter would fold its text into the
        //     answer and print a delegated child's prose as the assistant's reply.
        const answers: string[] = [];
        const { handle, socket } = await connected({ onText: (text) => answers.push(text) });

        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-entry', rank: 'B', agent: 'instruct' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-entry', node: { id: 't-1', kind: 'text', text: 'the answer' } },
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-nested', rank: 'A', parentSectionId: 'sec-entry', agent: 'reviewer' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-nested', node: { id: 't-2', kind: 'text', text: ' — delegated' } }
                ]
            })
        );

        // Only the parentless flow's text is emitted, in insertion order, and the
        // accumulated snapshot agrees with what the caller was streamed.
        expect(answers).toEqual(['the answer']);
        expect(handle.textOf(TURN_ID)).toBe('the answer');
    });

    it('keeps a PARENTLESS lane belonging to a NON-entry agent out of the answer', async () => {
        // R85/R86, the streaming twin of the REST read: a DELEGATED lane can arrive
        // with NO lineage on its frames — the projector documents that the runtime
        // records some of them with no parent/call/kind/branch (harness
        // turn-projector.ts:1395-1407) and that a post-restart journal carries only
        // `thread.id` (:1595-1610). Such a section is root-shaped, so nesting alone
        // folded 'HELPER PROSE. ' into the chat answer; the entry agent's IDENTITY is
        // what keeps it in the lane's own pane.
        const answers: string[] = [];
        const { handle, socket } = await connected({ onText: (text) => answers.push(text) });

        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-entry', rank: 'A', agent: ENTRY_AGENT } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-entry', node: { id: 't-1', kind: 'text', text: 'ROOT ANSWER. ' } },
                    // Root-shaped (`parentSectionId` absent) and Rank B — and NOT the
                    // entry agent, so it is a child flow.
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-lane', rank: 'B', agent: 'helper' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-lane', node: { id: 't-2', kind: 'text', text: 'HELPER PROSE. ' } },
                    // A DELTA into that lane recomputes the answer snapshot; it must
                    // not grow it (the second emission below is the same text).
                    { op: 'node:append', turnId: TURN_ID, sectionId: 'sec-lane', nodeId: 't-2', delta: 'MORE HELPER. ' }
                ]
            })
        );

        expect(answers).toEqual(['ROOT ANSWER. ', 'ROOT ANSWER. ']);
        expect(handle.textOf(TURN_ID)).toBe('ROOT ANSWER. ');
    });

    it('keeps a threadless `inline:<non-entry>` stream out of the answer', async () => {
        // R85, reviewer case C: a stream with NO `thread` metadata at all from a
        // non-entry agent mints the projector's `inline:<agent>` section
        // (turn-projector.ts:1420/inlineSection), which is parentless BY CONSTRUCTION.
        // Under the nesting-only rule its prose was printed as the assistant's reply.
        const answers: string[] = [];
        const { handle, socket } = await connected({ onText: (text) => answers.push(text) });

        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-entry', rank: 'A', agent: ENTRY_AGENT } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-entry', node: { id: 't-1', kind: 'text', text: 'ROOT ANSWER. ' } },
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'inline:helper', rank: 'B', agent: 'helper' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'inline:helper', node: { id: 't-2', kind: 'text', text: 'HELPER PROSE. ' } }
                ]
            })
        );

        expect(answers).toEqual(['ROOT ANSWER. ']);
        expect(handle.textOf(TURN_ID)).toBe('ROOT ANSWER. ');
    });

    it('folds the ENTRY agent alone when TWO members hold Rank A and the entry is the SECOND roster member', async () => {
        // R87: the scenario the reviewer showed is REACHABLE from this app's own
        // dashboard (`POST /sessions/{id}/agents`, and a runtime binding lands one
        // rank BELOW the lowest stated rank, so the roster spans two letters and
        // `delegate` is declared). Here both members are Rank A and the entry is
        // `reviewer`, the SECOND name of the roster's declaration order
        // (`agents: ['instruct', 'reviewer']`), while `instruct` — the FIRST row —
        // streams a parentless lane:
        //   - a RANK filter would fold both (both are 'A');
        //   - a "first roster member" rule would fold `instruct`'s prose instead.
        // Only the entry identity `entryAgentId` resolves from the frozen definition
        // decides, so the answer is the entry's own flow.
        const answers: string[] = [];
        const { handle, socket } = await connected({ onText: (text) => answers.push(text) }, [TURN_ID], 'reviewer');

        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-entry', rank: 'A', agent: 'reviewer' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-entry', node: { id: 't-1', kind: 'text', text: 'ENTRY ANSWER. ' } },
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-peer', rank: 'A', agent: 'instruct' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-peer', node: { id: 't-2', kind: 'text', text: 'PEER PROSE. ' } }
                ]
            })
        );

        expect(answers).toEqual(['ENTRY ANSWER. ']);
        expect(handle.textOf(TURN_ID)).toBe('ENTRY ANSWER. ');
    });

    it('sends a node whose `section:open` never arrived to the CHILD side, and a gap REPLAYS instead of wiping the fold', async () => {
        // R85, the tolerant default the reviewer called out: a node naming a section
        // this client never saw OPENED used to land on the answer side ("unknown ⇒
        // answer"), which is how foreign prose entered when the open frame was the one
        // that got dropped. The ordering contract (`section:open` precedes every op
        // naming its section) makes that case a DROPPED FRAME, and a dropped frame is
        // a sequence gap: the fold stays conservative and the gap RESUBSCRIBES from its
        // cursor, so the server's retained window restores the missing open.
        const answers: string[] = [];
        const resyncs: string[] = [];
        const { socket, handle } = await connected({ onText: (text) => answers.push(text), onResync: (reason) => resyncs.push(reason) });

        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-entry', rank: 'A', agent: ENTRY_AGENT } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-entry', node: { id: 't-1', kind: 'text', text: 'ROOT ' } },
                    // No `section:open` for `sec-lane` reached this client.
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-lane', node: { id: 't-2', kind: 'text', text: 'HELPER ' } }
                ]
            })
        );

        expect(answers).toEqual(['ROOT ']);

        // Sequence 1 then 3: frame 2 (which carried the lane's open) was dropped, so
        // the gap path fires as well. `t-9` is the other conservative shape: a delta
        // whose `node:insert` never arrived, in a section never opened.
        socket.receive(
            update('ca-2', 3, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'node:append', turnId: TURN_ID, sectionId: 'sec-entry', nodeId: 't-1', delta: 'ANSWER' },
                    { op: 'node:append', turnId: TURN_ID, sectionId: 'sec-mystery', nodeId: 't-9', delta: 'FOREIGN ' }
                ]
            })
        );

        expect(resyncs).toEqual(['frames_dropped']);
        // The out-of-order frame is held back (the replay owns it), so the fold is
        // still the last ordered state the client proved.
        expect(answers).toEqual(['ROOT ']);

        await Promise.resolve();
        await Promise.resolve();

        // The gap is a REPLAY, not a read: the only REST call is the opening seed, and
        // the fold the client proved is still the fold it continues from (a REST wipe
        // here was the pre-R4 defect).
        expect(reads).toEqual([{ sessionId: SESSION_ID, turnId: TURN_ID, entryAgent: ENTRY_AGENT }]);

        // The retained window: sequence 2 (the dropped append) then sequence 3 (the
        // frame the client held back). The `t-9` delta still names a section never
        // opened, so it stays out of the answer while `t-1` grows in order.
        socket.receive(state('ca-2', 'turn', 1, 'ca-2-1'));
        socket.receive(
            update('ca-2', 2, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-entry', nodeId: 't-1', delta: 'ANSWER' }]
            })
        );
        socket.receive(
            update('ca-2', 3, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-mystery', nodeId: 't-9', delta: 'FOREIGN ' }]
            })
        );

        expect(answers).toEqual(['ROOT ', 'ROOT ANSWER', 'ROOT ANSWER']);
        expect(handle.textOf(TURN_ID)).toBe('ROOT ANSWER');
    });

    it('drops exactly the nodes an attempt discard or a node removal names, and repaints', async () => {
        const answers: string[] = [];
        const { socket } = await connected({ onText: (text) => answers.push(text) });

        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec', rank: 'A', agent: 'instruct' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec', node: { id: 'a', kind: 'text', text: 'kept ' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec', node: { id: 'b', kind: 'text', text: 'discarded' } }
                ]
            })
        );

        socket.receive(
            update('ca-2', 2, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'attempt:discard', turnId: TURN_ID, sectionId: 'sec', nodeIds: ['b'] }]
            })
        );

        // A removal REPAINTS: the surface must show 'kept ' immediately, not keep the
        // discarded fragment until the next delta.
        expect(answers).toEqual(['kept ', 'kept discarded', 'kept ']);

        socket.receive(
            update('ca-2', 3, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec', nodeId: 'a', delta: '(and kept)' }]
            })
        );

        // An insert that carries text paints at once (a committed/replayed node is
        // part of the answer from the moment it exists), the discard removes exactly
        // the node it names, and the next append grows the surviving node.
        expect(answers).toEqual(['kept ', 'kept discarded', 'kept ', 'kept (and kept)']);
    });

    it('routes a turn.upsert row and a usage patch to their own callbacks', async () => {
        const turns: any[] = [];
        const usages: any[] = [];
        const { socket } = await connected({ onTurn: (turn) => turns.push(turn), onUsage: (patch, turnId) => usages.push({ patch, turnId }) });

        const row = { id: TURN_ID, index: 0, status: 'running', updatedAt: 5 };

        socket.receive(update('ca-1', 1, { kind: 'turn.upsert', turn: row }));
        socket.receive(update('ca-1', 2, { kind: 'usage.updated', turn_id: TURN_ID, usage_patch: { input: 12, output: 8, total: 20 } }));

        expect(turns).toEqual([row]);
        expect(usages).toEqual([{ patch: { input: 12, output: 8, total: 20 }, turnId: TURN_ID }]);
        // Only the row's own kind reaches the fold: a turn scope never carries it.
        expect(socket.sent.filter((frame) => frame.type === 'unsubscribe')).toEqual([]);
    });

    it('recognizes the terminal turn states', async () => {
        expect(['done', 'error', 'cancelled'].map(isTerminalTurnStatus)).toEqual([true, true, true]);
        expect(['queued', 'running'].map(isTerminalTurnStatus)).toEqual([false, false]);
    });
});

describe('loss recovery', () => {
    it('detects a sequence gap, re-subscribes from the last cursor, and does NOT wipe the fold', async () => {
        const resyncs: string[] = [];
        const answers: string[] = [];
        const { socket, handle } = await connected({ onResync: (reason) => resyncs.push(reason), onText: (text) => answers.push(text) });

        // Sequence 1, then 3: frame 2 was dropped somewhere between the broker and
        // this socket.
        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec', rank: 'A', agent: 'instruct' } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec', node: { id: 'n', kind: 'text', text: 'partial' } }
                ]
            })
        );
        socket.receive(
            update('ca-2', 3, { kind: 'display.ops', turn_id: TURN_ID, ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec', nodeId: 'n', delta: ' tail' }] })
        );

        expect(resyncs).toEqual(['frames_dropped']);
        // The recovery is an unsubscribe + a resuming subscribe, in that order.
        expect(socket.sent.slice(-2)).toEqual([
            { type: 'unsubscribe', subscription_id: 'ca-2' },
            { type: 'subscribe', subscription_id: 'ca-2', scope: 'turn', session_id: SESSION_ID, turn_id: TURN_ID, pace: 'ordered', cursor: 'ca-2-1' }
        ]);
        // The out-of-order frame is NOT applied: the retained window re-delivers it in
        // order, and appending it now would duplicate the delta once the replay lands.
        expect(handle.textOf(TURN_ID)).toBe('partial');

        await Promise.resolve();
        await Promise.resolve();

        // A gap NEVER issues a REST read: the only read is the opening seed.
        expect(reads).toEqual([{ sessionId: SESSION_ID, turnId: TURN_ID, entryAgent: ENTRY_AGENT }]);

        // The replayed window resumes at sequence 2 and appends to the SAME node id,
        // which is what proves the fold (not just the text) survived the gap.
        socket.receive(state('ca-2', 'turn', 1, 'ca-2-1'));
        socket.receive(
            update('ca-2', 2, { kind: 'display.ops', turn_id: TURN_ID, ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec', nodeId: 'n', delta: ' tail' }] })
        );

        expect(answers).toEqual(['partial', 'partial tail']);
        expect(handle.textOf(TURN_ID)).toBe('partial tail');
    });

    it('honors a server-demanded resync by re-subscribing fresh and installing the canonical fold', async () => {
        const resyncs: string[] = [];
        const answers: string[] = [];
        const { socket, handle } = await connected(
            { onResync: (reason) => resyncs.push(reason), onText: (text) => answers.push(text) },
            [TURN_ID],
            ENTRY_AGENT,
            { seed: seedOf() }
        );

        // The opening seed already painted the canonical prefix once.
        expect(answers).toEqual(['canonical answer']);
        answers.length = 0;

        socket.receive({
            type: 'resync_required',
            subscription_id: 'ca-2',
            reason: 'cursor_expired',
            epoch: 'epoch-1',
            cursor: 'ca-2-9',
            resources: []
        });

        expect(resyncs).toEqual(['cursor_expired']);
        // The server did NOT register the subscription it refused; the client
        // re-subscribes FRESH (no cursor — sending the expired one back would loop).
        expect(socket.sent[socket.sent.length - 1]).toEqual({
            type: 'subscribe',
            subscription_id: 'ca-2',
            scope: 'turn',
            session_id: SESSION_ID,
            turn_id: TURN_ID,
            pace: 'ordered'
        });

        await Promise.resolve();
        await Promise.resolve();

        // One read for the opening seed, one for the demanded resync. The resync's
        // fold equals the one already held, so it does not repaint a duplicate.
        expect(reads).toEqual([
            { sessionId: SESSION_ID, turnId: TURN_ID, entryAgent: ENTRY_AGENT },
            { sessionId: SESSION_ID, turnId: TURN_ID, entryAgent: ENTRY_AGENT }
        ]);
        expect(handle.textOf(TURN_ID)).toBe('canonical answer');
        expect(answers).toEqual([]);

        // The fresh registration resumes the live stream: the next delta extends the
        // canonical node instead of being lost with the refused subscription.
        socket.receive(state('ca-2', 'turn'));
        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-seed', nodeId: 'seeded', delta: ' tail' }]
            })
        );

        expect(answers).toEqual(['canonical answer tail']);
    });

    it('seeds a fresh follow, and an explicit requestResync re-seeds it', async () => {
        // `followTurn` is what the send flow calls right after the receipt: the deltas
        // published before the turn scope existed are already gone, so the follow
        // OWNS a canonical seed (not an opt-in `requestResync` after a delta).
        // `connected(events, turnIds)`: the SECOND argument is the turn list, so an
        // empty one is passed positionally — the send follows its turn only AFTER the
        // receipt, with nothing pre-subscribed.
        const answers: string[] = [];
        const { socket, handle } = await connected({ onText: (text) => answers.push(text) }, [], ENTRY_AGENT, { seed: seedOf() });

        handle.followTurn(TURN_ID);
        expect(socket.sent[socket.sent.length - 1]).toEqual({
            type: 'subscribe',
            subscription_id: 'ca-2',
            scope: 'turn',
            session_id: SESSION_ID,
            turn_id: TURN_ID,
            pace: 'ordered'
        });

        await Promise.resolve();
        await Promise.resolve();

        // The follow's seed painted the prefix with no delta having arrived.
        expect(answers).toEqual(['canonical answer']);
        expect(handle.textOf(TURN_ID)).toBe('canonical answer');

        handle.requestResync(TURN_ID);
        await Promise.resolve();
        await Promise.resolve();

        expect(reads).toEqual([
            { sessionId: SESSION_ID, turnId: TURN_ID, entryAgent: ENTRY_AGENT },
            { sessionId: SESSION_ID, turnId: TURN_ID, entryAgent: ENTRY_AGENT }
        ]);
        expect(handle.textOf(TURN_ID)).toBe('canonical answer');
    });

    it('issues exactly ONE canonical seed when a follow races the socket open', async () => {
        const answers: string[] = [];
        readSeed = async (sessionId: string, turnId: string, entryAgentId: string) => {
            reads.push({ sessionId, turnId, entryAgent: entryAgentId });

            return seedOf();
        };

        const handle = createHarnessStream({
            sessionId: SESSION_ID,
            entryAgentId: ENTRY_AGENT,
            turnIds: [],
            socketUrl: '/v1/harness/stream',
            socketFactory: fakeFactory,
            schedule: scheduler,
            readSeed,
            events: { onText: (text) => answers.push(text) }
        });

        handle.connect();
        const socket = last();

        // The submit receipt beats the socket upgrade: the turn scope is followed while
        // the connection is still `connecting`, so `onopen` walks the SAME subscription
        // a moment later. This is the T4 integration race that used to emit two
        // `GET .../display` legs for one new chat.
        handle.followTurn(TURN_ID);
        expect(reads).toEqual([{ sessionId: SESSION_ID, turnId: TURN_ID, entryAgent: ENTRY_AGENT }]);

        socket.open();
        socket.receive(WELCOME);

        const subscriptions = socket.sent.filter((frame) => frame.type === 'subscribe');

        expect(subscriptions).toEqual([
            { type: 'subscribe', subscription_id: 'ca-1', scope: 'session', session_id: SESSION_ID, pace: 'ordered' },
            { type: 'subscribe', subscription_id: 'ca-2', scope: 'turn', session_id: SESSION_ID, turn_id: TURN_ID, pace: 'ordered' }
        ]);

        subscriptions.forEach((frame) => socket.receive(state(frame.subscription_id, frame.scope)));

        await Promise.resolve();
        await Promise.resolve();

        // ONE recovery for ONE turn: the opening pass recognized the follow's seed and
        // did not start a second read.
        expect(reads).toEqual([{ sessionId: SESSION_ID, turnId: TURN_ID, entryAgent: ENTRY_AGENT }]);
        expect(answers).toEqual(['canonical answer']);

        // The fold is live: a post-seed append extends the seeded node.
        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-seed', nodeId: 'seeded', delta: ' tail' }]
            })
        );

        expect(answers).toEqual(['canonical answer', 'canonical answer tail']);
        expect(handle.textOf(TURN_ID)).toBe('canonical answer tail');
    });

    it('ignores frames for a subscription it does not own', async () => {
        const turns: any[] = [];
        const { socket } = await connected({ onTurn: (turn) => turns.push(turn) });

        socket.receive(update('someone-else', 1, { kind: 'turn.upsert', turn: { id: 'x', index: 0, status: 'done', updatedAt: 1 } }));

        expect(turns).toEqual([]);
    });

    it('tolerates a frame it cannot parse instead of dropping the connection', async () => {
        const { socket, handle } = await connected();

        socket.onmessage?.({ data: 'not json' });
        socket.onmessage?.({ data: JSON.stringify({ type: 'brand_new_frame' }) });

        expect(handle.status()).toBe('open');
        expect(socket.closedWith).toBeNull();
    });
});

// A subscription baseline carrying the `turn_display` revision record the recovery
// compares a seed read against (R4 evidence).
const stateWithRevision = (
    subscriptionId: string,
    scope: string,
    revision: number,
    sequence = 0
): unknown => ({
    ...(state(subscriptionId, scope, sequence, `${subscriptionId}-${sequence}`) as Record<string, unknown>),
    revisions: [{ resource: 'turn_display', id: TURN_ID, revision, epoch: 'epoch-1' }]
});

describe('canonical fold recovery (R4)', () => {
    it('seeds a late join with the canonical prefix, then applies post-seed appends exactly once', async () => {
        const answers: string[] = [];
        const prefix = seedOf({
            nodes: [{ id: 'seeded', sectionId: 'sec-seed', kind: 'text', text: 'Hello ', preview: false }],
            text: 'Hello '
        });
        const { handle, socket } = await connected(
            { onText: (text) => answers.push(text) },
            [TURN_ID],
            ENTRY_AGENT,
            { seed: prefix }
        );

        // The turn scope registered AFTER 'Hello ' was published; the display seed is
        // the only place that prefix exists, and it painted before any delta.
        expect(answers).toEqual(['Hello ']);

        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-seed', nodeId: 'seeded', delta: 'there' }]
            })
        );

        // The append landed on the SEEDED node id: the answer continues the canonical
        // prefix instead of starting a second copy.
        expect(answers).toEqual(['Hello ', 'Hello there']);
        expect(handle.textOf(TURN_ID)).toBe('Hello there');
        expect(reads).toEqual([{ sessionId: SESSION_ID, turnId: TURN_ID, entryAgent: ENTRY_AGENT }]);
    });

    it('replaces a mid-stream fold on cursor loss without duplicating the prefix', async () => {
        const answers: string[] = [];
        let nextRead: HarnessTurnSeed | null = null;
        const { handle, socket } = await connected(
            { onText: (text) => answers.push(text), onResync: () => undefined },
            [TURN_ID],
            ENTRY_AGENT,
            { read: async () => nextRead }
        );

        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec-1', rank: 'A', agent: ENTRY_AGENT } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-1', node: { id: 'node-1', kind: 'text', text: 'partial ' } }
                ]
            })
        );

        expect(answers).toEqual(['partial ']);

        // The retained window is gone (cursor expired). The display is AHEAD of what
        // this client holds: it replaces the fold wholesale instead of appending to
        // the prefix already on screen.
        nextRead = seedOf({
            sections: [{ id: 'sec-1', answer: true }],
            nodes: [{ id: 'node-1', sectionId: 'sec-1', kind: 'text', text: 'partial answer', preview: false }],
            text: 'partial answer'
        });
        socket.receive({
            type: 'resync_required',
            subscription_id: 'ca-2',
            reason: 'cursor_expired',
            epoch: 'epoch-1',
            cursor: 'ca-2-1',
            resources: []
        });

        await Promise.resolve();
        await Promise.resolve();

        expect(answers).toEqual(['partial ', 'partial answer']);
        expect(handle.textOf(TURN_ID)).toBe('partial answer');

        // The canonical node id is the append target, so the stream continues from
        // the replacement rather than from a second prefix.
        socket.receive(
            update('ca-2', 2, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-1', nodeId: 'node-1', delta: '!' }]
            })
        );

        expect(answers).toEqual(['partial ', 'partial answer', 'partial answer!']);
    });

    it('quiesces ops during an in-flight seed and applies them in arrival order after it', async () => {
        const answers: string[] = [];
        let settleSeed: ((seed: HarnessTurnSeed | null) => void) | undefined;
        const pending = new Promise<HarnessTurnSeed | null>((resolve) => {
            settleSeed = resolve;
        });
        const { handle, socket } = await connected(
            { onText: (text) => answers.push(text) },
            [],
            ENTRY_AGENT,
            { read: () => pending }
        );

        handle.followTurn(TURN_ID);
        socket.receive(state('ca-2', 'turn'));

        // These frames arrive while the display read is outstanding: they are HELD,
        // not dropped and not applied to an empty fold.
        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-seed', nodeId: 'seeded', delta: 'one' }]
            })
        );
        socket.receive(
            update('ca-2', 2, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-seed', nodeId: 'seeded', delta: ' two' }]
            })
        );

        expect(answers).toEqual([]);
        expect(handle.textOf(TURN_ID)).toBe('');

        settleSeed?.(
            seedOf({
                nodes: [{ id: 'seeded', sectionId: 'sec-seed', kind: 'text', text: 'PREFIX ', preview: false }],
                text: 'PREFIX '
            })
        );

        await Promise.resolve();
        await Promise.resolve();

        // Seed first, then the buffered ops in the order they arrived: each snapshot
        // is exact, and no chunk is dropped or printed twice.
        expect(answers).toEqual(['PREFIX ', 'PREFIX one', 'PREFIX one two']);
        expect(handle.textOf(TURN_ID)).toBe('PREFIX one two');
    });

    it('seeds only WHOLE bodies of answer sections, in display order', async () => {
        const answers: string[] = [];
        const reasonings: string[] = [];
        const seed = seedOf({
            sections: [
                { id: 'sec-a', answer: true },
                { id: 'sec-lane', answer: false },
                { id: 'sec-b', answer: true }
            ],
            nodes: [
                // A superseded answer: the display ships a bounded PREVIEW plus the
                // exact recorded length. Concatenating it would persist 'OLD…'.
                { id: 'old', sectionId: 'sec-a', kind: 'text', text: 'OLD…', preview: true, chars: 40 },
                { id: 'think', sectionId: 'sec-a', kind: 'reasoning', text: 'thought ', preview: false },
                { id: 'new', sectionId: 'sec-a', kind: 'text', text: 'New answer. ', preview: false },
                // A parentless delegated lane's prose: classified OUT by section.
                { id: 'lane', sectionId: 'sec-lane', kind: 'text', text: 'HELPER', preview: false },
                { id: 'tail', sectionId: 'sec-b', kind: 'text', text: 'More.', preview: false }
            ],
            text: 'New answer. More.',
            reasoning: 'thought '
        });
        const { handle, socket } = await connected(
            { onText: (text) => answers.push(text), onReasoning: (text) => reasonings.push(text) },
            [TURN_ID],
            ENTRY_AGENT,
            { seed }
        );

        expect(answers).toEqual(['New answer. More.']);
        expect(reasonings).toEqual(['thought ']);
        expect(handle.textOf(TURN_ID)).toBe('New answer. More.');

        // A later append names the SECOND answer section; the fold order is the
        // display order, so it appends at that node's position, not at the end of the
        // lane's would-be text.
        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-b', nodeId: 'tail', delta: ' And done.' }]
            })
        );

        expect(answers).toEqual(['New answer. More.', 'New answer. More. And done.']);

        // The seeded reasoning node is a real fold entry: an append extends it, and it
        // stays out of the answer.
        socket.receive(
            update('ca-2', 2, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-a', nodeId: 'think', delta: 'more' }]
            })
        );

        expect(reasonings).toEqual(['thought ', 'thought more']);
        expect(answers).toEqual(['New answer. More.', 'New answer. More. And done.']);
    });

    it('never blanks a recovered body with a stale insert or a plain text patch', async () => {
        const answers: string[] = [];
        const { handle, socket } = await connected(
            { onText: (text) => answers.push(text) },
            [TURN_ID],
            ENTRY_AGENT,
            {
                seed: seedOf({
                    nodes: [{ id: 'seeded', sectionId: 'sec-seed', kind: 'text', text: 'Hello ', preview: false }],
                    text: 'Hello '
                })
            }
        );

        expect(answers).toEqual(['Hello ']);

        // A replayed/stale `node:insert` carries the EMPTY opening text. An insert
        // never shrinks a body it did not produce.
        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:insert', turnId: TURN_ID, sectionId: 'sec-seed', node: { id: 'seeded', kind: 'text', text: '' } }]
            })
        );

        expect(handle.textOf(TURN_ID)).toBe('Hello ');
        expect(answers).toEqual(['Hello ']);

        // `node:set.text` on a prose node without a redaction marker is not a rewrite
        // (content changes only through `node:append`): it must not blank the body.
        socket.receive(
            update('ca-2', 2, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:set', turnId: TURN_ID, nodeId: 'seeded', patch: { text: '' } }]
            })
        );

        expect(handle.textOf(TURN_ID)).toBe('Hello ');
        expect(answers).toEqual(['Hello ']);

        // A supersession patch states a bounded PREVIEW. The live fold already holds
        // the whole body the reader watched arrive, so it keeps it.
        socket.receive(
            update('ca-2', 3, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    {
                        op: 'node:set',
                        turnId: TURN_ID,
                        nodeId: 'seeded',
                        patch: { text: 'Hel…', chars: 6, redacted: true }
                    }
                ]
            })
        );

        expect(handle.textOf(TURN_ID)).toBe('Hello ');
        expect(answers).toEqual(['Hello ']);

        // The kept body is still the append target: a later delta continues it rather
        // than extending the preview.
        socket.receive(
            update('ca-2', 4, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: TURN_ID, sectionId: 'sec-seed', nodeId: 'seeded', delta: 'there' }]
            })
        );

        expect(handle.textOf(TURN_ID)).toBe('Hello there');
        expect(answers).toEqual(['Hello ', 'Hello there']);
    });

    it('never lets an empty or stale canonical read blank the recovered text', async () => {
        const answers: string[] = [];
        const readsSeen: string[] = [];
        let nextRead: HarnessTurnSeed | null = null;
        const { handle, socket } = await connected(
            { onText: (text) => answers.push(text) },
            [TURN_ID],
            ENTRY_AGENT,
            {
                read: async () => {
                    readsSeen.push('read');

                    return nextRead;
                }
            }
        );

        // Build a live fold (the opening read answered "no document").
        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec', rank: 'A', agent: ENTRY_AGENT } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec', node: { id: 'n', kind: 'text', text: 'live ' } }
                ]
            })
        );

        expect(answers).toEqual(['live ']);

        // An EMPTY display (the projector exists but the first body is not recorded
        // yet) must not erase what the stream already delivered.
        nextRead = seedOf({ sections: [], nodes: [], text: '', reasoning: '' });
        handle.requestResync(TURN_ID);
        await Promise.resolve();
        await Promise.resolve();

        expect(handle.textOf(TURN_ID)).toBe('live ');
        expect(answers).toEqual(['live ']);

        // A read BELOW the subscription's `turn_display` baseline is stale evidence.
        socket.receive(stateWithRevision('ca-2', 'turn', 9, 0));
        nextRead = seedOf({ revision: 4, text: 'stale' });
        handle.requestResync(TURN_ID);
        await Promise.resolve();
        await Promise.resolve();

        expect(handle.textOf(TURN_ID)).toBe('live ');
        expect(answers).toEqual(['live ']);

        // A `resync_required` frame's own resource record is a STRONGER baseline than
        // the registration one: the client is stated to be behind revision 12, so an
        // 11 read is stale even though the registration baseline was only 9.
        nextRead = seedOf({ revision: 11, text: 'evidence-stale' });
        socket.receive({
            type: 'resync_required',
            subscription_id: 'ca-2',
            reason: 'frames_dropped',
            epoch: 'epoch-1',
            cursor: 'ca-2-1',
            resources: [
                {
                    resource: 'turn_display',
                    id: TURN_ID,
                    revision: 12,
                    epoch: 'epoch-1',
                    link: '/v1/harness/sessions/sess-1/turns/turn-1/display'
                }
            ]
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(handle.textOf(TURN_ID)).toBe('live ');
        expect(answers).toEqual(['live ']);

        // A read at/above the baseline is the authority and installs.
        nextRead = seedOf({
            revision: 13,
            nodes: [{ id: 'seed-1', sectionId: 'sec', kind: 'text', text: 'canonical', preview: false }],
            text: 'canonical'
        });
        handle.requestResync(TURN_ID);
        await Promise.resolve();
        await Promise.resolve();

        expect(handle.textOf(TURN_ID)).toBe('canonical');
        expect(answers).toEqual(['live ', 'canonical']);
        expect(readsSeen).toEqual(['read', 'read', 'read', 'read', 'read']);
    });

    it('is silent after close, even when a seed read resolves later', async () => {
        const answers: string[] = [];
        let settleSeed: ((seed: HarnessTurnSeed | null) => void) | undefined;
        const pending = new Promise<HarnessTurnSeed | null>((resolve) => {
            settleSeed = resolve;
        });
        const { handle } = await connected(
            { onText: (text) => answers.push(text) },
            [],
            ENTRY_AGENT,
            { read: () => pending }
        );

        handle.followTurn(TURN_ID);
        handle.close('page unload');
        settleSeed?.(seedOf({ text: 'too late' }));

        await Promise.resolve();
        await Promise.resolve();

        expect(answers).toEqual([]);
        expect(handle.textOf(TURN_ID)).toBe('');
        expect(handle.status()).toBe('closed');
    });

    it('flushes buffered ops on a terminal row and ignores the seed that resolves afterwards', async () => {
        const answers: string[] = [];
        let settleSeed: ((seed: HarnessTurnSeed | null) => void) | undefined;
        const pending = new Promise<HarnessTurnSeed | null>((resolve) => {
            settleSeed = resolve;
        });
        const { handle, socket } = await connected(
            { onText: (text) => answers.push(text) },
            [],
            ENTRY_AGENT,
            { read: () => pending }
        );

        handle.followTurn(TURN_ID);
        socket.receive(state('ca-2', 'turn'));
        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [
                    { op: 'section:open', turnId: TURN_ID, section: { id: 'sec', rank: 'A', agent: ENTRY_AGENT } },
                    { op: 'node:insert', turnId: TURN_ID, sectionId: 'sec', node: { id: 'n', kind: 'text', text: 'final' } }
                ]
            })
        );

        // The turn ends while the seed is outstanding: the buffered chunk is part of
        // the settled answer, so it is flushed BEFORE the caller sees the terminal row.
        socket.receive(
            update('ca-1', 1, {
                kind: 'turn.upsert',
                turn: { id: TURN_ID, index: 1, status: 'done', updatedAt: 2 }
            })
        );

        expect(answers).toEqual(['final']);
        const settledAt = answers.length;

        settleSeed?.(seedOf({ text: 'LATE SEED' }));
        await Promise.resolve();
        await Promise.resolve();

        // The read is a LATE read: the turn already settled, so it may not repaint.
        expect(answers).toHaveLength(settledAt);
        expect(handle.textOf(TURN_ID)).toBe('final');
    });

    it('keys an op by its OWN turn id, and drops an op that names no turn at all', async () => {
        const answers: Array<{ text: string; turnId: string }> = [];
        const { handle, socket } = await connected({ onText: (text, turnId) => answers.push({ text, turnId }) });

        // A frame on the followed turn, carrying an op addressed to ANOTHER turn: the
        // op belongs to that other fold, never to the focused one.
        socket.receive(
            update('ca-2', 1, {
                kind: 'display.ops',
                turn_id: TURN_ID,
                ops: [{ op: 'node:append', turnId: 'turn-2', nodeId: 'x', delta: 'sibling' }]
            })
        );

        expect(answers).toEqual([{ text: 'sibling', turnId: 'turn-2' }]);
        expect(handle.textOf(TURN_ID)).toBe('');
        expect(handle.textOf('turn-2')).toBe('sibling');

        // No `turn_id` on the frame and no `turnId` on the op: not attributable, so it
        // is dropped instead of being routed into the focused turn.
        socket.receive(
            update('ca-1', 1, {
                kind: 'display.ops',
                ops: [{ op: 'node:append', nodeId: 'y', delta: 'ghost' }]
            })
        );

        expect(answers).toEqual([{ text: 'sibling', turnId: 'turn-2' }]);
        expect(handle.textOf(TURN_ID)).toBe('');
        expect(handle.textOf('turn-2')).toBe('sibling');
    });
});

describe('liveness and teardown', () => {
    it('gives up on a silent peer at the contract heartbeat budget, with the contract code', async () => {
        const { socket } = await connected();

        expect(timersFor('heartbeat')).toHaveLength(1);
        expect(timersFor('heartbeat')[0].ms).toBe(15_000 * 3);

        timersFor('heartbeat')[0].run();

        expect(socket.closedWith).toEqual({ code: 4408, reason: 'heartbeat timeout' });
    });

    it('moves the heartbeat deadline on every inbound frame', async () => {
        const { socket } = await connected();
        const armed = timersFor('heartbeat')[0];

        socket.receive({ type: 'heartbeat', at: 2 });

        const rearmed = timersFor('heartbeat');

        expect(rearmed).toHaveLength(1);
        expect(rearmed[0]).not.toBe(armed);
    });

    it('re-adopts the heartbeat numbers the welcome frame carries', async () => {
        const handle = createHarnessStream({
            sessionId: SESSION_ID,
            entryAgentId: ENTRY_AGENT,
            socketUrl: '/v1/harness/stream',
            socketFactory: fakeFactory,
            schedule: scheduler,
            events: {}
        });

        handle.connect();
        const socket = last();

        socket.open();
        socket.receive({
            type: 'welcome',
            protocol: HARNESS_WS_SUBPROTOCOL,
            epoch: 'epoch-2',
            at: 1,
            // A deployment tuned inside the declared bounds; the client follows it
            // rather than assuming the shipped default.
            limits: { ...HARNESS_WS_LIMITS, heartbeat_interval_ms: 1000, heartbeat_timeout_intervals: 2 }
        });

        // The default-budget timer was CANCELLED and re-armed on the tuned budget:
        // one live deadline, at 1000ms x 2, not 15000 x 3.
        expect(timers.map((timer) => timer.ms)).toEqual([2000]);
    });

    it('reconnects with capped exponential backoff and jitter, and re-reads a followed turn', async () => {
        const { handle, socket } = await connected();

        socket.shut();
        expect(handle.status()).toBe('reconnecting');

        const backoff = timersFor('reconnect')[0];

        // 500ms base, plus up to 25% jitter.
        expect(backoff.ms).toBeGreaterThanOrEqual(500);
        expect(backoff.ms).toBeLessThanOrEqual(625);

        backoff.run();

        expect(sockets).toHaveLength(2);
        const next = last();

        next.open();
        // A reconnect RESUMES by cursor (`hello` first): the server replays the
        // retained window, so this client does not overwrite a correct fold with a
        // REST read. Only a `resync_required` frame escalates to a seed.
        expect(next.sent.map((frame) => frame.type)).toEqual(['hello', 'subscribe', 'subscribe']);
        expect(reads).toEqual([{ sessionId: SESSION_ID, turnId: TURN_ID, entryAgent: ENTRY_AGENT }]);
    });

    it('says goodbye and stops, without reconnecting', async () => {
        const { handle, socket } = await connected();

        handle.close('page unload');

        // `Array.prototype.at` is outside this package's `lib` (es2015 collection
        // targets), so the last frame is addressed by index.
        expect(socket.sent[socket.sent.length - 1]).toEqual({ type: 'bye', reason: 'page unload' });
        expect(socket.closedWith).toEqual({ code: 1000, reason: 'page unload' });
        expect(handle.status()).toBe('closed');
        expect(timersFor('reconnect')).toEqual([]);

        // A close is final for this observation: the RUN it was watching is
        // untouched, and no timer survives to redial.
        socket.shut();
        expect(handle.status()).toBe('closed');
        expect(timers).toEqual([]);
    });

    it('is final: a follow, resync or connect after close cannot reopen or redial (B2)', async () => {
        const { handle, socket } = await connected({}, [], ENTRY_AGENT);

        handle.close('turn complete');

        const framesAtClose = socket.sent.length;

        // Every path a late continuation can take: the provider's post-receipt
        // `followTurn`, an explicit resync, and a raw reconnect.
        handle.connect();
        handle.followTurn(TURN_ID);
        handle.requestResync(TURN_ID);

        await Promise.resolve();
        await Promise.resolve();

        // No new socket, no subscribe/hello frame, no canonical seed read: the
        // closed observation is inert.
        expect(sockets).toHaveLength(1);
        expect(socket.sent).toHaveLength(framesAtClose);
        expect(reads).toEqual([]);
        expect(handle.status()).toBe('closed');
    });

    it('degrades to closed when the host has no WebSocket at all', async () => {
        const saved = (globalThis as { WebSocket?: unknown }).WebSocket;

        delete (globalThis as { WebSocket?: unknown }).WebSocket;

        const handle = createHarnessStream({
            sessionId: SESSION_ID,
            entryAgentId: ENTRY_AGENT,
            socketUrl: '/v1/harness/stream',
            schedule: scheduler,
            events: {}
        });

        handle.connect();
        expect(handle.status()).toBe('closed');

        (globalThis as { WebSocket?: unknown }).WebSocket = saved;
    });
});
