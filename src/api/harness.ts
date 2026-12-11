// Typed harness API client — the ONLY place this package touches
// `@loadscript/harness`.
//
// WHAT THIS FILE IS (R1/R2): a thin wrapper around the harness package's public
// browser client. Every request goes through that package's own exported REST
// functions (`createSession`, `submitTask`, `listTranscriptMessages`, ...);
// nothing here re-implements a fetch, a URL join, an error envelope or a paging
// helper — the harness client owns all of those (its `requestResource` sends
// `X-Harness-Client: ui`, parses the `{error:{message}}` envelope, and stamps
// the epoch/revision headers). What THIS layer adds is exactly two things:
//
//   1. the projection from the harness WIRE vocabulary (snake_case resources:
//      `SessionSummary`, `TaskReceipt`, `HarnessMessage`, `HarnessUsage`) onto
//      this package's transport-neutral VIEW MODEL (`ConversationRecord`,
//      `ConversationSummary`, `ChatMessage`, `usage.prompt_tokens`, ... in
//      ./conversation.ts), and
//   2. the small multi-read assemblies the UI needs and the REST contract
//      deliberately splits apart (a record = session + the conversation's own
//      thread + paged transcript + usage fold; a model change = one entry-agent
//      resolve + one `agent_models` PATCH).
//
// API ROOT (S-T4): the Chat UI owns its root. `./chat-root-bootstrap` is imported
// FIRST below; it resolves the chat-only precedence (`?chatApiRoot=` -> saved
// `chat-assistant:api-root` -> `VITE_CHAT_API` -> own-origin `/v1/harness` on
// ports 4500/5182 -> LAN `http://192.168.50.109:5182/v1/harness`) and pins it
// through `@loadscript/harness`'s `pinApiRoot` BEFORE any request or static-host
// probe. Every REST helper, the regenerate SSE URL and `streamSocketUrl` follow
// that one live binding. The generic harness ladder (`?apiRoot=`, the generic
// storage key, `VITE_HARNESS_API`, injected/meta config and the Pages :5000
// candidates) is deliberately NOT consulted and is never migrated or deleted;
// that would point this UI at a different server/store. The server on :5182 is
// the chat-built wrapper (chat preset + preload plugin + regenerate shaper), not
// the generic standalone harness on :5181. `configureHarnessApiRoot` below is
// the documented override path; it writes ONLY the CHAT key and reports a reload
// when the root a reload resolves actually differs from the pinned one.
//
// CONTRACT TYPES: the wire types are NOT re-declared here (that is how drift is
// born). They are derived from the exported functions themselves with
// `Parameters<typeof fn>[0]` / `Awaited<ReturnType<typeof fn>>`, so this module
// is pinned to the published contract by construction. The only hand-written
// types in this package's API layer are the WebSocket FRAMES, in
// ./harness-stream.ts, because the harness package publishes no subpath for its
// generated stream module (`src/shared/harness-stream.ts` is not reachable from
// `@underload/harness/shared`, whose barrel re-exports origin/attachments/
// agent-results only).
// SIDE-EFFECT FIRST: import order is the pin guarantee. This module is a direct
// import target for embedders/tests, so the pin cannot live only in `main.tsx`.
import './chat-root-bootstrap';
import {
    API_ROOT,
    cancelSession,
    createSession,
    createSessionAgent,
    createSessionThread,
    createSessionTool,
    deleteSession,
    deleteSessionTool,
    getGlobalConfig,
    getSessionAgentInstruction,
    getSession,
    // The frozen definition read: the ONLY row that states the session's entry agent
    // (see `entryAgentId` below for why the roster cannot answer it).
    getSessionDefinition,
    // T2: one session's OWN plugin settings row — the online home of the hidden
    // preload source id (`chat-preload` / `source_id`). See the wrappers at the end
    // of the session-roster section.
    getSessionPlugin,
    getSessionUsage,
    getTurnDisplay,
    listAgents,
    listProviderModels,
    listSessionAgents,
    listSessions,
    listSessionTools,
    listThreads,
    listTools,
    listTranscriptMessages,
    putTranscriptDocument,
    submitTask,
    apiUrl,
    updateSession,
    updateSessionAgent,
    // T2: the session-scoped plugin settings write (write-anytime, durable before
    // the answer) — the online half of the hidden preload source.
    updateSessionPluginSettings,
    updateSessionTool
} from '@loadscript/harness';
import type { Page } from '@loadscript/harness';

// The Chat-owned root storage (S-T4). The settings surface and `ChatAssistantApp`
// `baseUrl` write THIS key, never the generic `underload-harness-app:api-root`.
// `resolveChatApiRoot` is imported for the reload oracle below: after a write it
// resolves exactly the root the NEXT page load will pin (query > saved >
// compiled > own-origin > default), including the sources that outrank the key
// this call just changed.
import { chatApiRootStored, resolveChatApiRoot, saveChatApiRootSetting } from './chat-root';
import {
    copyChatAttachment,
    deriveConversationTitle,
    isChatAttachment,
    type ChatAttachment,
    type ChatMessage,
    type ConversationRecord,
    type ConversationStatus,
    type ConversationSummary
} from './conversation';

// ---------------------------------------------------------------------------
// Contract type aliases (derived, never duplicated — see the header note)
// ---------------------------------------------------------------------------

export type HarnessSessionRow = Awaited<ReturnType<typeof listSessions>>['items'][number];
export type HarnessSessionResource = Awaited<ReturnType<typeof getSession>>;
export type HarnessCreateSessionInput = Parameters<typeof createSession>[0];
export type HarnessTranscriptMessage = Awaited<ReturnType<typeof listTranscriptMessages>>['items'][number];
export type HarnessThreadRow = Awaited<ReturnType<typeof listThreads>>['items'][number];
export type HarnessTaskReceipt = Awaited<ReturnType<typeof submitTask>>;
// The harness WIRE attachment record, derived from the submit contract instead of
// re-declared. `ChatAttachment` (./conversation.ts) is structurally identical and
// is what the submit call below receives, so a drift on either side is a typecheck
// failure rather than a silently dropped field.
export type HarnessAttachmentRecord = NonNullable<
    Parameters<typeof submitTask>[1]['attachments']
>[number];
export type HarnessTurnDisplay = Awaited<ReturnType<typeof getTurnDisplay>>;
export type HarnessSessionUsage = Awaited<ReturnType<typeof getSessionUsage>>;
export type HarnessSessionAgent = Awaited<ReturnType<typeof listSessionAgents>>['agents'][number];
export type HarnessGlobalAgent = Awaited<ReturnType<typeof listAgents>>['items'][number];
export type HarnessGlobalTool = Awaited<ReturnType<typeof listTools>>['items'][number];
export type HarnessSessionTool = Awaited<ReturnType<typeof listSessionTools>>['items'][number];
export type HarnessGlobalConfig = Awaited<ReturnType<typeof getGlobalConfig>>;

// ---------------------------------------------------------------------------
// Constants this package owns
// ---------------------------------------------------------------------------

// The harness preset every chat conversation is created from. Injected by our
// own server (@underload/chat/src/server/presets.ts: one entry agent, no preset tools), so a
// chat session gets the clean toolbox the old assistant had rather than a
// coder/research preset with a dozen tools (parity issue 0005: no tool-less
// chat preset ships with the harness package).
export const HARNESS_CHAT_PRESET = 'chat';

// The REST root, for log lines and for a host that wants to point a tool at the
// same API this UI dials. `API_ROOT` is a LIVE binding of the harness client, but
// the chat bootstrap has already pinned it and cleared the generic probe chain,
// so on this page it does not move again; this is read through a function anyway
// so a caller never captures a stale copy.
export const harnessApiRoot = (): string => API_ROOT;

// A readable absolute form of the same root (for the settings surface).
export const harnessApiUrl = (route = ''): string => apiUrl(route);

// The socket URL the stream client dials (re-exported so the stream module and
// any diagnostics panel build it from one place). It follows the pinned CHAT root
// exactly like the REST helpers do.
export { streamSocketUrl } from '@loadscript/harness';

/**
 * Point this browser at a different CHAT server root (the `ChatAssistantApp`
 * `baseUrl` prop, and the settings surface's advanced override).
 *
 * The transport is pinned for the CURRENT page load; this call only persists the
 * override under the CHAT-OWNED key (`chat-assistant:api-root`) for the NEXT
 * load, which is why the result says a reload is required instead of pretending
 * the switch is instant. The generic `underload-harness-app:api-root` key is
 * neither read nor written. `null`/blank clears the chat key and returns the
 * next load to automatic chat resolution.
 *
 * `reloadRequired` compares the CURRENT pinned root with the root a reload would
 * resolve AFTER this write — not merely `saved` against `effective`. The two
 * differ in both directions the settings surface must not misreport:
 *   - a saved value can be shadowed by `?chatApiRoot=`, so a different stored key
 *     changes nothing on the next load;
 *   - clearing an override can land back on the very root this page already
 *     dials (e.g. the stored override was `/v1/harness` on the :4500 page), so no
 *     reload is needed even though the stored key was removed.
 */
export const configureHarnessApiRoot = (value: string | null | undefined): {
    /** The root persisted by this call (normalized), or '' when cleared. */
    saved: string;
    /** The root the CURRENT page dials until it reloads. */
    effective: string;
    /** True when the root a reload would resolve differs from `effective`. */
    reloadRequired: boolean;
} => {
    const saved = saveChatApiRootSetting(value) ?? '';

    // The storage write above is the post-action state, so `resolveChatApiRoot`
    // now answers the NEXT load's root through the full chat precedence (an
    // explicit `?chatApiRoot=` still outranks the saved key). Comparing it to the
    // pinned root is the only truthful reload oracle.
    const nextRoot = resolveChatApiRoot();

    return { saved, effective: API_ROOT, reloadRequired: nextRoot !== API_ROOT };
};

/** The persisted override exactly as this browser stored it under the CHAT key ('' = automatic). */
export const harnessApiRootSetting = (): string => chatApiRootStored() ?? '';

// ---------------------------------------------------------------------------
// Projections: harness wire rows -> this package's view model
// ---------------------------------------------------------------------------

/** Harness session status -> the UI's conversation status vocabulary. */
export const statusFromSession = (status: HarnessSessionRow['status']): ConversationStatus => {
    if (status === 'running') return 'pending';
    if (status === 'error') return 'error';

    return 'complete';
};

/** Harness ms timestamps -> the ISO strings the sidebar's time formatter expects. */
const isoOf = (millis: number): string => new Date(millis).toISOString();

/** One session row -> one sidebar row. */
export const summaryFromSession = (session: HarnessSessionRow): ConversationSummary =>
    Object.freeze({
        conversationId: session.id,
        // The harness leaves a title unset when the creator supplied nothing;
        // the UI always creates with a derived title, and this keeps an older or
        // externally created session renderable.
        title: session.title ?? deriveConversationTitle([]),
        model: session.model,
        status: statusFromSession(session.status),
        // The row's `turn_count` is the server-computed turn count, which is the
        // closest figure to the old `messageCount` on a list read (a list never
        // downloads transcripts — that is the whole point of the split).
        messageCount: session.turn_count,
        createdAt: isoOf(session.created_at),
        updatedAt: isoOf(session.updated_at)
    });

/** Harness usage (`input/output/total`) -> the UI's OpenAI-style counters. */
export const usageFromHarness = (
    usage: { input?: number; output?: number; total?: number } | undefined
): ConversationRecord['usage'] | undefined => {
    if (usage === undefined) return undefined;

    const prompt = Number(usage.input ?? 0);
    const completion = Number(usage.output ?? 0);
    const total = Number(usage.total ?? prompt + completion);

    return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
};

/**
 * One projected chat message beside the RAW transcript entry it came from.
 *
 * WHY THE RAW ENTRY TRAVELS WITH IT: the chat pane indexes projected
 * `ChatMessage[]`, but a REPLACE operation addresses the durable transcript row
 * (regeneration names `messageId`). Projected index and raw position are
 * different spaces — a tool row or an empty unflagged row disappears in between —
 * so a caller that wants to act on projected message N cannot use N as a raw
 * index. Carrying the entry pair makes that mapping exact without re-running (and
 * risking a divergent copy of) the projection predicate.
 */
export type HarnessTranscriptProjection = {
    message: ChatMessage;
    entry: HarnessTranscriptMessage;
};

/**
 * Transcript entries -> chat messages, retaining the source entry of each row.
 *
 * THIS IS THE ONE PROJECTION PREDICATE. `messagesFromTranscript` is a thin
 * `.map` over the returned pairs, so the surface and any write-back caller can
 * never disagree about which raw rows are visible in which order.
 *
 * `tool` entries are DROPPED: the surface renders three roles only, and the
 * `chat` preset ships no preset tools, so a tool row can only come from a core
 * harness tool. Dropping keeps the transcript and the editor's index space
 * consistent with what the user can see and edit.
 *
 * USER ATTACHMENTS ARE KEPT (R4): the harness stores them on the user message
 * (`HarnessMessage.attachments`), and dropping them regressed a recorded turn to
 * marker-only text with no chips after reload. Each record is shape-checked and
 * copied into the seven-field view model; malformed rows are omitted rather than
 * becoming a chip whose payload is not a string.
 *
 * BLANK PLACEHOLDER ROWS ARE KEPT ONLY WHEN EXCLUDED (the transcript `+` add
 * flow): `included: false` is durable context-tree state the editor must be able
 * to reopen, so a flagged empty row survives the projection and keeps its flag.
 * An empty row WITHOUT the flag is dropped as before — it is not a message the
 * model ever saw, and carrying it would fabricate a blank turn on reload.
 *
 * Nothing the view model has no field for (`messageId`, `toolCalls`, `reasoning`,
 * a tool row's call metadata) is copied onto `ChatMessage`: the entry is exposed
 * ONLY beside it, for address lookups such as regeneration.
 */
export const projectHarnessTranscript = (
    entries: readonly HarnessTranscriptMessage[]
): HarnessTranscriptProjection[] => {
    const projections: HarnessTranscriptProjection[] = [];

    for (const entry of entries) {
        if (entry.role !== 'system' && entry.role !== 'user' && entry.role !== 'assistant') continue;
        const role = entry.role;
        const content = typeof entry.content === 'string' ? entry.content : '';
        if (content.length === 0 && entry.included !== false) continue;
        const attachments =
            entry.role === 'user' && Array.isArray(entry.attachments)
                ? entry.attachments.filter(isChatAttachment).map(copyChatAttachment)
                : [];

        projections.push({
            message: {
                role,
                content,
                ...(entry.included === false ? { included: false } : {}),
                ...(attachments.length > 0 ? { attachments } : {})
            },
            entry
        });
    }

    return projections;
};

/** The projected chat messages only (see `projectHarnessTranscript` for the rules). */
export const messagesFromTranscript = (entries: readonly HarnessTranscriptMessage[]): ChatMessage[] =>
    projectHarnessTranscript(entries).map((projection) => projection.message);

/**
 * The chat messages the model will see, back in harness transcript form.
 *
 * The output is the transcript DOCUMENT format this package PUTs. Text-only
 * messages stay byte-identical to the pre-R4 projection (`{ role, content }` —
 * the storage-only `model` attribution is still stripped), and a user turn with
 * attachments carries the exact seven wire fields so a reload or a history
 * rewrite cannot lose the recorded chips.
 *
 * `included: false` is emitted for a flagged row AND for any whitespace-only
 * body (the safety net: the harness rejects nothing, but an empty provider
 * message is meaningless, and the transcript `+` add flow is exactly an empty
 * row that must stay excluded until typed into). `included: true` is NEVER
 * emitted — absent is the included state.
 */
export const transcriptFromMessages = (
    messages: readonly ChatMessage[]
): Array<{
    role: ChatMessage['role'];
    content: string;
    included?: boolean;
    attachments?: HarnessAttachmentRecord[];
}> =>
    messages.map((message) => {
        const attachments =
            message.role === 'user' && Array.isArray(message.attachments)
                ? message.attachments.filter(isChatAttachment).map(copyChatAttachment)
                : [];
        const excluded =
            message.included === false || message.content.trim().length === 0;

        return {
            role: message.role,
            content: message.content,
            ...(excluded ? { included: false } : {}),
            ...(attachments.length > 0 ? { attachments } : {})
        };
    });

/** The structural shape `isAnswerSection` reads: shared by the wire `TurnSection`
 *  and ./harness-stream.ts's re-declared `section:open` payload, so ONE rule rules
 *  both the REST read and the live fold. */
export type AnswerFlowSection = { parentSectionId?: string; agent?: string };

/**
 * The ONE answer-folding rule: does this section's prose belong to the assistant
 * answer the chat pane prints (and persists)?
 *
 * ANSWER = THE ENTRY AGENT'S ROOT FLOW ONLY (2026-11-18 repair of the rank-model
 * port). Two halves, and BOTH are load-bearing:
 *   1. `parentSectionId === undefined` — the section is root-shaped, i.e. the
 *      server did not resolve it as a delegated/branch child of another flow;
 *   2. `agent === entryAgent` — the flow belongs to the conversation's ENTRY
 *      agent, the member the user is actually talking to.
 *
 * WHY THE IDENTITY HALF CANNOT BE DROPPED (the defect this replaces): the first
 * rank-model port folded on nesting alone, which is STRICTLY MORE INCLUSIVE than
 * the rule the retired `role === 'primary'` stamp enforced — the old projector
 * minted a non-root row 'primary' only when that row's OWN agent was the primary
 * (`turn-projector.ts` inline/child paths stamped `agent === primary`). A
 * DELEGATED lane can be perfectly parentless: the projector documents that the
 * runtime records some delegated lanes with no parent/call/kind/branch on their
 * frames (`turn-projector.ts:1395-1407`), and a post-restart journal carries only
 * `thread.id` (`:1595-1610`), and a threadless stream from a non-entry agent mints
 * an `inline:<agent>` row (`:1420`). Every one of those is root-shaped and NONE of
 * them is the entry agent's prose, so nesting alone prints another agent's words
 * inside the answer — and `readHarnessTurnText` shares this predicate, so the
 * contamination is also PERSISTED into the turn record on resync.
 *
 * WHY IDENTITY IS THE ENTRY AGENT AND NOT A RANK (the half that must NOT come
 * back): `rank` ('A'–'Z') is the authority the agent holds
 * (`DisplayProjectContext.ranks`); any number of members may share Rank A, a
 * branch/fork PROPAGATES its source agent's rank, and the entry may hold ANY
 * letter — so a rank filter breaks both ways. Entry identity comes from the
 * frozen definition's `entry` (`entryAgentId` below), never from roster position.
 *
 * `agent` is optional on the STRUCTURAL signature because this predicate is
 * shared with ./harness-stream.ts, whose re-declared `section:open` payload keeps
 * the field optional (a producer that omits it gets the CHILD side: prose whose
 * owner is unknown is never silently folded into the answer).
 */
export const isAnswerSection = (section: AnswerFlowSection, entryAgent: string): boolean =>
    section.parentSectionId === undefined && section.agent === entryAgent;

// ---------------------------------------------------------------------------
// The complete recovery FOLD of one turn display (R4)
// ---------------------------------------------------------------------------
//
// WHY A FOLD AND NOT A STRING (the R4 streaming defect): the live stream folds
// `display.ops` node by node, and a late join / cursor loss has to REPLACE that
// whole fold — section ownership, ordered nodes and the two text accumulators —
// or the next `node:append` lands on an unknown node and paints a blank or
// truncated answer. A text-only REST read cannot provide that: the subsequent
// append would either be dropped or appended to a synthetic node, duplicating the
// prefix. So the canonical read is projected once, here, into the exact shape the
// stream fold consumes.
//
// FULL-BODY SEMANTICS (the display's own designation): a `DisplayTextNode` /
// `DisplayReasoningNode` carries the WHOLE recorded body only while the server
// designates it the section's `tail` or the section's newest answer. Every older
// body is rewritten to a bounded PREVIEW and stamped `redacted: true`
// (engine/shared/turn-display.ts:846-910). The preview is display-only metadata:
// concatenating it would persist a truncated fragment, so this fold SKIPS
// redacted nodes and keeps only whole bodies. `chars` still reports the exact
// recorded length for a caller that wants to show a count.
//
// THE ANSWER PREDICATE IS NOT DUPLICATED HERE: `isAnswerSection` (above) is the
// ONE rule, shared with the live fold in ./harness-stream.ts.
export type HarnessTurnSeedNode = {
    /** Stable node id — the address a later `node:append`/`node:set` names. */
    id: string;
    /** The section that owns the node; absent when the display did not nest it in one. */
    sectionId?: string;
    /** `'text'` | `'reasoning'` | `'notice'` | `'tool'` | `'action'` | … (wire kind, verbatim). */
    kind: string;
    /** The canonical text. For a preview this is BOUNDED and `preview` is true. */
    text: string;
    /** True when `text` is a bounded preview (`redacted: true`), never a whole body. */
    preview: boolean;
    /** Exact recorded length when the display states one (`chars`). */
    chars?: number;
};

export type HarnessTurnSeed = {
    turnId: string;
    /**
     * The `turn_display` revision the display document was read at, when the
     * producer states one. The stream compares it with the subscription's
     * `turn_display` baseline revision, so a read served by a stale replica can
     * never overwrite a fold the stream has already advanced.
     */
    revision?: number;
    /** Epoch of the revision, when a producer states one (the REST body currently does not). */
    epoch?: string;
    /** Sections in display order, with the ONE answer classification each. */
    sections: Array<{ id: string; answer: boolean }>;
    /** Nodes in display order: section order first, node order within each section. */
    nodes: HarnessTurnSeedNode[];
    /** The ANSWER text: whole text nodes of answer sections, display order. */
    text: string;
    /** The reasoning text: whole reasoning nodes, every section, display order. */
    reasoning: string;
};

/**
 * Project one `GET .../turns/{id}/display` document into the stream's complete
 * fold. Pure, so a test pins the exact projection without a server.
 *
 * Ordering is the DISPLAY's order (sections, then each section's nodes), which is
 * the same order the stream's `node:insert` sequence produces for the same turn.
 * A duplicate node id is kept once (a fold keyed by id cannot hold two), at its
 * FIRST position — that is where the live stream would have created it.
 */
export const seedOfTurnDisplay = (display: HarnessTurnDisplay, entryAgent: string): HarnessTurnSeed => {
    const record = display as HarnessTurnDisplay & { revision?: unknown; epoch?: unknown };
    const sections: Array<{ id: string; answer: boolean }> = [];
    const nodes: HarnessTurnSeedNode[] = [];
    const seen = new Set<string>();
    const answerParts: string[] = [];
    const reasoningParts: string[] = [];

    for (const section of display.sections) {
        // ONE rule, shared with the live fold: root-shaped AND the entry agent.
        const answer = isAnswerSection(section, entryAgent);

        sections.push({ id: section.id, answer });

        for (const node of section.nodes ?? []) {
            if (typeof node.id !== 'string' || node.id.length === 0 || seen.has(node.id)) continue;
            seen.add(node.id);
            // The union narrows per kind; the copy keeps the fields every kind
            // carries and reports the two body-bearing kinds accurately. A notice
            // is server-written status prose and can never be an answer body.
            const body = node as { kind: string; text?: unknown; redacted?: unknown; chars?: unknown };
            const text = typeof body.text === 'string' ? body.text : '';
            const preview = body.redacted === true;
            const chars = typeof body.chars === 'number' ? body.chars : undefined;

            nodes.push({
                id: node.id,
                sectionId: section.id,
                kind: body.kind,
                text,
                preview,
                ...(chars === undefined ? {} : { chars })
            });

            // A reasoning window is a separate surface, and the live fold routes
            // every reasoning delta (any section) to it (./harness-stream.ts).
            if (body.kind === 'reasoning') {
                if (!preview && text.length > 0) reasoningParts.push(text);

                continue;
            }
            // Only an answer section's TEXT node is the answer, and only its whole
            // body: a preview is a bounded copy of an older answer.
            if (body.kind === 'text' && answer && !preview && text.length > 0) answerParts.push(text);
        }
    }

    return {
        turnId: display.turnId,
        ...(typeof record.revision === 'number' ? { revision: record.revision } : {}),
        ...(typeof record.epoch === 'string' ? { epoch: record.epoch } : {}),
        sections,
        nodes,
        text: answerParts.join(''),
        reasoning: reasoningParts.join('')
    };
};

/**
 * The answer text of one turn display: the WHOLE text bodies of the ENTRY agent's
 * root-shaped flows, in document order (see `isAnswerSection` for the rule).
 *
 * `entryAgent` is REQUIRED on purpose: without the entry identity this read
 * cannot tell the conversation's own prose from a parentless delegated lane, and
 * a fold that guesses is exactly how the defect above shipped.
 * `readHarnessTurnText` resolves it from the frozen definition; the caller that
 * already resolved it passes the same id.
 *
 * REDACTED NODES ARE SKIPPED, exactly as in `seedOfTurnDisplay`: their `text` is
 * a `DISPLAY_NODE_PREVIEW_CHARS`-bounded preview of an older answer (turn-display
 * T9/T23), and a preview concatenated into the answer would print and persist a
 * truncated fragment. The whole body stays one lazy block-detail click away.
 *
 * Reasoning nodes are excluded — they are a separate surface, and the old
 * assistant persisted only the answer.
 */
export const textOfTurnDisplay = (display: HarnessTurnDisplay, entryAgent: string): string =>
    seedOfTurnDisplay(display, entryAgent).text;

// ---------------------------------------------------------------------------
// Paging helper
// ---------------------------------------------------------------------------

/** The largest page the contract allows (`HARNESS_PAGE_LIMIT.max`). */
export const HARNESS_PAGE_SIZE = 100;

/**
 * Walk a paged collection to a bounded number of items.
 *
 * The contract's pages are cursor-based and capped at 100 rows, and a harness
 * deployment can hold thousands of sessions, so "list everything" is never a
 * single read. `cap` keeps the walk bounded: the sidebar scope is this
 * browser's tracked ids, and one page beyond that would be history the UI has
 * already forgotten.
 */
export const collectPage = async <T>(
    first: (query: { limit?: number }) => Promise<Page<T>>,
    next: (cursor: string) => Promise<Page<T>>,
    cap = HARNESS_PAGE_SIZE
): Promise<T[]> => {
    const items: T[] = [];
    let page = await first({ limit: HARNESS_PAGE_SIZE });

    for (;;) {
        items.push(...page.items);
        if (items.length >= cap || page.nextCursor === null) break;
        page = await next(page.nextCursor);
    }

    return items.slice(0, cap);
};

// ---------------------------------------------------------------------------
// The conversation's own thread (the one that holds its history)
// ---------------------------------------------------------------------------

/**
 * Pick the thread that HOLDS this conversation, from the roster.
 *
 * Why a rule is needed at all: `POST /sessions/{id}/tasks` WITHOUT a thread id
 * opens a NEW standalone host thread every time (packages/underload/harness/
 * src/server/sessions.ts:88-95), so a chat that wants one continuous
 * conversation must address one thread explicitly. The send flow remembers the
 * id from its own receipt; a re-opened session has no receipt, and this function
 * is the deterministic stand-in.
 *
 * Preference order (each step is a real signal, and the last two make the
 * choice total so the same roster always selects the same thread):
 *   1. a host-owned thread that actually has messages (our own chat turns),
 *   2. the most messages, then the highest sequence (most recently active),
 *   3. id ascending as the tie-break.
 */
export const selectConversationThread = (threads: readonly HarnessThreadRow[]): HarnessThreadRow | null => {
    const candidates = threads.filter((thread) => thread.has_transcript || thread.message_count > 0);
    const pool = candidates.length > 0 ? candidates : threads;
    if (pool.length === 0) return null;

    const hostPool = pool.filter((thread) => thread.origin === 'host');
    const ranked = (hostPool.length > 0 ? hostPool : pool).slice();

    ranked.sort((left, right) => {
        if (left.message_count !== right.message_count) return right.message_count - left.message_count;
        if (left.sequence !== right.sequence) return right.sequence - left.sequence;

        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });

    return ranked[0] ?? null;
};

/** The roster of a session's threads (bounded first page). */
export const listHarnessThreads = (sessionId: string): Promise<Page<HarnessThreadRow>> =>
    listThreads(sessionId, { limit: HARNESS_PAGE_SIZE });

/**
 * Open the conversation's HOST thread on a session that has none yet.
 *
 * A fresh harness session starts with no transcript AND no host thread, so the
 * whole-history PUT has no thread to address and a first history write (the
 * transcript `+` add flow) would silently do nothing. The contract's
 * `POST /sessions/{id}/threads` requires a member of the frozen definition; the
 * ENTRY agent is the only correct member (same resolve the model PATCH and the
 * answer fold use — see `entryAgentId`), never a rank or a literal.
 *
 * Returns the created thread's id, which the caller addresses immediately.
 */
export const createHarnessConversationThread = async (sessionId: string): Promise<string> => {
    const agent = await entryAgentId(sessionId);
    const thread = await createSessionThread(sessionId, { agent });

    return thread.id;
};

/**
 * The RAW transcript entries of one thread (paged walk, bounded at 1000 entries).
 *
 * `readHarnessTranscript` projects these rows for the chat pane and therefore
 * loses everything the view model has no field for — a tool row, an empty
 * unflagged row, and each entry's durable `messageId`. A caller that must ADDRESS
 * a row (regeneration names `messageId` in its request) needs the raw list; this
 * read is that list, using the SAME paged walk and cap as the projection so both
 * reads always describe the same transcript.
 */
export const readHarnessTranscriptEntries = async (
    sessionId: string,
    threadId: string
): Promise<HarnessTranscriptMessage[]> =>
    collectPage<HarnessTranscriptMessage>(
        ({ limit }) => listTranscriptMessages(sessionId, threadId, { limit }),
        (cursor) => listTranscriptMessages(sessionId, threadId, { limit: HARNESS_PAGE_SIZE, cursor }),
        1000
    );

/** The whole transcript of one thread as the chat pane sees it (see `projectHarnessTranscript`). */
export const readHarnessTranscript = async (sessionId: string, threadId: string): Promise<ChatMessage[]> => {
    const entries = await readHarnessTranscriptEntries(sessionId, threadId);

    return messagesFromTranscript(entries);
};

// ---------------------------------------------------------------------------
// Sessions: the conversation CRUD the store facade needs
// ---------------------------------------------------------------------------

/**
 * The sidebar list, scoped to THIS browser's tracked ids.
 *
 * The harness contract has no `?ids=` filter on `GET /sessions` (parity issue
 * 0005), so the scoping the old server did is applied here after the page read.
 * The result keeps the SERVER's order (most recently updated first) — the UI
 * re-sorts nothing, exactly as before.
 */
export const listHarnessConversations = async (ids?: readonly string[]): Promise<ConversationSummary[]> => {
    const rows = await collectPage<HarnessSessionRow>(
        ({ limit }) => listSessions({ limit }),
        (cursor) => listSessions({ limit: HARNESS_PAGE_SIZE, cursor })
    );

    const scoped = ids === undefined ? rows : rows.filter((row) => ids.includes(row.id));

    return scoped.map(summaryFromSession);
};

/**
 * One session RESOURCE (identity + metadata), WITHOUT the transcript assembly.
 *
 * T2 uses this as the preload SET's "does this conversation exist" probe. Online
 * the source's history is a SERVER concern (the server resolves it live on every
 * turn), so downloading its transcript here would be a client-side snapshot nobody
 * reads — exactly the double-injection shape this feature must avoid. Offline the
 * local store's `read` is already just the record, so the caller keeps one branch.
 */
export const readHarnessSession = (sessionId: string): Promise<HarnessSessionResource> =>
    getSession(sessionId);

/** One canonical record: session + own-thread transcript + usage fold. */
export const readHarnessConversation = async (sessionId: string): Promise<ConversationRecord> => {
    const session = await getSession(sessionId);
    const threads = await listHarnessThreads(sessionId);
    const thread = selectConversationThread(threads.items);
    const messages = thread === null ? [] : await readHarnessTranscript(sessionId, thread.id);

    // The usage fold is a LAZY read by contract, and a failure to read it must
    // not fail the conversation itself: the counters are a detail panel, the
    // transcript is the chat. `undefined` keeps the cell cleared rather than
    // inventing zeros.
    let usage: ConversationRecord['usage'];

    try {
        usage = usageFromHarness((await getSessionUsage(sessionId)).usage);
    } catch {
        usage = undefined;
    }

    return {
        conversationId: session.id,
        title: session.title ?? deriveConversationTitle(messages),
        model: session.model,
        status: statusFromSession(session.status),
        messageCount: messages.length,
        messages,
        createdAt: isoOf(session.created_at),
        updatedAt: isoOf(session.updated_at),
        ...(usage === undefined ? {} : { usage }),
        ...(session.last_error === undefined || session.last_error.length === 0
            ? {}
            : { error: session.last_error })
    };
};

/**
 * Create a conversation.
 *
 * `POST /sessions` needs a harness PRESET name (the definition is frozen after
 * creation) and takes the model in `settings.model`. The title is derived
 * client-side (see `deriveConversationTitle`) because the harness never derives
 * one from the transcript, and `settings.base_url`/`api_key` are deliberately
 * omitted: the server's own provider configuration wins, and the API key never
 * travels to the browser.
 *
 * `systemPrompt` / seeded `messages` have no route at creation (a harness
 * session opens with no transcript — parity issue 0005), so a create that asks
 * for them silently gets an empty conversation; the callers that used to rely on
 * it are documented in MISSING-FEATURES.md.
 */
export const createHarnessConversation = async (input: {
    model?: string;
    title?: string;
}): Promise<ConversationRecord> => {
    const session = await createSession({
        harness: HARNESS_CHAT_PRESET,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.model === undefined || input.model.length === 0
            ? {}
            : { settings: { model: input.model } })
    });

    return {
        conversationId: session.id,
        title: session.title ?? deriveConversationTitle([]),
        model: session.model,
        status: statusFromSession(session.status),
        messageCount: 0,
        // A harness session is created WITHOUT a transcript (spec 0005), so an
        // empty message list here is the truth, not a lazy fallback.
        messages: [],
        createdAt: isoOf(session.created_at),
        updatedAt: isoOf(session.updated_at)
    };
};

/** Rename (the harness title REPLACES, and null clears it). */
export const renameHarnessConversation = (sessionId: string, title: string): Promise<unknown> =>
    updateSession(sessionId, { title });

/**
 * Point the conversation's ENTRY agent at another model.
 *
 * `PATCH /sessions/{id}` merges `agent_models`, so one field changes the model
 * of one member and leaves the rest of the (single-agent) chat definition alone.
 * The member id comes from the FROZEN DEFINITION's `entry` (see `entryAgentId`),
 * because `entry` is the member an unfocused turn actually runs and the key
 * `PATCH` addresses — never a rank (any number of members may share Rank A, and
 * the entry may hold any letter) and never a literal name.
 *
 * SEMANTICS (N-T3, corrected by N-T6): this moves the conversation's
 * LAST-USED/current model, not a locked definition default — `SessionSummary.model`
 * is documented as "the model the entry agent runs now", so every reader/list
 * observes the change. The send pipeline calls it before a submit when the pick
 * differs; plugins/source.ts calls it after a successful ONLINE regenerate that
 * used another model. It is metadata-only on purpose: a regenerate's
 * transcript write is the server's own raw document, and the client must never
 * re-send that history through the projected whole-PUT just to publish a model.
 */
export const setHarnessConversationModel = async (sessionId: string, model: string): Promise<void> => {
    const agentId = await entryAgentId(sessionId);

    await updateSession(sessionId, { agent_models: { [agentId]: model } });
};

/** Delete a conversation (the receipt says what it aborted, the UI ignores it). */
export const deleteHarnessConversation = (sessionId: string): Promise<unknown> =>
    deleteSession(sessionId);

// ---------------------------------------------------------------------------
// Turns: submit / cancel / re-read
// ---------------------------------------------------------------------------

/**
 * Hand the model one user turn.
 *
 * `threadId` is what keeps a chat continuous: without it every submit opens a
 * NEW standalone thread (see `selectConversationThread`), which would give each
 * message a fresh, context-free conversation.
 *
 * `attachments` is the harness's own turn-attachment channel (R4). The records
 * are the seven-field wire shape (validated by the composer/transport), and an
 * empty/absent list is omitted entirely by `submitTask`, so a text-only body
 * stays `{ input }` exactly.
 */
export const submitHarnessTask = (
    sessionId: string,
    input: string,
    threadId?: string,
    attachments?: readonly ChatAttachment[]
): Promise<HarnessTaskReceipt> =>
    submitTask(sessionId, {
        input,
        ...(threadId ? { threadId } : {}),
        ...(attachments === undefined || attachments.length === 0
            ? {}
            : { attachments: attachments.map(copyChatAttachment) })
    });

/** Stop the running turn (a queued backlog is left alone — `all` stays false). */
export const cancelHarnessRun = (sessionId: string): Promise<unknown> => cancelSession(sessionId, false);

/**
 * The recorded answer of one turn (the stream's resync target).
 *
 * The fold needs the conversation's ENTRY agent (see `isAnswerSection`), so this
 * read is display + definition, and the definition leg is CACHED per session by
 * `entryAgentId` — on the send flow the entry was already resolved by the model
 * PATCH, so this costs no extra request there. The DISPLAY is read FIRST because
 * it is the resource the turn scope streams (the entry resolve is only the key
 * that interprets it), which keeps the request order the surfaces pin.
 */
export const readHarnessTurnText = async (sessionId: string, turnId: string): Promise<string> => {
    const display = await getTurnDisplay(sessionId, turnId);
    const entryAgent = await entryAgentId(sessionId);

    return textOfTurnDisplay(display, entryAgent);
};

/**
 * The COMPLETE recovery fold of one turn (the stream's resync target, R4).
 *
 * The DISPLAY is read first and the entry identity second, exactly like
 * `readHarnessTurnText` (it is the resource the turn scope streams, and the entry
 * resolve is only the key that interprets it). `entryAgent` is accepted from a
 * caller that already resolved it — the stream client does — so the recovery adds
 * one request, not two.
 *
 * The display is the canonical fold: section ownership, ordered nodes, the full
 * designated answer bodies and the reasoning bodies (see `seedOfTurnDisplay`).
 * The response's `revision` is carried through when the server states one, so the
 * stream can reject a read that is behind its own revision baseline.
 */
export const readHarnessTurnSeed = async (
    sessionId: string,
    turnId: string,
    entryAgent?: string
): Promise<HarnessTurnSeed> => {
    const display = await getTurnDisplay(sessionId, turnId);
    const entry = entryAgent ?? (await entryAgentId(sessionId));

    return seedOfTurnDisplay(display, entry);
};

// ---------------------------------------------------------------------------
// Model catalog
// ---------------------------------------------------------------------------

/**
 * The provider's model ids, as the server sees them.
 *
 * `POST /models` (not GET — discovery takes a settings body) with an EMPTY
 * settings object means "use this deployment's configured provider": the
 * browser never learns the API key, and the harness merges the server credential
 * for its own base URL (packages/underload/harness/src/server/config.ts, the
 * `mergeSettings` credential rule). A foreign base URL would therefore need an
 * explicit key, which this UI never sends.
 */
export const readHarnessModels = (): Promise<string[]> => listProviderModels({});

/** The key-free provider defaults this deployment advertises. */
export const readHarnessConfig = (): Promise<HarnessGlobalConfig> => getGlobalConfig();

// ---------------------------------------------------------------------------
// The session roster (agents) and the system prompt
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// THE ENTRY AGENT — the member this conversation routes to
// ---------------------------------------------------------------------------

// WHAT "entry" IS (RANK MODEL, 2026-11-18): every session has exactly ONE entry
// agent — the member an unfocused submit opens a conversation for, the member the
// default conversation is seeded from, and the member a session refuses to detach
// (`SessionAgentBinding.deletable` is false for it, and the write 409s). It is a
// ROUTING fact, NOT an authority fact: it holds whatever letter the roster's
// `ranks` map gives it, and a roster may hold any number of Rank A members. So
// this resolver asks the contract where the entry is instead of guessing from
// rank, from roster position, or from a hard-coded name.
//
// WHY THE DEFINITION READ (and not the roster): `GET /sessions/{id}/agents` states
// each member's `rank`, `origin` and `deletable`, but NO row says "I am the entry"
// — `api-reads.ts` `sessionAgentRowsOf` maps `[...definition.agents]` in
// DECLARATION order, so `agents[0]` is the entry only when the definition omits
// `entry` (the documented default), and `deletable: false` also fits a member that
// merely owns a conversation. The frozen definition IS the authority: it carries
// `entry` as a stated string, and it is what `PATCH …{agent_models}` addresses
// (its keys must name a member of the frozen definition plus anything bound since).
// The harness's own browser client resolves a session's entry the same way —
// `frontend/main.ts:7752` `agentEntryOf = entryOf(instance.frozen ?? instance.descriptor)`.
//
// The id is cached per session: the definition is frozen at creation, so it
// cannot move while this page lives, and every model/instruction write needs it —
// AND so does the answer fold (`isAnswerSection` / ./harness-stream.ts), which keys
// on this identity rather than on a rank letter.
const entryCache = new Map<string, string>();

/**
 * The id of the conversation's ENTRY agent (frozen-definition read, cached).
 *
 * The fallback (`agents[0]`) is the contract's own documented default for a
 * definition that omits `entry` (../shared/harness-api.ts `HarnessCard.entry`:
 * "an omitted `entry` is the first name of `agents`"), not a promotion of the
 * first roster member to an authority it was never given.
 */
export const entryAgentId = async (sessionId: string): Promise<string> => {
    const cached = entryCache.get(sessionId);
    if (cached !== undefined) return cached;

    const definition = await getSessionDefinition(sessionId);
    const declared = definition.entry;
    // WHITESPACE IS NOT AN IDENTITY (R88): the harness's own browser accessor tests
    // the declared entry with `entry.trim().length > 0`
    // (packages/underload/harness/src/frontend/contract.ts:189-195 `entryOf`), so a
    // definition stating `entry: '   '` means "omitted — use the first declared
    // agent" THERE. A bare `declared.length > 0` here read the same row as a stated
    // entry, so the two accessors resolved DIFFERENT members for one session (and
    // the answer fold compares this id against `TurnSection.agent`, so a
    // whitespace id would silently exclude the entry's own prose). The VALUE stays
    // untrimmed, exactly like `entryOf` returns it verbatim: the projector's
    // `DisplayProjectContext.entry` carries the same untrimmed string the
    // definition states, so trimming the value would move the identity test.
    const entry = typeof declared === 'string' && declared.trim().length > 0 ? declared : definition.agents[0];

    // Same rule for the fallback row: a definition that declares an empty name has
    // no entry at all, and an empty id can never match a section's agent.
    if (entry === undefined || entry.trim().length === 0) throw new Error('This conversation has no agent to configure.');
    entryCache.set(sessionId, entry);

    return entry;
};

/** Forget a session's cached entry-agent identity (delete). */
export const forgetHarnessSession = (sessionId: string): void => {
    entryCache.delete(sessionId);
};

/**
 * The conversation's own system prompt ('' = the preset's shipped instruction).
 *
 * The prompt lives on the ENTRY agent (the member the user actually talks to),
 * so the roster row read here is only the PROVENANCE read — it is matched by the
 * id `entryAgentId` resolved, never by `rank` (two members can share a letter) and
 * never by position. `roster.agents[0]` stays the fallback for a roster that no
 * longer names the frozen entry (a definition whose entry was bound away), exactly
 * as the pre-rank code fell back to the first member.
 */
export const readHarnessSystemPrompt = async (sessionId: string): Promise<string> => {
    const entryId = await entryAgentId(sessionId);
    const roster = await listSessionAgents(sessionId);
    const member = roster.agents.find((agent) => agent.agent_id === entryId) ?? roster.agents[0];

    if (member === undefined) return '';
    // An un-overridden member runs the trusted catalogue/harness prompt, which is
    // not this chat's editable text; reporting it as the draft would let a plain
    // Enter overwrite the shipped prompt with a copy of itself.
    if (member.has_instruction_override !== true) return '';

    const text = await getSessionAgentInstruction(sessionId, member.agent_id);

    return typeof text.instruction === 'string' ? text.instruction : '';
};

/**
 * Set the conversation's system prompt.
 *
 * `PATCH .../agents/{id}` with `instruction: null` restores the shipped prompt;
 * a busy conversation answers 409, which the caller surfaces as a notice
 * (decision 5).
 */
export const writeHarnessSystemPrompt = (
    sessionId: string,
    instruction: string | null
): Promise<unknown> =>
    entryAgentId(sessionId).then((agentId) => updateSessionAgent(sessionId, agentId, { instruction }));

/** The global (trusted) agent catalogue. */
export const readHarnessAgents = (): Promise<HarnessGlobalAgent[]> =>
    collectPage<HarnessGlobalAgent>(
        ({ limit }) => listAgents({ limit }),
        (cursor) => listAgents({ limit: HARNESS_PAGE_SIZE, cursor })
    );

/** The conversation's own agent roster. */
export const readHarnessSessionAgents = (sessionId: string): Promise<HarnessSessionAgent[]> =>
    listSessionAgents(sessionId).then((body) => body.agents);

/** Bind a catalogue agent into the conversation (the online `chat.agent.set`). */
export const addHarnessSessionAgent = (
    sessionId: string,
    name: string,
    model?: string
): Promise<HarnessSessionAgent> =>
    createSessionAgent(sessionId, {
        name,
        ...(model === undefined || model.length === 0 ? {} : { model })
    });

// ---------------------------------------------------------------------------
// The hidden preload source (T2): one session-plugin setting
// ---------------------------------------------------------------------------
//
// WHERE THE ONLINE VALUE LIVES: not in the transcript and not in a bespoke route.
// The `chat-preload` server plugin (packages/underload/chat server side) declares
// exactly one setting, `source_id`, and the session-scoped plugin settings route
// reads/writes it:
//
//     GET   /v1/harness/sessions/{id}/plugins/chat-preload
//     PATCH /v1/harness/sessions/{id}/plugins/chat-preload  { settings: { source_id } }
//
// The settings write is WRITE-ANYTIME (no idle window) and durable before the
// answer, so a set can land while a reply streams without a 409. The SERVER
// resolves the stored id live on every turn and injects the hidden prefix; the
// browser never sends the injected rows and never reads the source's transcript
// for an online send (that would be the double-injection defect).
//
// NO WIRE TYPES ARE DECLARED HERE. `getSessionPlugin`/`updateSessionPluginSettings`
// already answer the generated `PluginSummary`; the row type is derived from the
// function signature below, exactly like every other projection in this file.
// `values` is `{ [key: string]: unknown }` on the contract, so the reader
// narrows the ONE key it owns instead of casting the whole row.

/** The server plugin id that owns the hidden preload source (contract name). */
export const HARNESS_PRELOAD_PLUGIN_ID = 'chat-preload';

/** The plugin's ONE setting: the id of the conversation used as the source. */
export const HARNESS_PRELOAD_SOURCE_SETTING = 'source_id';

/** The row shape the session-plugin route answers (derived, never re-declared). */
type HarnessSessionPluginRow = Awaited<ReturnType<typeof getSessionPlugin>>;

/**
 * The session's stored preload source id ('' = none).
 *
 * A non-string value is treated as "none": the setting is declared as a string,
 * but an older/hand-written stored document must not make the badge print
 * `[object Object]`. The value is TRIMMED because an id is an identity; a
 * whitespace-only stored id means "no source" (the same rule `entryAgentId`
 * applies to a stated entry).
 *
 * Throws the harness contract's own sentence when the server does not ship the
 * plugin (404 `Unknown plugin "chat-preload" ...`), which the caller classifies
 * as the explicit unsupported state — see plugins/preload.ts.
 */
export const readHarnessPreloadSource = async (sessionId: string): Promise<string> => {
    const row: HarnessSessionPluginRow = await getSessionPlugin(
        sessionId,
        HARNESS_PRELOAD_PLUGIN_ID
    );
    const value = row.values[HARNESS_PRELOAD_SOURCE_SETTING];

    return typeof value === 'string' ? value.trim() : '';
};

/**
 * Store `sourceId` as the session's preload source.
 *
 * `sourceId` is sent verbatim (the caller already trimmed and validated it); the
 * server validates that the key is one the plugin declares and normalizes the
 * type. A rejection (unknown session/plugin, a refused value) propagates as the
 * contract's `Error` so the caller can classify or surface it.
 */
export const writeHarnessPreloadSource = async (sessionId: string, sourceId: string): Promise<void> => {
    await updateSessionPluginSettings(sessionId, HARNESS_PRELOAD_PLUGIN_ID, {
        [HARNESS_PRELOAD_SOURCE_SETTING]: sourceId
    });
};

/**
 * Reset the session's preload source to the plugin's declared default.
 *
 * `{ source_id: null }` is the contract's "clear this override" form (an omitted
 * key would be "no change"), and it is deliberately NOT a read-then-write: a
 * clear must work even when the stored source no longer exists.
 */
export const clearHarnessPreloadSource = async (sessionId: string): Promise<void> => {
    await updateSessionPluginSettings(sessionId, HARNESS_PRELOAD_PLUGIN_ID, {
        [HARNESS_PRELOAD_SOURCE_SETTING]: null
    });
};


// ---------------------------------------------------------------------------
// Tools: the read-only catalogue plus this conversation's coded tools
// ---------------------------------------------------------------------------

/** The host's tool catalogue (read-only over HTTP: the browser may EXECUTE, never define, a shipped tool). */
export const readHarnessToolCatalogue = (): Promise<HarnessGlobalTool[]> =>
    collectPage<HarnessGlobalTool>(
        ({ limit }) => listTools({ limit }),
        (cursor) => listTools({ limit: HARNESS_PAGE_SIZE, cursor })
    );

/** The coded tools registered on THIS conversation. */
export const readHarnessSessionTools = (sessionId: string): Promise<HarnessSessionTool[]> =>
    collectPage<HarnessSessionTool>(
        ({ limit }) => listSessionTools(sessionId, { limit }),
        (cursor) => listSessionTools(sessionId, { limit: HARNESS_PAGE_SIZE, cursor })
    );

/**
 * Register (or replace) one coded tool on THIS conversation.
 *
 * `tags` is REQUIRED by the contract (`POST /sessions/{id}/tools`), which is the
 * one field the UI's tool definition has no equivalent of; 'chat-assistant' is
 * the fixed tag this package registers under, so a later revision can list
 * exactly the tools it created. Registration is COMPILE-CHECKED and never runs
 * the tool.
 */
export const putHarnessSessionTool = (
    sessionId: string,
    tool: { name: string; description: string; source: string; replace?: boolean }
): Promise<unknown> =>
    createSessionTool(sessionId, {
        name: tool.name,
        description: tool.description,
        tags: [HARNESS_SESSION_TOOL_TAG],
        ...(tool.source.length === 0 ? {} : { module_text: tool.source }),
        ...(tool.replace === undefined ? {} : { replace: tool.replace })
    });

/** The same tool, patched in place (name is the key, so it never changes). */
export const patchHarnessSessionTool = (
    sessionId: string,
    name: string,
    tool: { description?: string; source?: string }
): Promise<unknown> =>
    updateSessionTool(sessionId, name, {
        ...(tool.description === undefined ? {} : { description: tool.description }),
        ...(tool.source === undefined ? {} : { module_text: tool.source })
    });

/** Remove one coded tool from this conversation. */
export const deleteHarnessSessionTool = (sessionId: string, name: string): Promise<unknown> =>
    deleteSessionTool(sessionId, name);

/** The tag every tool this UI registers carries (see `putHarnessSessionTool`). */
export const HARNESS_SESSION_TOOL_TAG = 'chat-assistant';

// ---------------------------------------------------------------------------
// Transcript rewrite (the message editor's write path)
// ---------------------------------------------------------------------------

/**
 * Replace one thread's whole transcript, with the optimistic-lock revision.
 *
 * The old gateway answered the whole-history PUT with the canonical record;
 * the harness answers with a RECEIPT (what it accepted and at which revision),
 * because the stream is the update plane. The caller therefore re-reads the
 * record — the shape the plugin graph already expects (`store.replace` returns a
 * record), so no plugin had to change for this.
 */
export const writeHarnessTranscript = (
    sessionId: string,
    threadId: string,
    messages: readonly ChatMessage[],
    ifRevision?: number
): Promise<unknown> =>
    putTranscriptDocument(sessionId, threadId, transcriptFromMessages(messages), ifRevision);

/** The transcript document's current revision (the `if_revision` guard's input). */
export const readHarnessTranscriptRevision = async (sessionId: string, threadId: string): Promise<number | undefined> => {
    const page = await listTranscriptMessages(sessionId, threadId, { limit: HARNESS_PAGE_SIZE });

    return page.revision;
};
