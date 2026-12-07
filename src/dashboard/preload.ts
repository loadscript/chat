// The hidden preload source (T2): storage, message vocabulary and the ONE
// injection rule. NO React, NO JSX, NO fetch, no plugin API.
//
// WHAT A PRELOAD IS: every conversation may name ONE other conversation as its
// source. The source contributes its LEADING system prompt plus every included,
// nonblank visible message, at FULL visibility, as a hidden prefix of the
// target's next model request. Neither transcript is ever modified (the injected
// rows are not persisted), the binding is LIVE (the source is resolved again on
// every send/regeneration, so edits show up immediately) and it is ONE LEVEL
// (the source's own preload is never expanded, so A->B and B->A cannot recurse).
//
// WHERE THE BINDING LIVES:
//   OFFLINE  this browser's localStorage, under `chat-assistant:preload-sources`.
//            That map is the AUTHORITY for the local transport: a send resolves it
//            synchronously and reads the source through the pinned local store.
//   ONLINE   the server's session-plugin setting (`chat-preload` / `source_id`),
//            read/written through the harness client (api/harness.ts wrappers).
//            The local `online` map below is only an IMMEDIATE UI CACHE (the badge
//            paints before the server read lands); the server value always wins
//            whenever it is available.
//
// WHY A PURE MODULE (and not only the plugin): `plugins/source.ts` must be able to
// resolve the offline binding and build the block without `chat.preload` being
// registered at all — the standalone source-plugin tests and any variant
// composition without the preload plugin stay legal. `plugins/preload.ts` owns the
// commands and the observable state on top of the same functions.
//
// STORAGE SHAPE (versioned, both transports in one document so a mode switch never
// rewrites the other map):
//
//     { "version": 1, "online": { targetId: sourceId }, "offline": { ... } }
//
// Reads DEGRADE (corrupt JSON, a future version, a malformed entry -> that entry
// is dropped, never a crash) while writes THROW — the same discipline as
// api/offline.ts, so a locked-down profile surfaces a failed save instead of
// pretending the binding persisted.
import type { ChatMessage } from '../api/conversation';
import type { ChatMode } from './contract';

/** The versioned local document key (contract-fixed). */
export const PRELOAD_SOURCES_STORAGE_KEY = 'chat-assistant:preload-sources';

/** The document version this module writes and the only one it reads. */
export const PRELOAD_STORAGE_VERSION = 1;

/** targetId -> sourceId for ONE transport namespace. */
export type PreloadSourceMap = Record<string, string>;

/** The whole persisted document, both namespaces normalised to plain maps. */
export type PreloadSourcesSnapshot = {
    version: typeof PRELOAD_STORAGE_VERSION;
    online: PreloadSourceMap;
    offline: PreloadSourceMap;
};

// ——— User-facing failures ————————————————————————————————————————————————————————
// Exported so a test asserts the EXACT sentence and the UI can reuse the text in
// its own explanation. Every one is a full, actionable sentence: the banner is the
// only place a refusal is shown (a rejected command must never look like a crash).

/** A target/source pair that names the same conversation. */
export const PRELOAD_SELF_MESSAGE = 'A conversation cannot use itself as its preload source.';

/** `chat.preload.set` with a blank source id (clear is the explicit gesture). */
export const PRELOAD_SOURCE_REQUIRED_MESSAGE = 'Choose a conversation to use as the preload source.';

/**
 * The bound source cannot be resolved (deleted here or on another device, or a
 * malformed id). Used by `chat.preload.set` AND by the offline send/regenerate
 * abort: the turn is NOT sent and the composer/transcripts are untouched.
 */
export const PRELOAD_SOURCE_MISSING_MESSAGE =
    "The conversation selected as this chat's preload is not available. Choose another source or clear the preload.";

/** The active conversation or the mode moved between arm/read and commit. */
export const PRELOAD_STALE_TARGET_MESSAGE =
    'The open conversation changed, so the preload was not applied. Choose the preload again from the conversation you want to change.';

/** Two preload mutations overlapped. */
export const PRELOAD_BUSY_MESSAGE =
    'Another preload change is still in progress. Wait for it to finish and try again.';

/** A reply is streaming in this namespace; its context snapshot is already fixed. */
export const PRELOAD_SENDING_MESSAGE =
    'A reply is still in flight in this conversation, so its preload cannot change yet.';

/** The online server does not ship the `chat-preload` plugin (older deployment). */
export const PRELOAD_UNSUPPORTED_MESSAGE =
    'This server does not provide the chat-preload plugin, so online conversations cannot store a preload. Clear the field or switch to offline mode.';

/** Arm on the null/new-chat surface (no record exists to bind). */
export const PRELOAD_ARM_NO_SESSION_MESSAGE =
    'Open a conversation before choosing a preload source.';

/** The local write failed (quota, locked-down profile). */
export const PRELOAD_STORAGE_FAILED_MESSAGE =
    'The preload source could not be saved in this browser, so it was not applied. Free some storage or use another browser profile.';

/**
 * The durable server write is in flight and cannot be aborted. Controls show this
 * instead of a Cancel that would be a lie; the selection finishes server-side and
 * the state reconciles when it settles.
 */
export const PRELOAD_APPLYING_MESSAGE =
    'Applying the preload source. The server write cannot be canceled, and sending is paused until it finishes.';


// ——— The injection rule ——————————————————————————————————————————————————————————

/** Frozen empty block: a turn with no preload allocates nothing. */
const NO_BLOCK: readonly ChatMessage[] = Object.freeze([]);

export const emptyPreloadBlock = (): readonly ChatMessage[] => NO_BLOCK;

/**
 * What one resolved source contributes: its LEADING system prompt(s) plus every
 * included, nonblank visible message, in transcript order.
 *
 * RULES (each one is a decision, not an accident):
 *   - the LEADING run of system rows is the source's "system prompt": it is copied
 *     first, so it travels as real system instructions rather than a pseudo-user
 *     turn;
 *   - a system row that appears LATER is ordinary visible history — it was an
 *     instruction to the source's own model — so it is copied in transcript order
 *     like every other row (dropping it would silently lose visible context);
 *   - `included: false` rows are context-tree state, not messages the source's
 *     model ever saw: omitted;
 *   - a whitespace-only body is never a provider message: omitted;
 *   - each row is COPIED to `{ role, content }`. Attachments and per-message model
 *     attribution are storage metadata: the offline transport drops them anyway,
 *     and the preload must never make the target's request look like it owned the
 *     source's files.
 *
 * The result is frozen because the same block is passed to a provider request and
 * nothing downstream may mutate it.
 */
export const preloadBlockOf = (messages: readonly ChatMessage[]): readonly ChatMessage[] => {
    const block: ChatMessage[] = [];
    let leading = true;

    for (const message of messages) {
        if (leading && message.role === 'system') {
            if (message.included !== false && message.content.trim().length > 0) {
                block.push(Object.freeze({ role: 'system', content: message.content }));
            }
            // A BLANK leading system row does not end the leading run: the prompt
            // is the first nonblank system row(s), and the run ends at the first
            // non-system row either way.
            continue;
        }
        leading = false;
        if (message.included === false) continue;
        if (message.content.trim().length === 0) continue;
        block.push(Object.freeze({ role: message.role, content: message.content }));
    }

    return block.length === 0 ? NO_BLOCK : Object.freeze(block);
};

/**
 * Insert the source block AFTER the target's own leading prompt material and
 * BEFORE its visible history/current turn — the exact position the target's own
 * system prompt occupies, so the source's system prompt is a real system
 * instruction rather than a pseudo-user turn.
 *
 * TWO SHAPES OF "LEADING PROMPT" (the caller knows which one it built):
 *   - `prefixLength > 0` — the target opened with an AGENT BLOCK (its system prompt
 *     plus its example turns, `agentPrefixMessages`) or a draft system prompt. That
 *     block is ONE authored unit that REPLACES the chat's own system turn
 *     (src/agents/index.ts:156-174), so the source block goes after the WHOLE unit;
 *     splitting it would turn the agent's examples into a reply to the source.
 *   - `prefixLength === 0` — no agent/prompt block: the target's persisted leading
 *     system message(s) are already inside `messages`, so the block goes after the
 *     leading run of `system` rows and before the first visible turn.
 *
 *     [target leading system...] [source block] [target history] [new user turn]
 *
 * A blank block returns a shallow copy (the caller hands the array to a provider
 * payload; `history` is reused for persistence elsewhere and must not be aliased).
 */
export const withChatPreload = (
    messages: readonly ChatMessage[],
    block: readonly ChatMessage[],
    prefixLength = 0
): ChatMessage[] => {
    if (block.length === 0) return [...messages];
    let index = Math.max(0, Math.min(prefixLength, messages.length));
    // With no authored prefix, walk the persisted leading SYSTEM run. A middle
    // system row is a later instruction to the target's own model, never a prefix.
    while (
        prefixLength === 0 &&
        index < messages.length &&
        messages[index].role === 'system'
    ) {
        index += 1;
    }

    return [...messages.slice(0, index), ...block, ...messages.slice(index)];
};

// ——— Local persistence ———————————————————————————————————————————————————————————

const emptySnapshot = (): PreloadSourcesSnapshot => ({
    version: PRELOAD_STORAGE_VERSION,
    online: {},
    offline: {}
});

/** Keep only string -> nonblank-string entries (an id is an identity). */
const normaliseMap = (value: unknown): PreloadSourceMap => {
    const map: PreloadSourceMap = {};
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return map;
    for (const [targetId, sourceId] of Object.entries(value as Record<string, unknown>)) {
        const target = targetId.trim();
        if (target.length === 0 || typeof sourceId !== 'string') continue;
        const source = sourceId.trim();
        // A blank value is "no binding", never a binding to "".
        if (source.length === 0) continue;
        map[target] = source;
    }
    return map;
};

/**
 * The persisted document, normalised. Any unreadable value (no storage, corrupt
 * JSON, a future version) degrades to the empty snapshot rather than failing a
 * flow: a missing badge is recoverable, a throwing dashboard is not.
 */
export const readPreloadSources = (): PreloadSourcesSnapshot => {
    try {
        const raw = window.localStorage.getItem(PRELOAD_SOURCES_STORAGE_KEY);
        if (raw === null || raw.length === 0) return emptySnapshot();
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return emptySnapshot();
        }
        const document = parsed as Record<string, unknown>;
        // An unknown version is not guessed at: a later document shape may mean
        // something different by the same keys, so this build reads nothing.
        if (document.version !== PRELOAD_STORAGE_VERSION) return emptySnapshot();

        return {
            version: PRELOAD_STORAGE_VERSION,
            online: normaliseMap(document.online),
            offline: normaliseMap(document.offline)
        };
    } catch {
        return emptySnapshot();
    }
};

/** The mode's own map, as a frozen target -> `{ sourceId }` record for the feed. */
export const preloadBindingsOf = (
    mode: ChatMode
): Readonly<Record<string, { sourceId: string }>> => {
    const map = readPreloadSources()[mode === 'offline' ? 'offline' : 'online'];
    const bindings: Record<string, { sourceId: string }> = {};
    for (const [targetId, sourceId] of Object.entries(map)) {
        bindings[targetId] = Object.freeze({ sourceId });
    }

    return Object.freeze(bindings);
};

/** One target's bound source id ('' = none), for the mode's namespace. */
export const preloadSourceFor = (mode: ChatMode, targetId: string): string =>
    readPreloadSources()[mode === 'offline' ? 'offline' : 'online'][targetId] ?? '';

// ——— Change notification ————————————————————————————————————————————————————————
// The preload plugin keeps its OWN namespace-scoped binding maps (the online one
// is server-authoritative and must not depend on a localStorage read). This
// notification is how an EXTERNAL write — today only the sessions plugin's delete
// cleanup — reaches those maps without importing a plugin. The plugin's own
// commits are applied directly, so a `write`/`clear` notification is informational
// and only `forget` changes its state.
export type PreloadSourceChange =
    | { kind: 'write'; mode: ChatMode; targetId: string; sourceId: string }
    | { kind: 'clear'; mode: ChatMode; targetId: string }
    | { kind: 'forget'; mode: ChatMode; removedId: string };

type PreloadSourceListener = (change: PreloadSourceChange) => void;
const listeners = new Set<PreloadSourceListener>();

/** Subscribe to every binding-document write; returns an idempotent unsubscribe. */
export const subscribePreloadSources = (listener: PreloadSourceListener): (() => void) => {
    listeners.add(listener);

    return () => {
        listeners.delete(listener);
    };
};

const notifyPreloadSources = (change: PreloadSourceChange): void => {
    // Snapshot first: a listener may unsubscribe during the pass.
    for (const listener of [...listeners]) listener(change);
};

const writePreloadSources = (snapshot: PreloadSourcesSnapshot, change: PreloadSourceChange): void => {
    // THROWS on purpose (quota/locked-down storage): the caller surfaces the
    // failure rather than claiming a binding that will not survive a reload.
    window.localStorage.setItem(PRELOAD_SOURCES_STORAGE_KEY, JSON.stringify(snapshot));
    notifyPreloadSources(change);
};

/**
 * Bind `sourceId` as `targetId`'s preload in ONE namespace.
 *
 * Throws when the write cannot land (see the header). A blank `sourceId` clears
 * instead, so callers may pass a normalised user value without a second branch.
 */
export const writePreloadSource = (mode: ChatMode, targetId: string, sourceId: string): void => {
    const snapshot = readPreloadSources();
    const map = snapshot[mode === 'offline' ? 'offline' : 'online'];
    const target = targetId.trim();
    const source = sourceId.trim();
    if (target.length === 0) return;
    if (source.length === 0) delete map[target];
    else map[target] = source;
    writePreloadSources(
        snapshot,
        source.length === 0
            ? { kind: 'clear', mode, targetId: target }
            : { kind: 'write', mode, targetId: target, sourceId: source }
    );
};

/** Remove `targetId`'s binding in ONE namespace (no-op when it had none). */
export const clearPreloadSource = (mode: ChatMode, targetId: string): void => {
    const snapshot = readPreloadSources();
    const map = snapshot[mode === 'offline' ? 'offline' : 'online'];
    const target = targetId.trim();
    if (target.length === 0 || map[target] === undefined) return;
    delete map[target];
    writePreloadSources(snapshot, { kind: 'clear', mode, targetId: target });
};

/**
 * Cache-only mirror of ONE namespace's whole map (the ONLINE cache).
 *
 * NEVER the authority and never a source of published state: the plugin applies a
 * server response to its in-memory map FIRST and calls this afterwards, swallowing
 * any storage failure. Replacing the whole map (rather than one key) is what keeps
 * the cache from resurrecting a target the server no longer holds.
 */
export const cachePreloadBindingMap = (
    mode: ChatMode,
    entries: Readonly<Record<string, string>>
): void => {
    const snapshot = readPreloadSources();
    snapshot[mode === 'offline' ? 'offline' : 'online'] = { ...entries };
    // No notification: this is a mirror of state the caller already published, and
    // notifying would re-enter the publisher that owns this write.
    window.localStorage.setItem(PRELOAD_SOURCES_STORAGE_KEY, JSON.stringify(snapshot));
};

/**
 * Deletion cleanup: forget a conversation that no longer exists in `mode`'s
 * namespace, in BOTH directions — it cannot keep a preload (target) and it cannot
 * serve as one (source).
 *
 * BEST-EFFORT: a delete that already landed must not fail because localStorage is
 * full, so a write failure is swallowed here (the stale binding then fails the
 * next send with the explicit missing-source sentence, which is exactly the
 * online orphaning case the server reports for references it cannot see).
 */
export const forgetPreloadBindings = (mode: ChatMode, removedId: string): void => {
    const id = removedId.trim();
    if (id.length === 0) return;
    const snapshot = readPreloadSources();
    const map = snapshot[mode === 'offline' ? 'offline' : 'online'];
    let changed = false;

    if (map[id] !== undefined) {
        delete map[id];
        changed = true;
    }
    for (const [targetId, sourceId] of Object.entries(map)) {
        if (sourceId !== id) continue;
        delete map[targetId];
        changed = true;
    }
    if (!changed) return;
    // The in-memory cleanup must happen even when the durable/cache write fails:
    // the record is gone, so the next render must not resurrect its badge. The
    // notification therefore carries the forget REGARDLESS of the storage outcome.
    try {
        writePreloadSources(snapshot, { kind: 'forget', mode, removedId: id });
    } catch {
        // See the doc comment: cleanup is best-effort, but the notification below
        // still reaches the owning plugin's in-memory maps.
        notifyPreloadSources({ kind: 'forget', mode, removedId: id });
    }
};
