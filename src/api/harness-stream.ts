// The live update stream: THIS package's WebSocket client for the harness
// realtime plane (R2 — send -> streamed reply -> stop).
//
// WHY THIS FILE EXISTS: the harness package ships a browser stream client
// (`src/frontend/stream.ts`) but does NOT publish it — the `@underload/harness/
// frontend` barrel exports the REST surface only, and `createHarnessStream` is
// shell-private. So the client is re-implemented here, against the PUBLISHED
// contract: the frame vocabulary lives in `src/shared/harness-stream.ts` in the
// harness package and has no exports subpath of its own (`@underload/harness/
// shared` re-exports origin/attachments/agent-results only), so the frames this
// client consumes are re-declared below, each with a source-path comment.
//
// WHAT THIS CLIENT IS, precisely: ONE socket per observation, opened with the
// `harness.v1` subprotocol against `streamSocketUrl()` (the same origin, the same
// `/v1/harness` root, and `/stream` on the end — no second port, no SSE). It
// subscribes to the SCOPES a caller cares about:
//
//   session scope  -> `turn.upsert` (one whole TurnSummary row, sent when the
//                     turn starts and at EVERY terminal transition),
//                     `session.updated`, `usage.updated`, `transcript.updated`
//   turn scope     -> `display.ops` — the token-level deltas. They ride ONLY the
//                     turn scope (spec: <=32 ops per frame, `node:append` capped
//                     at 2000 chars), which is why a streaming answer needs a
//                     turn subscription and not just the session one.
//
// THE FOUR RULES THAT MAKE IT CORRECT (each one is a bug the naive version has):
//   1. `sequence` is monotonic per subscription. A frame with `sequence > want`
//      is a GAP: this client re-subscribes that subscription from its last
//      cursor, because the server replays the retained window from there. A gap
//      is a REPLAY recovery, never a REST wipe — replacing the fold would throw
//      away every delta that preceded the gap and re-read a display that is
//      allowed to be bounded (see rule 2).
//   2. `resync_required` (reason cursor_expired | epoch_mismatch |
//      frames_dropped) — and an explicit `requestResync` for a fresh/late turn —
//      converges through ONE bounded REST read of exactly the resource named:
//      `readHarnessTurnSeed`, i.e. `GET .../turns/{id}/display`. The read
//      REPLACES the complete fold (section ownership, ordered nodes, answer and
//      reasoning accumulators), never just the text: a text-only replacement
//      would make the next `node:append` land on an unknown node id.
//      `subscription_state.revisions` supplies the `turn_display` baseline and
//      the display document supplies its revision; a read that is BEHIND that
//      baseline is stale evidence and never installs.
//   3. A dropped socket NEVER cancels the server-side run. Execution is
//      server-owned; this closes and re-opens an OBSERVATION, and reconnects
//      with capped exponential backoff plus jitter, resuming with a `hello`
//      {epoch, cursor} sent as the FIRST frame (a late `hello` is refused). The
//      resume cursor is the replay: only a `resync_required` frame escalates to
//      a seed (rule 2), so a reconnect does not overwrite a correct fold.
//   4. Liveness is the contract's own heartbeat budget: three intervals of
//      silence closes this side with 4408 and dials again. A browser gives no
//      timeout for a half-open socket, so without this a stalled stream would
//      hang the composer's Stop button forever.
//
// EVERY ASYNC RECOVERY CARRIES A LIFECYCLE TOKEN: a read that resolves after
// `close()`, after a newer seed superseded it, or after the turn reached a
// terminal status is discarded, so a late canonical answer can never repaint a
// surface the caller already settled. While a seed is in flight the turn's ops
// are BUFFERED and applied in arrival order after the fold is installed — never
// dropped, never applied onto the stale fold. A turn that settles while its seed
// is in flight flushes that buffer immediately and cancels the late read.
//
// The accumulated answer is rebuilt from the ops (not from a per-frame string):
// `node:insert` records each node's KIND and initial text, `node:append` adds a
// delta to one node, `node:set` applies a redaction/unredaction marker,
// `node:remove`/`attempt:discard` drop exactly the nodes they name (and repaint),
// and only TEXT nodes of the ENTRY agent's ROOT-SHAPED flows (a section with NO
// `parentSectionId` whose `agent` is the entry — the same rule `isAnswerSection`
// applies to the REST read) reach `onText`. Reasoning deltas go to a separate
// accumulator so a future surface can show them without the answer mixing them
// in.
//
// WHAT THE PROTOCOL CANNOT PROVE (stated, not papered over): an `update` frame
// carries no revision, so when a seed read advances past the subscription's
// `turn_display` baseline this client cannot classify which already-buffered
// frames the snapshot also contains. The contract's own reconciliation sentence
// (engine/shared/harness-stream.ts:607-639) only promises coverage of frames at
// or below the registration `sequence`; every buffered frame here is ABOVE it, so
// it is applied as new information. Per-frame revisions would be required for
// anything stronger.
import { isAnswerSection, readHarnessTurnSeed, type HarnessTurnSeed } from './harness';

export type { HarnessTurnSeed, HarnessTurnSeedNode } from './harness';

// ---------------------------------------------------------------------------
// Re-declared frame vocabulary (source: packages/underload/harness/src/shared/
// harness-stream.ts — GENERATED from src/server/harness.swagger.yaml)
// ---------------------------------------------------------------------------

/** The negotiated subprotocol. Source: src/shared/harness-api.ts:42. */
export const HARNESS_WS_SUBPROTOCOL = 'harness.v1';

/** `WsSubscriptionScope` — the four addressable scopes. Source: harness-stream.ts:201. */
export type WsScope = 'global' | 'session' | 'thread' | 'turn';

/**
 * `WsStreamLimits` (the subset this client ACTS on), re-stated at the contract's
 * defaults so a `welcome` frame only has to OVERRIDE them. A deployment that
 * tunes a value inside its declared bounds is therefore followed without a
 * rebuild. Source: harness-stream.ts:28-49.
 */
export const HARNESS_WS_LIMITS = {
    heartbeat_interval_ms: 15000,
    heartbeat_timeout_intervals: 3,
    heartbeat_timeout_close_code: 4408,
    ops_per_update_frame: 32,
    delta_chars_per_append_op: 2000
} as const;

/** `WsWelcome` (harness-stream.ts:470) — the first server frame. */
type WsWelcome = {
    type: 'welcome';
    protocol: string;
    epoch: string;
    at: number;
    // `WsStreamLimits` in full; only the heartbeat triple is read here, and the
    // index signature is what lets a future bound arrive without a type break.
    limits?: Record<string, number>;
};

/** `WsSubscriptionState` (harness-stream.ts:502) — one subscription's baseline. */
type WsSubscriptionState = {
    type: 'subscription_state';
    subscription_id: string;
    scope: WsScope;
    epoch: string;
    sequence: number;
    cursor: string;
    revisions?: unknown[];
    publishes?: string[];
    replayed_frames?: number;
};

/**
 * `AgentRank` (`'A'`–`'Z'`, A highest; packages/underload/harness/src/engine/
 * types/index.ts:1666) — re-declared here because this UI package must not
 * import the unpublished `@underload/harness`. `TurnSection.rank` carries it as
 * display data; this client never groups by it (see `WsDisplayOp`).
 */
type AgentRank =
    | 'A'
    | 'B'
    | 'C'
    | 'D'
    | 'E'
    | 'F'
    | 'G'
    | 'H'
    | 'I'
    | 'J'
    | 'K'
    | 'L'
    | 'M'
    | 'N'
    | 'O'
    | 'P'
    | 'Q'
    | 'R'
    | 'S'
    | 'T'
    | 'U'
    | 'V'
    | 'W'
    | 'X'
    | 'Y'
    | 'Z';

/**
 * `TurnDisplayOp` (harness-stream.ts:141) — one addressed display mutation.
 * Only the fields this client reads are declared; an unknown `op` is data to
 * tolerate, never a failure.
 */
type WsDisplayOp = {
    op: string;
    turnId?: string;
    sectionId?: string;
    nodeId?: string;
    nodeIds?: string[];
    delta?: string;
    index?: number;
    /** `node:set`'s field patch (T9/T23): `text` may be a PREVIEW, and `redacted`/`unredacted` state it. */
    patch?: {
        text?: string;
        chars?: number;
        redacted?: true;
        unredacted?: true;
        committed?: boolean;
        share?: number;
    };
    section?: {
        id?: string;
        /**
         * The RANK of this section's agent ('A'–'Z', A highest; `TurnSection.rank`,
         * harness turn-display.ts:1050). It REPLACED the old `role: 'primary' |
         * 'subagent'`, and this client reads it WITHOUT grouping by it: rank is the
         * authority an agent holds, several sections may carry the same letter, and
         * the entry agent may hold any letter — a rank filter would fold the wrong
         * flows in BOTH directions. Display data only; the answer predicate is
         * `agent` + nesting (see `isAnswerSection` in ./harness.ts).
         */
        rank?: AgentRank;
        /** Server-resolved nesting (`TurnSection.parentSectionId`, turn-display.ts:1046): absent = root-shaped. */
        parentSectionId?: string;
        /** The agent this flow belongs to (`TurnSection.agent`) — the field the answer
         *  predicate tests against the conversation's ENTRY agent, because a DELEGATED
         *  lane can be root-shaped: the runtime records some of them with no lineage
         *  (turn-projector.ts:1395-1407, :1595-1610) and a threadless stream mints an
         *  `inline:<agent>` row. Optional here only because this module re-declares the
         *  frame; a section that names no agent is the CHILD side. */
        agent?: string;
    };
    node?: { id?: string; kind?: string; text?: string };
};

/** The subset of `TurnSummary` (harness-api.ts:1872) a consumer reads. camelCase by contract. */
export type HarnessTurnFrame = {
    id: string;
    index: number;
    status: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
    state?: string;
    threadId?: string;
    updatedAt: number;
    usage?: { input: number; output: number; total: number; cached?: number };
    detail?: string;
};

/** `WsUpdate` variants this client routes (harness-stream.ts:530/561/577/590). */
type WsUpdate = {
    type: 'update';
    subscription_id: string;
    sequence: number;
    cursor: string;
    kind: string;
    at: number;
    turn?: HarnessTurnFrame;
    turn_id?: string;
    ops?: WsDisplayOp[];
    usage_patch?: { input?: number; output?: number; total?: number; cached?: number };
    session?: Record<string, unknown>;
};

/** `WsResyncRequired` (harness-stream.ts:778). */
type WsResyncRequired = {
    type: 'resync_required';
    subscription_id: string;
    reason: 'cursor_expired' | 'epoch_mismatch' | 'frames_dropped';
    epoch: string;
    cursor: string;
    lost_frames?: number;
    resources?: Array<{ resource: string; id: string | null; revision: number; epoch: string; link: string }>;
};

/** `WsProtocolError` (harness-stream.ts:796). */
type WsProtocolError = {
    type: 'error';
    code: string;
    message: string;
    subscription_id?: string;
    retryable: boolean;
    close_code?: number;
};

type WsServerFrame = WsWelcome | WsSubscriptionState | WsUpdate | WsResyncRequired | WsProtocolError | { type: string; at?: number };

/** The client frames this module ever sends (harness-stream.ts:310/457/479/541). */
type WsClientFrame =
    | { type: 'hello'; protocol: string; epoch: string; cursor: string }
    | {
          type: 'subscribe';
          subscription_id: string;
          scope: WsScope;
          session_id?: string;
          turn_id?: string;
          pace?: 'ordered' | 'ack';
          cursor?: string;
      }
    | { type: 'unsubscribe'; subscription_id: string }
    | { type: 'bye'; reason?: string };

// ---------------------------------------------------------------------------
// The socket seam (structural, so a test double satisfies it without pretending
// to be a browser — the same discipline the harness client documents)
// ---------------------------------------------------------------------------

export type StreamSocket = {
    send(data: string): void;
    close(code?: number, reason?: string): void;
    onopen: (() => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((event: { code?: number; reason?: string }) => void) | null;
};

export type StreamSocketFactory = (url: string, protocol: string) => StreamSocket;

/** `(fn, ms) => cancel` — injectable clock, so a test fires a deadline on demand. */
export type StreamScheduler = (fn: () => void, ms: number) => () => void;

export type StreamStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

/**
 * The reason a recovery was announced.
 *
 * `cursor_expired` / `epoch_mismatch` / `frames_dropped` (from the SERVER) and an
 * explicit `requestResync` all converge on the canonical fold seed (a bounded
 * `GET .../display`). A client-side SEQUENCE GAP also reports `frames_dropped`
 * for observability, but its recovery is a cursor REPLAY, not a read — the fold
 * is never wiped there. `reconnected` is retained for callers that compare
 * reasons, but this client no longer emits it: a reconnect resumes by cursor, and
 * only a server `resync_required` escalates to a seed.
 */
export type StreamResyncReason = 'cursor_expired' | 'epoch_mismatch' | 'frames_dropped' | 'reconnected';

export type HarnessStreamEvents = {
    /** The ACCUMULATED answer after every delta — the TEXT of the ENTRY agent's root-shaped flows only (the same snapshot contract the old SSE client gave the UI). */
    onText?: (text: string, turnId: string) => void;
    /** The accumulated reasoning text, kept apart from the answer. */
    onReasoning?: (text: string, turnId: string) => void;
    /** One whole turn row (start + every terminal transition). */
    onTurn?: (turn: HarnessTurnFrame) => void;
    /** A usage patch (per-turn or per-session figure). */
    onUsage?: (usage: { input?: number; output?: number; total?: number; cached?: number }, turnId?: string) => void;
    /** A session metadata patch (`session.updated`) — the sidebar follows the status here. */
    onSession?: (patch: Record<string, unknown>) => void;
    /** The transcript of a thread changed (counts only) — a reader re-reads the record. */
    onTranscript?: (payload: unknown) => void;
    /** Connection lifecycle, for the composer's "reconnecting" affordance and for tests. */
    onStatus?: (status: StreamStatus) => void;
    /** This client asked for (or the server demanded) a recovery. `frames_dropped` on a client-side gap means a replay re-subscription; the other reasons hand the turn to the canonical seed. */
    onResync?: (reason: StreamResyncReason, turnId: string | undefined) => void;
    /** A protocol error naming one of this client's subscriptions. */
    onError?: (error: WsProtocolError) => void;
};

export type HarnessStreamOptions = {
    /** The conversation whose scopes this observation follows. */
    sessionId: string;
    /**
     * The id of this conversation's ENTRY agent (api/harness.ts `entryAgentId`,
     * resolved from the frozen definition BEFORE the socket opens and cached per
     * session). REQUIRED because the answer fold is keyed on ENTRY IDENTITY: only
     * the entry agent's root-shaped flows are the answer the chat pane prints
     * (`isAnswerSection` in ./harness.ts), and the fold must know that before the
     * FIRST delta, not after a REST round trip — the tolerant alternatives (fold
     * whatever is parentless, or fold whatever it cannot classify) are exactly how
     * another agent's prose gets in.
     */
    entryAgentId: string;
    /** Turn scopes to open immediately (a token delta needs one; the session scope alone never carries text). */
    turnIds?: readonly string[];
    events?: HarnessStreamEvents;
    /** Defaults to `new globalThis.WebSocket(url, [subprotocol])`. */
    socketFactory?: StreamSocketFactory;
    /** Defaults to setTimeout/clearTimeout. */
    schedule?: StreamScheduler;
    /** Override the resume state (a host that persisted {epoch, cursor} across reloads). */
    resume?: { epoch: string; cursor: string };
    /**
     * Re-read the COMPLETE canonical fold of one turn (the seed the transport
     * installs before the next delta). Defaults to the harness display read
     * (api/harness.ts `readHarnessTurnSeed`); injectable so a test drives recovery
     * without a server. A `null` result means "no canonical state available" and
     * leaves the live fold untouched.
     */
    readSeed?: (
        sessionId: string,
        turnId: string,
        entryAgentId: string
    ) => Promise<HarnessTurnSeed | null>;
    /**
     * LEGACY text-only re-read. Used only when `readSeed` is absent: the returned
     * text becomes a text-only seed (no node ids), so a later `node:append` grows
     * a continuation node after it. The real transport reads the full display.
     */
    readText?: (sessionId: string, turnId: string) => Promise<string>;
    /** Closes the reconnect loop after this many attempts (0 = forever, the default). */
    maxReconnectAttempts?: number;
};

export type HarnessStreamHandle = {
    /** Open the connection (idempotent while connecting/open). */
    connect(): void;
    /**
     * Add one turn scope (a submit learns its turn id after the socket is up) and
     * seed its fold from canonical display. The seed is what closes the window
     * between the submit and the subscription: the turn scope starts at the
     * server's CURRENT position, so every delta published before it registered
     * exists only in the display document.
     */
    followTurn(turnId: string): void;
    /**
     * Ask for the canonical fold seed of one turn NOW: the same path a server
     * `resync_required` takes (a bounded `GET .../display`, NOT a cursor replay).
     * A caller uses it when it wants certainty about the prefix (an explicit late
     * join); a plain reconnect resumes by cursor and seeds only if the server says
     * the window is gone.
     */
    requestResync(turnId?: string): void;
    /** The epoch/cursor this client last APPLIED — the resume token, and the figure a caller compares against. */
    resumeState(): { epoch: string | null; cursor: string | null };
    status(): StreamStatus;
    /** The accumulated answer of one turn — the entry agent's root-shaped flows only (what the caller renders on a late mount). */
    textOf(turnId?: string): string;
    /** Clean goodbye: `bye` then close 1000. Subscriptions are released; the RUN is not touched. */
    close(reason?: string): void;
};

// Reconnect backoff: capped exponential with jitter (500ms base, 10s cap) so a
// server restart does not turn every open tab into a thundering redial.
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 10_000;

/** True for the turn states that end a streamed answer. */
export const isTerminalTurnStatus = (status: HarnessTurnFrame['status'] | string): boolean =>
    status === 'done' || status === 'error' || status === 'cancelled';

const defaultSchedule: StreamScheduler = (fn, ms) => {
    const timer = globalThis.setTimeout(fn, ms);

    return () => globalThis.clearTimeout(timer);
};

/** The default factory: the platform WebSocket, or nothing when the host has none. */
const defaultFactory = (): StreamSocketFactory | undefined => {
    const ctor = (globalThis as unknown as {
        WebSocket?: new (url: string, protocols: readonly string[]) => StreamSocket;
    }).WebSocket;

    return typeof ctor === 'function' ? (url, protocol) => new ctor(url, [protocol]) : undefined;
};

// A root-relative socket URL (`/v1/harness/stream`) must be upgraded against
// THIS page's origin; an absolute one already names its host. `streamSocketUrl`
// from the harness client does the same join for the REST root, so the two can
// never disagree — but it needs `location`, which a bare-Node host lacks, hence
// the defensive origin below.
const socketUrlOf = (root: string): string => {
    if (/^wss?:\/\//i.test(root)) return root;
    if (/^https:\/\//i.test(root)) return `wss://${root.slice('https://'.length)}`;
    if (/^http:\/\//i.test(root)) return `ws://${root.slice('http://'.length)}`;

    const origin = globalThis.location?.origin ?? 'http://localhost';

    return `${origin.startsWith('https:') ? 'wss' : 'ws'}://${origin.slice(origin.indexOf('//') + 2)}${root}`;
};

/**
 * Open one stream observation.
 *
 * `socketUrl` is passed in (not read from the module) so the caller owns the
 * root resolution: services/provider.ts hands it `streamSocketUrl()`, and a test
 * hands it anything.
 */
export const createHarnessStream = (
    options: HarnessStreamOptions & { socketUrl: string }
): HarnessStreamHandle => {
    const events = options.events ?? {};
    const schedule = options.schedule ?? defaultSchedule;
    const factory = options.socketFactory ?? defaultFactory();
    const maxAttempts = options.maxReconnectAttempts ?? 0;
    // The identity the answer fold keys on (see `HarnessStreamOptions.entryAgentId`):
    // the entry agent's OWN root-shaped flows are the answer, every other agent's
    // prose belongs to its own section. Captured once, because the definition is
    // frozen and this value must be stable for the whole observation.
    const entryAgent = options.entryAgentId;

    // The contract's tunables, re-adopted from the `welcome` frame when it
    // carries them (a deployment may tune inside the declared bounds). The
    // `number` annotations matter: the defaults come from an `as const` object,
    // whose literal types would otherwise refuse the re-adopted value.
    let heartbeatIntervalMs: number = HARNESS_WS_LIMITS.heartbeat_interval_ms;
    let heartbeatTimeoutIntervals: number = HARNESS_WS_LIMITS.heartbeat_timeout_intervals;
    let heartbeatCloseCode: number = HARNESS_WS_LIMITS.heartbeat_timeout_close_code;

    let socket: StreamSocket | undefined;
    let status: StreamStatus = 'idle';
    let attempts = 0;
    let manualClose = false;
    // FINAL close (B3/B2): `manualClose` alone is not enough because `connect()`
    // used to reset it, so a `followTurn` issued after the caller closed the
    // observation could redial the socket and repopulate a settled surface. Once
    // `closed` is true this observation is inert: no connect, no follow, no
    // resync, no seed install, no frame handling.
    let closed = false;
    let reconnectCancel: (() => void) | undefined;
    let heartbeatCancel: (() => void) | undefined;

    // Resume state: the epoch of the server this client last spoke to, and the
    // highest cursor it APPLIED. A cursor from an OLD epoch is refused with
    // `epoch_mismatch`, which is the honest answer — and the reason this client
    // then re-reads rather than replays.
    let epoch: string | null = options.resume?.epoch ?? null;
    let cursor: string | null = options.resume?.cursor ?? null;

    // One entry per subscription, keyed by the id THIS client chose.
    type Subscription = {
        id: string;
        scope: WsScope;
        turnId?: string;
        cursor: string | null;
        /** The sequence the NEXT frame must carry, or null when nothing has been seen yet (a fresh baseline cannot "gap"). */
        want: number | null;
        /**
         * The `turn_display` counter this subscription was registered against
         * (`subscription_state.revisions`, engine/shared/harness-stream.ts:607-639).
         * A canonical seed read whose revision is BELOW it is stale evidence: the
         * stream has already advanced past what that read could know. Absent when
         * the deployment carried no record (then no comparison is possible).
         */
        baselineRevision?: number;
        /** The epoch of `baselineRevision`; revisions are comparable only within one epoch. */
        baselineEpoch?: string;
    };

    const subscriptions = new Map<string, Subscription>();
    let nextSubscriptionId = 0;

    // The display fold. Everything is keyed by TURN, because one connection can
    // follow several turns (a steer, or a reconnect that re-opens an older one)
    // and a shared fold would interleave two answers.
    //   sectionOwns  — `turn::section` -> does this section's text belong to THE
    //                  ANSWER the chat pane prints? ONE rule, shared with the REST
    //                  read: `isAnswerSection(section, entryAgent)` — the section is
    //                  ROOT-SHAPED (`parentSectionId` absent) AND its `agent` IS the
    //                  conversation's entry agent. Written from `section:open`, whose
    //                  ordering contract guarantees it precedes every op naming that
    //                  section, so a node always knows its section before its first
    //                  delta.
    //                  WHY IDENTITY IS BACK (2026-11-18 repair): the first rank-model
    //                  port folded on NESTING ALONE, and that is strictly more
    //                  inclusive than the retired `role === 'primary'` stamp, which
    //                  also tested `agent === primary` on every non-root row
    //                  (turn-projector.ts inline/child paths). A delegated lane can
    //                  legitimately be parentless — the projector documents lanes
    //                  recorded with no parent/call/kind/branch (:1395-1407), a
    //                  post-restart journal carries only `thread.id` (:1595-1610), and
    //                  a threadless stream from a non-entry agent mints
    //                  `inline:<agent>` — so nesting alone folded that prose into the
    //                  answer. Nesting is still half the rule (a nested flow's text
    //                  belongs to its own pane whatever its agent); identity is the
    //                  other half, and it is the ENTRY agent, never a rank letter: any
    //                  number of members share Rank A, a branch/fork PROPAGATES its
    //                  source agent's rank, and the entry may hold any letter. The
    //                  rank still rides the frame (see `WsDisplayOp`) for display; it
    //                  decides nothing here.
    //   nodes        — `turn::node` -> {kind, text, answer, order, preview}; the
    //                  answer is the sum of the ANSWER-SIDE `text` nodes in
    //                  insertion/display order, which is why a `node:remove` or an
    //                  `attempt:discard` between appends can never leave a stale
    //                  fragment in the text. `preview` marks a body this client does
    //                  NOT hold whole (a seeded `redacted` node): it is excluded from
    //                  the accumulators instead of contributing a bounded fragment.
    //   orderByTurn  — the next insertion order of one turn. Per TURN (never one
    //                  counter across turns) so two concurrent folds cannot skew
    //                  each other's ordering; a seed sets it past its last node.
    type NodeFold = {
        kind: string;
        text: string;
        answer: boolean;
        order: number;
        preview: boolean;
        /** Exact recorded length when a frame/seed states it (invariant 5). */
        chars?: number;
    };
    // One in-flight canonical seed. `ops` buffers every turn-scope op that arrives
    // while the read is outstanding; it is applied in arrival order right after the
    // fold is installed (or flushed immediately if the turn settles first).
    type SeedBuffer = {
        /** Identity of THIS seed, so a superseded/late read cannot install. */
        token: number;
        ops: Array<{ op: WsDisplayOp; turnId: string }>;
        /** The subscription's `turn_display` baseline captured when the seed STARTED. */
        baselineRevision?: number;
        baselineEpoch?: string;
    };
    const foldKey = (turnId: string, id: string): string => `${turnId}::${id}`;
    const sectionOwns = new Map<string, boolean>();
    const nodes = new Map<string, NodeFold>();
    const textByTurn = new Map<string, string>();
    const reasoningByTurn = new Map<string, string>();
    const orderByTurn = new Map<string, number>();
    // Turns whose terminal row already arrived. A canonical read that resolves
    // after that point is a LATE read: the caller has already been handed its
    // terminal outcome, so it must not repaint. Steady-state ops still apply —
    // the terminal row rides the SESSION scope, and the last turn-scope delta is
    // allowed to arrive after it.
    const terminalTurns = new Set<string>();
    const seeding = new Map<string, SeedBuffer>();
    // Turns whose canonical seed has ALREADY been requested during this observation.
    // A follow can be issued BEFORE the socket opens, and `onopen` then walks the same
    // turn subscription — without this set the two paths would each issue a display read
    // for one turn (the T2/T4 integration regression: two `GET .../display` legs for a
    // new chat). Recovery re-seeds (explicit requestResync, server resync_required, a
    // reconnect with no cursor to replay) opt out with `force`.
    const seededTurns = new Set<string>();
    let seedCounter = 0;
    // The turn this observation treats as "the answer being streamed" when the
    // caller follows exactly one turn — the fallback key for `textOf` /
    // `requestResync`, and NEVER a routing decision for an op (an op that names no
    // turn cannot be attributed to a different one).
    let focusTurnId: string | undefined = options.turnIds?.[0];

    const setStatus = (next: StreamStatus): void => {
        if (status === next) return;
        status = next;
        events.onStatus?.(next);
    };

    const send = (frame: WsClientFrame): boolean => {
        if (socket === undefined || status !== 'open') return false;

        try {
            socket.send(JSON.stringify(frame));

            return true;
        } catch {
            // A socket that throws on send is a dead one; the close handler and
            // the reconnect path own the recovery.
            return false;
        }
    };

    const sendSubscribe = (sub: Subscription): void => {
        send({
            type: 'subscribe',
            subscription_id: sub.id,
            scope: sub.scope,
            session_id: options.sessionId,
            ...(sub.scope === 'turn' && sub.turnId !== undefined ? { turn_id: sub.turnId } : {}),
            pace: 'ordered',
            ...(sub.cursor === null || sub.cursor === '' ? {} : { cursor: sub.cursor })
        });
    };

    const openSubscription = (scope: WsScope, turnId?: string): Subscription => {
        nextSubscriptionId += 1;

        const sub: Subscription = {
            id: `ca-${nextSubscriptionId}`,
            scope,
            ...(turnId === undefined ? {} : { turnId }),
            cursor: null,
            want: null
        };

        subscriptions.set(sub.id, sub);
        if (status === 'open') sendSubscribe(sub);
        else connect();

        return sub;
    };

    const clearHeartbeat = (): void => {
        if (heartbeatCancel !== undefined) {
            heartbeatCancel();
            heartbeatCancel = undefined;
        }
    };

    // Every inbound frame is liveness; the DEADLINE is always
    // `interval * intervals`, so a busy publisher does not buy itself immunity
    // and a silent one is still caught.
    const armHeartbeat = (): void => {
        clearHeartbeat();
        heartbeatCancel = schedule(() => {
            if (status !== 'open') return;
            socket?.close(heartbeatCloseCode, 'heartbeat timeout');
        }, heartbeatIntervalMs * heartbeatTimeoutIntervals);
    };

    const scheduleReconnect = (): void => {
        if (closed || manualClose || reconnectCancel !== undefined) return;
        if (maxAttempts > 0 && attempts >= maxAttempts) {
            setStatus('closed');

            return;
        }

        const backoff = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** attempts);
        const jitter = Math.floor(backoff * 0.25 * Math.random());

        attempts += 1;
        reconnectCancel = schedule(() => {
            reconnectCancel = undefined;
            connect();
        }, backoff + jitter);
    };

    /** The next insertion order of ONE turn (per turn, so concurrent folds never skew each other). */
    const takeOrder = (turnId: string): number => {
        const order = orderByTurn.get(turnId) ?? 0;

        orderByTurn.set(turnId, order + 1);

        return order;
    };

    /** The answer of one turn: the WHOLE text nodes classified answer-side by
     *  `answersAsFlow` (root-shaped AND the entry agent's flow), in display order.
     *  A `preview` node is excluded: its text is a bounded copy, not a body. */
    const foldAnswerText = (turnId: string): string => {
        const parts: Array<{ order: number; text: string }> = [];

        for (const [key, fold] of nodes) {
            if (!key.startsWith(`${turnId}::`)) continue;
            if (fold.kind !== 'text' || !fold.answer || fold.preview) continue;
            parts.push({ order: fold.order, text: fold.text });
        }

        return parts
            .sort((left, right) => left.order - right.order)
            .map((part) => part.text)
            .join('');
    };

    /** The reasoning of one turn: every WHOLE reasoning node, display order (a
     *  superseded thinking window is a preview and does not contribute). */
    const foldReasoning = (turnId: string): string => {
        const parts: Array<{ order: number; text: string }> = [];

        for (const [key, fold] of nodes) {
            if (!key.startsWith(`${turnId}::`)) continue;
            if (fold.kind !== 'reasoning' || fold.preview) continue;
            parts.push({ order: fold.order, text: fold.text });
        }

        return parts
            .sort((left, right) => left.order - right.order)
            .map((part) => part.text)
            .join('');
    };

    /** Paint the accumulated answer of one turn (a snapshot, never a per-frame string). */
    const emitText = (turnId: string): void => {
        const next = foldAnswerText(turnId);

        textByTurn.set(turnId, next);
        events.onText?.(next, turnId);
    };

    /** Paint the accumulated reasoning of one turn. */
    const emitReasoning = (turnId: string): void => {
        const next = foldReasoning(turnId);

        reasoningByTurn.set(turnId, next);
        events.onReasoning?.(next, turnId);
    };

    /** Drop exactly `ids` and REPAINT the accumulators they contributed to: a
     *  retry/discard changes the answer, and a surface that is not repainted keeps
     *  the discarded fragment on screen until the next delta. */
    const dropNodes = (turnId: string, ids: readonly string[]): void => {
        let answerChanged = false;
        let reasoningChanged = false;

        for (const id of ids) {
            const key = foldKey(turnId, id);
            const node = nodes.get(key);

            if (node === undefined) continue;
            nodes.delete(key);
            // Only a node that CONTRIBUTED can change the accumulator: a preview was
            // already excluded from it.
            if (node.kind === 'reasoning' && !node.preview) reasoningChanged = true;
            else if (node.kind === 'text' && node.answer && !node.preview) answerChanged = true;
        }

        if (answerChanged) emitText(turnId);
        if (reasoningChanged) emitReasoning(turnId);
    };

    /** Whether a node addressed to `sectionId` folds into THE ANSWER. ONE place, so
     *  an insert and a provisional append can never disagree:
     *    - no `sectionId` at all  — the turn's own root flow (the projector always
     *      addresses its nodes explicitly, so an unaddressed node is `ROOT_KEY`, the
     *      entry agent's conversation);
     *    - a section seen from `section:open` — whatever `isAnswerSection` decided
     *      when it opened (root-shaped AND the entry agent's flow);
     *    - a section NEVER seen opened — the CHILD side. Identity is the test, and an
     *      unclassified flow cannot claim the answer; the missing `section:open` is
     *      either replayed from the retained window (a sequence gap) or covered by
     *      the canonical seed (`startSeed`) that `resync_required` escalates to. */
    const answersAsFlow = (turnId: string, sectionId: string | undefined): boolean =>
        sectionId === undefined ? true : sectionOwns.get(foldKey(turnId, sectionId)) === true;

    /**
     * Replace one turn's COMPLETE fold with a canonical display seed.
     *
     * Replace, never merge: a node the display does not name is stale (it belonged
     * to an attempt the record discarded, or to a frame this client invented as a
     * provisional continuation). The seed's `text`/`reasoning` are installed too,
     * not recomputed from the nodes, so the reader sees EXACTLY what
     * `textOfTurnDisplay` would persist for the same document.
     *
     * A seed that says NOTHING while the live fold already holds text is not
     * allowed to blank it: the display route exists only once the turn projector
     * does, and a read served in the gap before the first body is recorded can be
     * empty while the op stream already carries a prefix. Keeping the live fold is
     * the only behaviour that cannot lose content.
     */
    const installSeed = (turnId: string, seed: HarnessTurnSeed): void => {
        const current = textByTurn.get(turnId) ?? '';

        if (seed.text.length === 0 && current.length > 0) return;

        for (const key of [...nodes.keys()]) {
            if (key.startsWith(`${turnId}::`)) nodes.delete(key);
        }
        for (const key of [...sectionOwns.keys()]) {
            if (key.startsWith(`${turnId}::`)) sectionOwns.delete(key);
        }
        for (const section of seed.sections) sectionOwns.set(foldKey(turnId, section.id), section.answer);

        let order = 0;
        for (const node of seed.nodes) {
            const answer =
                node.sectionId === undefined
                    ? true
                    : sectionOwns.get(foldKey(turnId, node.sectionId)) === true;

            nodes.set(foldKey(turnId, node.id), {
                kind: node.kind,
                text: node.text,
                answer,
                order,
                preview: node.preview,
                ...(node.chars === undefined ? {} : { chars: node.chars })
            });
            order += 1;
        }
        orderByTurn.set(turnId, order);

        const textChanged = (textByTurn.get(turnId) ?? '') !== seed.text;
        const reasoningChanged = (reasoningByTurn.get(turnId) ?? '') !== seed.reasoning;

        textByTurn.set(turnId, seed.text);
        reasoningByTurn.set(turnId, seed.reasoning);

        if (textChanged) events.onText?.(seed.text, turnId);
        if (reasoningChanged) events.onReasoning?.(seed.reasoning, turnId);
    };

    /** Apply one display op to the fold. Painting happens through the callbacks.
     *  `turnId` is REQUIRED: an op that names no turn is never attributed to
     *  another turn (the pre-repair `focusTurnId` fallback could route a sibling's
     *  frame into the answer being watched). */
    const applyOp = (op: WsDisplayOp, turnId: string): void => {
        switch (op.op) {
            case 'section:open': {
                if (op.section?.id === undefined) return;
                // THE rule, shared with the REST read: root-shaped AND the entry agent's
                // own flow. A parentless section whose agent is NOT the entry is a
                // delegated lane recorded without lineage (or an `inline:<agent>`
                // threadless flow), and its prose belongs to that section's pane, not to
                // the answer. The rank the frame carries is display data, never this
                // predicate.
                sectionOwns.set(foldKey(turnId, op.section.id), isAnswerSection(op.section, entryAgent));

                return;
            }
            case 'node:insert': {
                if (op.node?.id === undefined || op.node.kind === undefined) return;

                const kind = op.node.kind;
                const key = foldKey(turnId, op.node.id);
                const existing = nodes.get(key);
                // An INSERT is creation, never a rewrite: a replayed/stale insert of a
                // node the canonical seed already installed must not shrink its body
                // back to the (possibly empty) opening text. A genuine re-creation after
                // an `attempt:discard` arrives only after that discard deleted the node,
                // so `existing` is undefined there and the insert's text applies.
                const text = existing === undefined && typeof op.node.text === 'string' ? op.node.text : (existing?.text ?? '');
                // Classification lives in `answersAsFlow` (shared with the provisional
                // append below): root-shaped + entry agent, and an unclassified section
                // is the CHILD side, never a silent participant in the answer.
                const answer = answersAsFlow(turnId, op.sectionId);

                nodes.set(key, {
                    kind,
                    text,
                    answer,
                    order: existing?.order ?? takeOrder(turnId),
                    preview: existing?.preview ?? false
                });

                // A node can arrive WITH text (a replayed or committed node, or the
                // first chunk an attempt publishes), and that text is already part
                // of the answer. Waiting for the next `node:append` would leave the
                // surface showing nothing for a turn that already has content. Only a
                // CREATION paints: an insert of a node already in the fold adds no
                // information (and a stale one must not repaint).
                if (existing !== undefined || text.length === 0) return;
                if (kind === 'text' && answer) emitText(turnId);
                else if (kind === 'reasoning') emitReasoning(turnId);

                return;
            }
            case 'node:append': {
                if (op.nodeId === undefined || typeof op.delta !== 'string') return;
                const key = foldKey(turnId, op.nodeId);
                const node = nodes.get(key);
                const delta = op.delta;

                // A delta for a node whose `node:insert` was the frame that got
                // dropped is NOT discarded: it folds into a provisional text node
                // so the answer keeps growing while the gap replay/re-seed closes
                // the window. The provisional node is classified by the SAME rule
                // as an insert (`answersAsFlow`) — defaulting it to the answer side
                // is precisely how a foreign agent's prose used to leak in.
                const resolved: NodeFold =
                    node ??
                    {
                        kind: 'text',
                        text: '',
                        answer: answersAsFlow(turnId, op.sectionId),
                        order: takeOrder(turnId),
                        preview: false
                    };

                resolved.text += delta;
                if (node === undefined) nodes.set(key, resolved);

                if (resolved.kind === 'reasoning') emitReasoning(turnId);
                else if (resolved.kind === 'text') emitText(turnId);

                return;
            }
            case 'node:set': {
                if (op.nodeId === undefined) return;
                const node = nodes.get(foldKey(turnId, op.nodeId));
                const patch = op.patch;

                if (node === undefined || patch === undefined) return;

                let changed = false;

                if (typeof patch.chars === 'number') node.chars = patch.chars;

                // Text CONTENT of prose changes only through `node:append`; a
                // `node:set.text` on a text/reasoning node is a redaction statement
                // (T9/T23), never an arbitrary rewrite. Honouring a plain one would let a
                // stale patch replace a recovered body with an empty/older string.
                const prose = node.kind === 'text' || node.kind === 'reasoning';

                if (patch.unredacted === true) {
                    // The node regained the tail after a discard: `text` is the WHOLE
                    // recorded body again, and the preview marker must be dropped.
                    if (typeof patch.text === 'string' && node.text !== patch.text) {
                        node.text = patch.text;
                        changed = true;
                    }
                    if (node.preview) {
                        node.preview = false;
                        changed = true;
                    }
                } else if (typeof patch.text === 'string' && (!prose || patch.redacted === true)) {
                    // `redacted: true` states `text` is a BOUNDED PREVIEW of a body the
                    // server no longer ships whole. A live fold that already accumulated
                    // that body must not shrink to the preview — the reader watched those
                    // bytes arrive, and a later append would then extend a truncated
                    // string. A seeded preview is replaced (the same bounded text).
                    const keepsWholeBody =
                        patch.redacted === true && !node.preview && node.text.length > patch.text.length;

                    if (!keepsWholeBody) {
                        if (node.text !== patch.text) {
                            node.text = patch.text;
                            changed = true;
                        }
                        if (patch.redacted === true && !node.preview) {
                            node.preview = true;
                            changed = true;
                        }
                    }
                }

                if (!changed) return;
                if (node.kind === 'reasoning') emitReasoning(turnId);
                else if (node.kind === 'text' && node.answer) emitText(turnId);

                return;
            }
            case 'node:remove': {
                if (op.nodeId === undefined) return;
                dropNodes(turnId, [op.nodeId]);

                return;
            }
            case 'attempt:discard': {
                // A retry names the EXACT nodes to drop, so the fold never has to
                // track an attempt window itself.
                dropNodes(turnId, op.nodeIds ?? []);

                return;
            }
            default:
                // Every other op (`turn`, `section:set`, `step:set`, `context:*`,
                // `tail:*`, `pending:set`, `usage`, `attempt:commit`) is display
                // detail this surface does not fold, and an unknown op is data to
                // tolerate, never a failure.
                return;
        }
    };

    /** The turn-scope subscription watching `turnId`, if this observation has one. */
    const turnSubscriptionOf = (turnId: string): Subscription | undefined => {
        for (const sub of subscriptions.values()) {
            if (sub.scope === 'turn' && sub.turnId === turnId) return sub;
        }

        return undefined;
    };

    /**
     * Finish one seed: install the canonical fold (when the evidence allows it) and
     * apply every op buffered while the read was outstanding, in arrival order.
     *
     * The buffer is applied even when the read FAILED: the local fold is the best
     * available state, and dropping the ops would lose chunks on top of a missing
     * prefix. A superseded seed (`seeding.get(turnId) !== buffer`) or a close hands
     * the decision to the owner of the newer state.
     */
    const finishSeed = (turnId: string, buffer: SeedBuffer, seed: HarnessTurnSeed | null): void => {
        // A closed observation is final: a read that resolves afterwards is a
        // late read and may not repaint or emit (B3).
        if (closed || manualClose) return;
        if (seeding.get(turnId) !== buffer) return;
        seeding.delete(turnId);

        if (seed !== null && !terminalTurns.has(turnId)) {
            // Revision evidence is per kind/id/epoch (harness-stream.ts:381-395). A
            // read BELOW the subscription's baseline was served by a replica that
            // has not seen what this stream already saw: installing it would move
            // the fold backwards, and the buffered ops would then re-add fragments
            // on top of the stale prefix. Skip the install, keep the stream state.
            const staleRevision =
                seed.revision !== undefined &&
                buffer.baselineRevision !== undefined &&
                seed.revision < buffer.baselineRevision;
            const foreignEpoch =
                seed.epoch !== undefined &&
                buffer.baselineEpoch !== undefined &&
                seed.epoch !== buffer.baselineEpoch;

            if (!staleRevision && !foreignEpoch) installSeed(turnId, seed);
        }

        for (const entry of buffer.ops) applyOp(entry.op, entry.turnId);
    };

    /**
     * Start (or supersede) the canonical seed of one turn.
     *
     * All THREE recovery causes converge here — a fresh turn follow (the turn scope
     * starts at the server's CURRENT position, so the prefix exists only in the
     * display), a server `resync_required` (the retained window is gone), and an
     * explicit `requestResync`. A plain sequence gap does NOT: it re-subscribes from
     * its cursor and the server replays.
     *
     * A NEW follow and the socket's opening registration can both reach this for the
     * same turn (a follow issued while the socket is still connecting is seen again by
     * `onopen`). They are the same recovery, not two: a non-forced seed is issued at
     * most ONCE per turn. Genuine re-recoveries pass `force` — an explicit resync, a
     * server resync demand, or a reconnect with nothing to replay.
     *
     * Ops for this turn are buffered from this instant until `finishSeed` applies
     * them; that is what makes "quiesce during the read, then continue" exact.
     */
    const startSeed = (
        turnId: string,
        reason?: StreamResyncReason,
        evidence?: { revision?: number; epoch?: string },
        force = false
    ): void => {
        if (closed || manualClose) return;
        if (!force && seededTurns.has(turnId)) return;

        seededTurns.add(turnId);

        const previous = seeding.get(turnId);
        const sub = turnSubscriptionOf(turnId);
        // The resync frame's own resource record is the authoritative baseline when
        // present (the client is stated to be behind revision R, so an older read is
        // stale by definition); otherwise the registration baseline is the best
        // evidence available.
        const baselineRevision = evidence?.revision ?? sub?.baselineRevision;
        const baselineEpoch = evidence?.epoch ?? sub?.baselineEpoch;
        const buffer: SeedBuffer = {
            token: ++seedCounter,
            // A seed that supersedes an in-flight one inherits its buffer: those
            // frames have not been applied yet, and the newer read does not make
            // them disappear.
            ops: previous?.ops ?? [],
            ...(baselineRevision === undefined ? {} : { baselineRevision }),
            ...(baselineEpoch === undefined ? {} : { baselineEpoch })
        };

        seeding.set(turnId, buffer);
        if (reason !== undefined) events.onResync?.(reason, turnId);

        // `readSeed` is the full fold; `readText` remains the text-only fallback a
        // pre-R4 host may pass. The DEFAULT is the harness display read.
        const pending: Promise<HarnessTurnSeed | null> =
            options.readSeed !== undefined
                ? options.readSeed(options.sessionId, turnId, entryAgent)
                : options.readText !== undefined
                  ? options.readText(options.sessionId, turnId).then(
                        (text): HarnessTurnSeed => ({
                            turnId,
                            sections: [],
                            nodes: [],
                            text,
                            reasoning: ''
                        })
                    )
                  : readHarnessTurnSeed(options.sessionId, turnId, entryAgent);

        void pending.then(
            (seed) => finishSeed(turnId, buffer, seed),
            () => finishSeed(turnId, buffer, null)
        );
    };

    const handleFrame = (raw: unknown): void => {
        // A frame delivered in the same tick as `close()` (a synchronous socket
        // double, or an event already queued by the host) is not observable.
        if (closed) return;
        if (typeof raw !== 'object' || raw === null || typeof (raw as { type?: unknown }).type !== 'string') return;
        const frame = raw as WsServerFrame;

        if (frame.type === 'welcome') {
            const welcome = frame as WsWelcome;

            attempts = 0;
            epoch = welcome.epoch;

            // Re-adopt the numbers IN FORCE on this connection (a deployment may
            // tune within the declared bounds; a client that treats them as
            // advisory mis-times its heartbeat).
            const limits = welcome.limits as Record<string, number> | undefined;

            if (typeof limits?.heartbeat_interval_ms === 'number') heartbeatIntervalMs = limits.heartbeat_interval_ms;
            if (typeof limits?.heartbeat_timeout_intervals === 'number') {
                heartbeatTimeoutIntervals = limits.heartbeat_timeout_intervals;
            }
            if (typeof limits?.heartbeat_timeout_close_code === 'number') {
                heartbeatCloseCode = limits.heartbeat_timeout_close_code;
            }

            // Re-arm with the numbers JUST adopted: the deadline this client set
            // before the handshake used the shipped defaults, and a deployment that
            // tuned them inside the declared bounds would otherwise be watched (or
            // abandoned) on the wrong clock.
            if (status === 'open') armHeartbeat();

            return;
        }

        if (frame.type === 'subscription_state') {
            const state = frame as WsSubscriptionState;
            const sub = subscriptions.get(state.subscription_id);

            epoch = state.epoch;
            cursor = state.cursor;
            if (sub === undefined) return;
            sub.cursor = state.cursor;
            sub.want = state.sequence + 1;

            // The atomic counter baseline at registration (engine/shared/
            // harness-stream.ts:622-639): a REST read issued AFTER this frame that
            // returns a revision at or above the matching record already reflects
            // everything the stream said up to `sequence`. Only the `turn_display`
            // record is compared (display and events are pure folds of the turn
            // record and share its revision), and only within one epoch.
            for (const record of Array.isArray(state.revisions) ? state.revisions : []) {
                if (typeof record !== 'object' || record === null) continue;
                const candidate = record as { resource?: unknown; id?: unknown; revision?: unknown; epoch?: unknown };

                if (candidate.resource !== 'turn_display') continue;
                if (sub.turnId !== undefined && candidate.id !== sub.turnId) continue;
                if (typeof candidate.revision !== 'number') continue;

                sub.baselineRevision = candidate.revision;
                if (typeof candidate.epoch === 'string') sub.baselineEpoch = candidate.epoch;
            }

            return;
        }

        if (frame.type === 'update') {
            const update = frame as WsUpdate;
            const sub = subscriptions.get(update.subscription_id);
            const want = sub?.want ?? null;
            const gapped = sub !== undefined && want !== null && update.sequence > want;

            // GAP by arithmetic: a server that dropped frames must say so, and a
            // client that can count notices when it did not. The recovery is the
            // REPLAY: re-subscribe from the last APPLIED cursor and the server
            // re-sends the retained window (`subscription_state.replayed_frames`
            // says how much). Never a REST replacement here — that would throw away
            // the whole prefix this fold already holds.
            if (gapped && sub !== undefined) {
                sub.want = null;
                send({ type: 'unsubscribe', subscription_id: sub.id });
                sendSubscribe(sub);
                events.onResync?.('frames_dropped', sub.turnId);
            }

            if (sub !== undefined) {
                sub.want = update.sequence + 1;
                sub.cursor = update.cursor;
                cursor = update.cursor;
            } else {
                // A frame for a subscription this client released (or never
                // opened) names a resource no pane is showing. The reference client
                // applies the same rule, and it is what makes "one shared session
                // scope is cheap for several panes" true instead of lucky.
                return;
            }

            // A TURN-scope frame above the expected sequence is NOT applied here: the
            // retained window is about to re-deliver it (and everything between) in
            // order, and applying it now would append the delta a second time once the
            // replay arrives. If the window is gone the server answers `resync_required`
            // and the canonical seed replaces the fold, which covers the same bytes.
            // SESSION frames are last-writer-wins rows, so applying them immediately is
            // safe and avoids holding a terminal `turn.upsert` hostage to a replay.
            if (gapped && sub.scope === 'turn') return;

            if (update.kind === 'turn.upsert' && update.turn !== undefined) {
                // A terminal row is the turn's final outcome. Record it BEFORE the
                // caller sees it, so a canonical read that resolves after this frame
                // is a LATE read and cannot repaint the settled surface. A seed still
                // in flight is cancelled here and its buffer FLUSHED, because those
                // chunks arrived before the terminal row and the caller's settle
                // snapshot must include them.
                if (isTerminalTurnStatus(update.turn.status)) {
                    terminalTurns.add(update.turn.id);

                    const pendingSeed = seeding.get(update.turn.id);

                    if (pendingSeed !== undefined) {
                        seeding.delete(update.turn.id);
                        for (const entry of pendingSeed.ops) applyOp(entry.op, entry.turnId);
                    }
                }
                events.onTurn?.(update.turn);

                return;
            }

            if (update.kind === 'display.ops') {
                const frameTurnId = update.turn_id ?? sub?.turnId;

                if (frameTurnId !== undefined) focusTurnId = frameTurnId;
                for (const op of update.ops ?? []) {
                    // Each op carries its own turn when a frame batches several; an op
                    // that names NO turn is not attributable to the focused one (a
                    // sibling's prose must never be routed into the watched answer).
                    const turnId = op.turnId ?? frameTurnId;

                    if (turnId === undefined) continue;
                    const buffer = seeding.get(turnId);

                    if (buffer !== undefined) {
                        // Quiesce during the in-flight canonical read. The op is kept,
                        // in arrival order, and applied right after the seed lands.
                        buffer.ops.push({ op, turnId });

                        continue;
                    }
                    applyOp(op, turnId);
                }

                return;
            }

            if (update.kind === 'usage.updated') {
                events.onUsage?.(update.usage_patch ?? {}, update.turn_id ?? sub?.turnId);

                return;
            }

            if (update.kind === 'session.updated') {
                events.onSession?.(update.session ?? {});

                return;
            }

            if (update.kind === 'transcript.updated') {
                events.onTranscript?.(update);

                return;
            }

            return;
        }

        if (frame.type === 'resync_required') {
            const resync = frame as WsResyncRequired;
            const sub = subscriptions.get(resync.subscription_id);

            epoch = resync.epoch;
            if (sub === undefined) {
                cursor = resync.cursor;

                return;
            }

            // A server `resync_required` REPLACES registration: the subscription was
            // never opened (or lost its window), so no further `update` would arrive.
            // Re-subscribe it FRESH — sending the resync cursor back would name the
            // expired window again and loop — and seed the fold while the new
            // subscription's ops are buffered. The fresh `subscription_state` supplies
            // the next baseline; the display read closes the gap the lost frames left.
            sub.cursor = null;
            sub.want = null;
            cursor = null;
            sendSubscribe(sub);

            // The server stated the retained window is GONE (cursor_expired /
            // epoch_mismatch / frames_dropped): a replay cannot restore it, so this
            // is the case that escalates to the canonical fold seed. A session-scope
            // resync has no display tree to fold; the caller re-reads its own rows.
            if (sub.scope === 'turn' && sub.turnId !== undefined) {
                // The frame names the resources the client is behind, with their
                // revisions and epoch — a stronger baseline than the registration
                // one. A display read below it cannot be the current fold.
                const required = (resync.resources ?? []).find(
                    (resource) =>
                        (resource.resource === 'turn_display' || resource.resource === 'turn') &&
                        (resource.id === sub.turnId || resource.id === null)
                );

                startSeed(
                    sub.turnId,
                    resync.reason,
                    required === undefined ? undefined : { revision: required.revision, epoch: required.epoch },
                    // The server demanded a reconciliation: it supersedes any seed
                    // already running for this turn, whose evidence may predate the
                    // lost window.
                    true
                );
            } else {
                events.onResync?.(resync.reason, sub.turnId);
            }

            return;
        }

        if (frame.type === 'error') {
            events.onError?.(frame as WsProtocolError);

            return;
        }

        // `heartbeat` / `pong`: the peer is alive, so the deadline moves.
        armHeartbeat();
    };

    const connect = (): void => {
        // Close is FINAL for this observation (B2): the caller settled its turn,
        // so a later connect/follow must never reopen the socket.
        if (closed) return;
        if (factory === undefined) {
            // No socket in this host at all (a bare-node test, a locked-down
            // browser). Degraded observation, never a failed task: the caller
            // still gets the terminal state from its own canonical read.
            setStatus('closed');

            return;
        }

        if (status === 'connecting' || status === 'open') return;

        setStatus(attempts === 0 ? 'connecting' : 'reconnecting');

        let created: StreamSocket;

        try {
            created = factory(socketUrlOf(options.socketUrl), HARNESS_WS_SUBPROTOCOL);
        } catch {
            scheduleReconnect();

            return;
        }

        socket = created;
        armHeartbeat();

        created.onopen = () => {
            if (socket !== created) return;

            setStatus('open');
            armHeartbeat();

            // `hello` is the ONLY resume input, and only as the FIRST frame — so
            // it is sent exactly when there is a position to resume from.
            if (epoch !== null && cursor !== null) {
                send({ type: 'hello', protocol: HARNESS_WS_SUBPROTOCOL, epoch, cursor });
            }

            for (const sub of subscriptions.values()) sendSubscribe(sub);

            // A FRESH turn subscription starts at the server's CURRENT position
            // (contract: a new subscription's `sequence` is its own baseline), so
            // every op published before this point exists only in the canonical
            // display. Seed each pre-subscribed turn ONCE, here — a turn followed
            // later seeds in `followTurn`, and a RECONNECT resumes by cursor (a
            // `resync_required` frame escalates to a seed, so a correct fold is
            // never overwritten by a reconnect). An observation resumed from a
            // persisted {epoch, cursor} is a reconnect in everything but name: the
            // server replays from that cursor, so it must not be seeded on top.
            if (attempts === 0 && options.resume === undefined) {
                for (const sub of subscriptions.values()) {
                    // Non-forced: a follow issued before this open may already have
                    // seeded the same turn. One recovery, one display read.
                    if (sub.scope === 'turn' && sub.turnId !== undefined) startSeed(sub.turnId);
                }
            } else if (attempts > 0) {
                // A reconnect normally resumes from its cursor. A subscription whose
                // cursor was cleared (a resync replaced registration and the fresh
                // state frame never arrived) has NOTHING to replay, so its fold is
                // stale by construction: seed it instead of silently watching the
                // server's current position without the prefix.
                for (const sub of subscriptions.values()) {
                    if (sub.scope === 'turn' && sub.turnId !== undefined && sub.cursor === null) {
                        // Forced: an earlier seed exists for this turn, and this fold
                        // must be re-anchored after a connection that cannot replay.
                        startSeed(sub.turnId, undefined, undefined, true);
                    }
                }
            }
        };

        created.onmessage = (messageEvent) => {
            if (socket !== created) return;
            armHeartbeat();

            let parsed: unknown;

            try {
                parsed = JSON.parse(String(messageEvent.data));
            } catch {
                return;
            }

            handleFrame(parsed);
        };

        created.onerror = () => {
            if (socket !== created) return;
            armHeartbeat();
        };

        created.onclose = () => {
            if (socket !== created) return;

            clearHeartbeat();
            socket = undefined;

            if (manualClose) {
                setStatus('closed');

                return;
            }

            // Every subscription re-registers after a reconnect, and the sequence
            // bookkeeping restarts so a fresh `subscription_state` baseline is not
            // compared against the old sequence space.
            for (const sub of subscriptions.values()) sub.want = null;
            setStatus('reconnecting');
            scheduleReconnect();
        };
    };

    // The session scope always exists: it carries `turn.upsert`, which is what
    // ends a streamed answer.
    openSubscription('session');
    for (const turnId of options.turnIds ?? []) openSubscription('turn', turnId);

    return {
        connect,

        followTurn: (turnId: string): void => {
            // An explicitly closed observation is inert (B2): a follow that lost
            // the race against Stop must not add a scope, seed, or redial.
            if (closed) return;

            for (const sub of subscriptions.values()) {
                if (sub.scope === 'turn' && sub.turnId === turnId) return;
            }

            focusTurnId = turnId;
            openSubscription('turn', turnId);
            // Seed the fold on EVERY fresh follow, not only when nothing has been
            // painted yet: the turn scope registers at the server's current
            // position, so the delta that started the answer is already behind it.
            // A follow issued before the socket opens is seen again by `onopen`;
            // `seededTurns` keeps that opening pass from issuing a SECOND read.
            startSeed(turnId);
        },

        requestResync: (turnId?: string): void => {
            if (closed) return;

            const target = turnId ?? focusTurnId;

            // Explicit caller demand: ALWAYS a fresh read, even if the follow already
            // seeded this turn (a caller uses it when it wants certainty about the
            // prefix, e.g. an explicit late join).
            if (target !== undefined) startSeed(target, 'frames_dropped', undefined, true);
            else events.onResync?.('frames_dropped', undefined);
        },

        resumeState: () => ({ epoch, cursor }),

        status: () => status,

        // The accumulated answer of one turn (or of the focused turn), so a
        // surface that mounts mid-stream can paint what already arrived. Strictly
        // keyed by turn: with two concurrent folds alive, returning "the only text
        // there is" for an unrelated id would hand one turn's answer to another.
        textOf: (turnId?: string): string => textByTurn.get(turnId ?? focusTurnId ?? '') ?? '',

        close: (reason?: string): void => {
            // Finality first: every callback that could re-enter this observation
            // (a seed that resolves, a socket event, a caller's late `followTurn`)
            // observes `closed` and does nothing.
            closed = true;
            manualClose = true;
            // A read that resolves after this point is a LATE read: its buffer is
            // dropped with the seed, and `finishSeed` refuses a replaced entry. No
            // callback may fire after the caller closed the observation.
            seeding.clear();
            clearHeartbeat();

            if (reconnectCancel !== undefined) {
                reconnectCancel();
                reconnectCancel = undefined;
            }

            if (status === 'open') send({ type: 'bye', ...(reason === undefined ? {} : { reason }) });
            socket?.close(1000, reason ?? 'client bye');

            socket = undefined;
            subscriptions.clear();
            setStatus('closed');
        }
    };
};
