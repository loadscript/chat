// The UI-side conversation model — the shape the WHOLE workstation speaks.
//
// WHY THIS MODULE EXISTS: before the rebuild this vocabulary lived in
// `api/chat-assistant.ts`, which was also the REST client for the old
// `/v1/chat-assistant/conversation` gateway API. That API is gone (R1: the
// package now hosts its own `@underload/harness` server, and the UI talks
// same-origin to `/v1/harness`), but the record/summary/message shapes the
// dashboard is built on are NOT gone — they are the transport-neutral view
// model every plugin, component and BOTH transports speak:
//
//   - offline mode  -> the durable browser-local store (api/offline.ts), whose
//                      semantics are unchanged (R3), and
//   - online mode   -> the harness session mapping (api/harness.ts +
//                      dashboard/services/conversations.ts).
//
// Keeping the vocabulary separate from either transport is what lets the plugin
// graph (cells, commands, events) stay exactly as it was while the wire beneath
// it is replaced.
//
// WIRE vs VIEW MODEL: the harness wire is snake_case (`SessionSummary`,
// `TurnSummary`, `HarnessMessage`); `ConversationRecord`/`ConversationSummary`
// below are the camelCase view model the UI renders. The projection lives in
// api/harness.ts — never in a plugin or component — so the surface code has one
// shape to know.

/**
 * One USER attachment, in the EXACT seven-field shape the harness wire accepts
 * and returns (`SubmitTaskRequest.attachments` / `HarnessMessage.attachments`).
 *
 * `data` is canonical RAW base64 (no `data:` prefix, no whitespace). This type is
 * the single owner for both directions: it is assigned to `submitTask` (so a
 * missing/extra field is a typecheck error) and projected out of transcript rows
 * by api/harness.ts.
 *
 * Deliberately NO UI-only fields (`previewUrl`, transient `reading` state): those
 * live on `ChatDraftAttachment` in ../dashboard/contract.ts and must never reach
 * the wire or persisted history.
 */
export type ChatAttachment = {
    /** Stable, unique within one turn. */
    id: string;
    kind: 'image' | 'video' | 'audio' | 'pdf' | 'file';
    /** The exact marker inserted in the prompt, e.g. `[Image 1]`. */
    marker: string;
    /** Plain file name only (no path, no URL). */
    name: string;
    /** Lowercase MIME type without parameters. */
    mime: string;
    /** DECODED byte length of `data`. */
    size: number;
    /** Raw canonical base64 bytes. */
    data: string;
};

/**
 * Structural guard for transcript rows and the offline store. It checks only the
 * SHAPE (the server owns full validation); a malformed attachment is dropped
 * rather than allowed to become a chip whose `data` is not a string.
 */
export const isChatAttachment = (value: unknown): value is ChatAttachment => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const candidate = value as Record<string, unknown>;

    if (typeof candidate.id !== 'string' || candidate.id.length === 0) return false;
    if (
        candidate.kind !== 'image' &&
        candidate.kind !== 'video' &&
        candidate.kind !== 'audio' &&
        candidate.kind !== 'pdf' &&
        candidate.kind !== 'file'
    ) {
        return false;
    }
    if (typeof candidate.marker !== 'string' || candidate.marker.length === 0) return false;
    if (typeof candidate.name !== 'string' || candidate.name.length === 0) return false;
    if (typeof candidate.mime !== 'string' || candidate.mime.length === 0) return false;
    if (typeof candidate.size !== 'number' || !Number.isFinite(candidate.size) || candidate.size < 1) return false;
    if (typeof candidate.data !== 'string' || candidate.data.length === 0) return false;

    return true;
};

/** Detached copy of one validated record (exactly the seven wire fields). */
export const copyChatAttachment = (attachment: ChatAttachment): ChatAttachment => ({
    id: attachment.id,
    kind: attachment.kind,
    marker: attachment.marker,
    name: attachment.name,
    mime: attachment.mime,
    size: attachment.size,
    data: attachment.data
});

// The only roles the UI stores and renders. The harness transcript also carries
// `tool` entries; a tool-less chat preset produces none, and api/harness.ts
// drops any that appear (the surface has no renderer for a tool result row).
//
// `model` is the storage-only per-message attribution: the UI records which
// provider model produced an assistant turn so the turn caption can name it. It
// is a CLIENT-side field — the harness attributes models per turn section
// (`TurnSection.model` on `GET .../turns/{id}/display`), not per transcript
// entry, so online records leave it unset (see MISSING-FEATURES.md).
//
// `attachments` is USER-only (the harness message contract puts it on the user
// variant): the composer's marker text stays the model-facing prompt, while the
// records travel beside it so both transports and history rewrites can render
// chips without ever parsing base64 out of the text.
//
// `included: false` marks a DURABLE PLACEHOLDER row: a turn the user added to
// manipulate the context tree but has not typed into yet. Only the literal
// `false` is meaningful (it is the harness's own exclusion convention — absent
// means included), so normal rows never carry the key and `included: true` is
// never written by either transport. Editing a blank placeholder to real text
// drops the flag; editing an already-excluded nonblank row keeps it.
export type ChatMessage = {
    role: 'system' | 'user' | 'assistant';
    content: string;
    model?: string;
    attachments?: ChatAttachment[];
    included?: boolean;
};

/**
 * True when a row must not reach the model: an explicit `included: false`
 * OR a blank body (the safety net — an empty provider message is never valid,
 * whichever transport persisted it). This is the ONE predicate the offline
 * history builder and `isUnstartedTranscript` share, so a blank placeholder
 * cannot leak into a provider request or suppress an agent prefix.
 */
export const isExcludedChatMessage = (message: ChatMessage): boolean =>
    message.included === false || message.content.trim().length === 0;

/**
 * The role a newly added TRANSCRIPT turn takes, scanning BACKWARD over the
 * conversational rows: skipping `system` rows, a `user` turn is followed by
 * `assistant` and an `assistant` turn by `user`; an empty or system-only
 * transcript starts with `user`. Both the `chat.message.add` command and the
 * transcript's `+` control label use this single rule, so one click can never
 * disagree with the row it appends. Blank placeholder rows count as rows here:
 * a blank user placeholder still makes the next turn an assistant one.
 */
export const nextChatRole = (messages: readonly ChatMessage[]): 'user' | 'assistant' => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const role = messages[index]?.role;
        if (role === 'system') continue;

        return role === 'user' ? 'assistant' : 'user';
    }

    return 'user';
};

// 'pending'  -> a turn is still in flight (the R14 poller follows it; OFFLINE only),
// 'complete' -> settled with no error,
// 'error'    -> the transport reported a failure.
// The online projection maps the harness session status onto this vocabulary:
// `running` -> 'pending', `error` -> 'error', `idle` -> 'complete'
// (api/harness.ts `statusFromSession`).
export type ConversationStatus = 'pending' | 'complete' | 'error';

// One full conversation: the sidebar row's fields plus the message list and the
// aggregate token counters.
export type ConversationRecord = {
    conversationId: string;
    title: string;
    /**
     * The conversation's LAST-USED (current) provider model — a lifecycle fact,
     * NOT a locked choice and NOT the frozen definition's default.
     *
     * Online it is the live entry-agent model (`SessionSummary.model`, "the model
     * the entry agent runs now"): a normal send PATCHes it in the pre-submit
     * handshake (services/provider.ts), and a successful regenerate with another
     * model records the pick afterwards through the SAME metadata PATCH
     * (plugins/source.ts -> `setHarnessConversationModel`; api/regenerate.ts is a
     * one-shot preview that never writes the session). Online `replace` is
     * transcript-only and never moves this field.
     * Offline it is the model the last successful create/append/replace recorded.
     *
     * It is also the reuse seam for a host such as comfy-dashboard: a conversation
     * with no pick of its own can adopt this value, while selecting a conversation
     * does NOT have to adopt it (the global remembered-model rule in
     * plugins/sessions.ts owns that policy). A blank value is the offline default
     * of a record that has not carried a model yet, never an error.
     */
    model: string;
    status: ConversationStatus;
    messageCount: number;
    messages: ChatMessage[];
    createdAt: string;
    updatedAt: string;
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
    };
    error?: string;
};

// Body of a create/append request. `message` is the single-turn shorthand,
// `messages` the explicit history (the fork flow). Online (harness) a create
// carries only `model` + a client-derived `title`: the harness mints its own
// conversation from the model's output, so a seeded history has no route
// (MISSING-FEATURES.md: transcript seeding, parity issue 0005).
export type ConversationPostRequest = {
    message?: string;
    messages?: ChatMessage[];
    model?: string;
    systemPrompt?: string;
    status?: 'pending' | 'complete';
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
    };
};

// Identifier-only answer of a create/append (the canonical record is read back
// separately — that IS the documented protocol of both transports).
export type ConversationPostResponse = {
    conversationId: string;
};

// Body of a whole-history replacement. Online this becomes the PER-THREAD
// transcript document PUT (`PUT /sessions/{id}/threads/{tid}/transcript`, with a
// `title` PATCH alongside it); offline it stays the local record rewrite.
// `model`, when nonblank, is recorded by the OFFLINE implementation as the
// conversation's last-used model (a local record field). ONLINE the field is
// IGNORED: the online last-used model is entry-agent metadata written through
// `setHarnessConversationModel`, never through this projected document (N-T6).
export type ConversationPutRequest = {
    messages: ChatMessage[];
    model?: string;
    title?: string;
    status?: 'pending' | 'complete';
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
    };
};

export type ConversationGetResponse = {
    conversationId: string;
    conversation: ConversationRecord;
};

// Compact sidebar row (message bodies deliberately excluded, so restoring the
// history stays cheap on both transports). `model` keeps the record's meaning:
// the conversation's LAST-USED/current model (see ConversationRecord.model), so
// a list read is enough for a host to reuse it without opening the transcript.
export type ConversationSummary = Pick<
    ConversationRecord,
    'conversationId' | 'title' | 'model' | 'status' | 'messageCount' | 'createdAt' | 'updatedAt'
>;

export type ConversationListResponse = {
    conversations: ConversationSummary[];
};

export type ConversationDeleteResponse = {
    conversationId: string;
};

// ---------------------------------------------------------------------------
// Tracked conversation ids (THIS browser's own sidebar scope)
// ---------------------------------------------------------------------------
//
// The sidebar lists only the conversations this browser created: every id
// returned by a successful create is cached here, and a list read is scoped to
// that cache. The old gateway API accepted the filter on the server
// (`GET ...?ids=a,b`); the harness contract has no id filter on `GET /sessions`
// (spec 0005), so api/harness.ts pages the collection and applies the SAME
// filter client-side. Observable behaviour is unchanged: a chat another browser
// created never appears here, and ids the server no longer holds are pruned.
export const TRACKED_CONVERSATIONS_KEY = 'chat-assistant:tracked-conversations';

// Read the cached ids. Corrupt/absent storage degrades to an empty cache (the
// sidebar then restores nothing) instead of throwing; non-string entries and
// duplicates are dropped so a hand-edited cache cannot break the query.
export const readTrackedConversationIds = (): string[] => {
    try {
        const raw = window.localStorage.getItem(TRACKED_CONVERSATIONS_KEY);
        if (!raw) return [];
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const ids: string[] = [];
        for (const candidate of parsed) {
            if (typeof candidate === 'string' && candidate.length > 0 && !ids.includes(candidate)) {
                ids.push(candidate);
            }
        }
        return ids;
    } catch {
        return [];
    }
};

// Persist the cached ids. Best-effort like the other browser caches: a
// locked-down storage keeps the session working, it only loses the restore.
export const storeTrackedConversationIds = (ids: string[]): string[] => {
    const unique: string[] = [];
    for (const id of ids) {
        if (typeof id === 'string' && id.length > 0 && !unique.includes(id)) unique.push(id);
    }
    try {
        window.localStorage.setItem(TRACKED_CONVERSATIONS_KEY, JSON.stringify(unique));
    } catch {
        // Best-effort: the in-memory list still drives the current session.
    }
    return unique;
};

// Track ONE id (called after a successful creation) and return the new cache.
// Re-tracking an existing id is a no-op, so repeated sends on a restored
// conversation never duplicate it.
export const trackConversationId = (conversationId: string): string[] =>
    storeTrackedConversationIds([...readTrackedConversationIds(), conversationId]);

// Stop tracking one id (after a successful DELETE, and for ids the server no
// longer returns) so the cache never accumulates dead entries.
export const untrackConversationId = (conversationId: string): string[] =>
    storeTrackedConversationIds(readTrackedConversationIds().filter((id) => id !== conversationId));

// ---------------------------------------------------------------------------
// Transport-aware ownership of the shared tracked-id list (R3 correctness)
// ---------------------------------------------------------------------------
//
// WHY OWNERSHIP IS STORED SEPARATELY: before this split the cache was one shared
// array and every online `list()` pruned from it. After an offline first turn
// materialized an addressable record, switching to ONLINE pruned that offline id
// (the harness server has never heard of it), which made the offline sidebar
// destination disappear. The shared array is now the compatibility UNION (raw
// `readTrackedConversationIds` and existing browser data keep working), while
// this sidecar records which transport owns each id:
//
//   online  - ids created/observed through the harness transport;
//   offline - ids with a durable record in the browser-local conversation map.
//
// MIGRATION CHOICE: a pre-split installation has no sidecar. On the first store
// construction the legacy union is partitioned by EVIDENCE: an id with a local
// record is offline, every other id is online. The partition is persisted and
// then reconciled (not re-derived blindly) on later constructions, so a legacy
// id is never treated as authority to mix the namespaces. Ids with no sidecar
// entry at all (a hand-edited/legacy write) are classified the same way.
// The sidecar is advisory only for pruning; it is never allowed to hide an id
// that the shared union does not contain.
export type TrackedConversationNamespace = 'online' | 'offline';

export const TRACKED_CONVERSATION_NAMESPACES_KEY =
    'chat-assistant:tracked-conversations:namespaces';

export type TrackedConversationNamespaces = {
    version: 1;
    online: string[];
    offline: string[];
};

const normalizeTrackedIds = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    const ids: string[] = [];
    for (const candidate of value) {
        if (typeof candidate === 'string' && candidate.length > 0 && !ids.includes(candidate)) {
            ids.push(candidate);
        }
    }
    return ids;
};

/** Read the sidecar, or null when it is absent/corrupt (a legacy install). */
const readTrackedConversationNamespaces = (): TrackedConversationNamespaces | null => {
    try {
        const raw = window.localStorage.getItem(TRACKED_CONVERSATION_NAMESPACES_KEY);
        if (!raw) return null;
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null) return null;
        const candidate = parsed as Record<string, unknown>;
        if (candidate.version !== 1) return null;
        if (!Array.isArray(candidate.online) || !Array.isArray(candidate.offline)) return null;
        return {
            version: 1,
            online: normalizeTrackedIds(candidate.online),
            offline: normalizeTrackedIds(candidate.offline)
        };
    } catch {
        return null;
    }
};

const writeTrackedConversationNamespaces = (value: TrackedConversationNamespaces): void => {
    try {
        window.localStorage.setItem(
            TRACKED_CONVERSATION_NAMESPACES_KEY,
            JSON.stringify(value)
        );
    } catch {
        // Best-effort, like the shared cache itself: the current session keeps
        // working and only the future prune scoping is lost.
    }
};

const sameTrackedIds = (left: readonly string[], right: readonly string[]): boolean =>
    left.length === right.length && left.every((id, index) => id === right[index]);

/**
 * Settle the namespace split against the CURRENT shared union and local store.
 *
 * Idempotent. It is intentionally called whenever a conversation store is built:
 * a store is the only place that knows a transport namespace, and re-running the
 * reconciliation keeps the sidecar honest after a legacy raw write or a storage
 * reset.
 *
 * NAMESPACE AUTHORITY: an id that already has an owner is STICKY. Neither the
 * absence of a local record nor the presence of one reclassifies an explicitly
 * owned id. This is load-bearing for cleanup: when an offline record vanishes,
 * the poller constructs a store and then calls `untrack`; reconciliation must
 * NOT move the offline id to online ownership in between, because that would
 * leave the id in the compatibility union after the offline untrack (the R14
 * regression). Same-id dual ownership is likewise preserved until one side
 * explicitly untracks it.
 *
 * Only UNOWNED ids are migrated, using the same legacy evidence as the initial
 * split: a current local record means offline, otherwise online.
 *
 * Rules:
 *   - ids removed from the shared union lose every owner;
 *   - existing/dual ownership is preserved verbatim (subset-filtered to the union);
 *   - every previously unowned shared id is classified once: local record =>
 *     offline, otherwise online.
 */
export const ensureTrackedConversationNamespaces = (
    hasLocalRecord: (conversationId: string) => boolean
): TrackedConversationNamespaces => {
    const shared = readTrackedConversationIds();
    const sharedSet = new Set(shared);
    const existing = readTrackedConversationNamespaces();
    const online = (existing?.online ?? []).filter((id) => sharedSet.has(id));
    const offline = (existing?.offline ?? []).filter((id) => sharedSet.has(id));
    const ownsLocal = (id: string): boolean => {
        try {
            return hasLocalRecord(id);
        } catch {
            return false;
        }
    };

    for (const id of shared) {
        // Explicit ownership wins; a vanished record must wait for the owning
        // transport's explicit untrack.
        if (online.includes(id) || offline.includes(id)) continue;
        if (ownsLocal(id)) offline.push(id);
        else online.push(id);
    }

    // The shared union is the compatibility list and owns the ordering; every
    // sidecar list is a subset of it in the same order.
    const next: TrackedConversationNamespaces = {
        version: 1,
        online: shared.filter((id) => online.includes(id)),
        offline: shared.filter((id) => offline.includes(id))
    };
    if (
        existing === null ||
        !sameTrackedIds(existing.online, next.online) ||
        !sameTrackedIds(existing.offline, next.offline)
    ) {
        writeTrackedConversationNamespaces(next);
    }
    return next;
};

/**
 * The ids one transport owns. Before a store has run the migration (a direct
 * caller in a unit test) the shared union is returned, preserving the legacy
 * read; production always constructs a store first and therefore always reads
 * the settled sidecar.
 */
export const readTrackedConversationIdsFor = (
    namespace: TrackedConversationNamespace
): string[] => {
    const owners = readTrackedConversationNamespaces();
    if (owners === null) return readTrackedConversationIds();
    return [...owners[namespace]];
};

/** Track one id for ONE transport, keeping the shared union as the superset. */
export const trackConversationIdFor = (
    namespace: TrackedConversationNamespace,
    conversationId: string
): string[] => {
    const owners = readTrackedConversationNamespaces() ?? {
        version: 1 as const,
        online: [],
        offline: []
    };
    const next: TrackedConversationNamespaces = {
        version: 1,
        online: [...owners.online],
        offline: [...owners.offline]
    };
    if (!next[namespace].includes(conversationId)) next[namespace].push(conversationId);
    const shared = readTrackedConversationIds();
    storeTrackedConversationIds(
        shared.includes(conversationId) ? shared : [...shared, conversationId]
    );
    writeTrackedConversationNamespaces(next);
    return [...next[namespace]];
};

/**
 * Stop tracking one id for ONE transport. The shared union drops the id only
 * when the OTHER transport does not also own it, so deleting an online
 * conversation cannot erase the same id's offline tracking (and vice versa).
 */
export const untrackConversationIdFor = (
    namespace: TrackedConversationNamespace,
    conversationId: string
): string[] => {
    const owners = readTrackedConversationNamespaces();
    const shared = readTrackedConversationIds();
    if (owners === null) {
        storeTrackedConversationIds(shared.filter((id) => id !== conversationId));
        return shared.filter((id) => id !== conversationId);
    }
    const next: TrackedConversationNamespaces = {
        version: 1,
        online: owners.online.filter((id) => namespace !== 'online' || id !== conversationId),
        offline: owners.offline.filter((id) => namespace !== 'offline' || id !== conversationId)
    };
    const other = namespace === 'online' ? next.offline : next.online;
    storeTrackedConversationIds(
        other.includes(conversationId)
            ? shared
            : shared.filter((id) => id !== conversationId)
    );
    writeTrackedConversationNamespaces(next);
    return [...next[namespace]];
};

// True when a conversation still needs polling: its turn is in flight. ONLINE
// this is now informational — the WebSocket stream (`api/harness-stream.ts`)
// tells the send flow when a turn settles, so the poller runs in OFFLINE mode
// only (plugins/source.ts) — and OFFLINE it is never true in practice, because
// the local store writes settled records.
export const isConversationPending = (status: ConversationStatus): boolean => status === 'pending';

// Polling cadence for an in-flight ('pending') conversation, kept for OFFLINE
// parity with the pre-rebuild UI.
export const CONVERSATION_POLL_INTERVAL_MS = 2000;

// ---------------------------------------------------------------------------
// Title derivation
// ---------------------------------------------------------------------------
//
// The rule BOTH the old gateway server and the offline store use: the first
// LINE (trimmed) of the first user turn, with NO length cap, and
// "New conversation" when nothing contributes a title.
//
// It lives here because ONLINE mode now needs it too: a harness session's title
// is supplied at creation (`POST /sessions {title}`) — the server never derives
// one from the transcript — so the client derives it from the first user turn
// before creating the session (decision: "create on first send with title
// derivation unchanged client-side"). The offline store keeps its own private
// copy (api/offline.ts `localTitleFromMessages`) so its behavior stays
// byte-identical to the pre-rebuild build (R3).
export const DEFAULT_CONVERSATION_TITLE = 'New conversation';

export const deriveConversationTitle = (messages: readonly ChatMessage[]): string => {
    // A blank user placeholder (an added-but-untyped turn) must not rename the
    // conversation, so the first user row CONTRIBUTING text wins.
    const firstUser = messages.find(
        (message) => message.role === 'user' && message.content.trim().length > 0
    );
    const firstLine = (firstUser?.content.trim().split('\n', 1)[0] ?? '').trim();

    return firstLine || DEFAULT_CONVERSATION_TITLE;
};
