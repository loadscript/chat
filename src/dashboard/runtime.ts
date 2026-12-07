// CONVERSATION-KEYED CHAT RUNTIME (R3): the authoritative state of every
// conversation surface, plus the runs and locks that belong to it.
//
// WHY THIS MODULE EXISTS
// The shipped graph kept ONE set of in-flight cells (`chat.pending`,
// `chat.streaming`, `chat.regeneratingIndex`, `chat.status`, global `inflight` in
// plugins/source.ts) and ONE composer draft/attachment list. That works only
// while one conversation is alive at a time: switching chats while a reply
// streams discarded the live buffers (plugins/core.ts's `onSessionChange`), a
// background completion could paint or clear the newly opened chat, and every
// send/regenerate/save lock was global, so a second conversation could never run.
// R3 makes every surface independent by keying that state here.
//
// THE TWO AXES OF A KEY
//   namespace  the storage/transport mode ('online' | 'offline'). The offline
//              provider base is NOT part of it: both modes keep one storage
//              namespace each, and a provider-base edit is handled by the run's
//              own pinned client plus the settings plugin's cancel rule. A
//              namespace switch must never release into, or paint, another
//              namespace.
//   surface    a STABLE surface identity, not just the active session id:
//              `session:<id>` for an open conversation and `new:<n>` for one
//              particular new-chat gesture. A singleton `new` key would make two
//              "New chat" gestures share a draft and a run; minting a key per
//              gesture is what keeps them independent. The key migrates to
//              `session:<id>` when the gesture creates an addressable record, so
//              a queued/running turn keeps its buffers and its draft under the id
//              the sidebar can select.
//
// THE PROJECTION SEAM
// The keyed entries are authoritative; the `chat.*` cells are the ACTIVE
// surface's projection (plugins/core.ts subscribes to this store and writes the
// active entry into the cells). Components keep reading cells, so no view needs
// to know about keys. Background runs write their own entry only; when the user
// switches back, the core projects the entry again and the live buffers, draft,
// attachments, error and status reappear exactly where they were.
//
// RUNS AND LOCKS
// A run is created by `beginRun(key, ...)`; one run per key (a second send or
// regeneration in the SAME conversation is still refused), any number of runs
// across keys. `cancelRun` only aborts the run it is handed, which is how Stop
// on B cannot touch A and Stop on an idle surface no-ops. Phases (`sending`,
// `saving`, `loading`) are refcounted PER KEY: `chat.status` is projected from
// the active key only, and a save in A does not gate an operation in B.
//
// SELECTION INTENTS
// Navigation commands take `beginSelection()` and settle only while
// `selectionCurrent(token)` holds. A slow select/create/delete/prompt-create can
// therefore never override a newer selection, which is the selection-race fix
// listed in the brief.
//
// NO REACT, NO JSX, NO DOM, NO fetch. The only host dependency is the
// `releasePreview` callback (object-URL revocation), injected by the core so this
// module stays testable in isolation.
import type {
    ChatDraftAttachment,
    ChatMode,
    ChatPendingTurn,
    ChatPhase,
    ChatStatus
} from './contract';

// ——— Key vocabulary ——————————————————————————————————————————————————————————

/** One storage/transport namespace. Today exactly the two assistant modes. */
export type ChatNamespace = ChatMode;

/**
 * A stable surface identity:
 *   `session:<id>`  an addressable conversation;
 *   `new:<n>`       one particular new-chat gesture (monotonic, per dashboard).
 */
export type ChatSurface = string;

/** The full conversation key, e.g. `online\u0000session:conv-1`. */
export type ChatRuntimeKey = string;

/** Separator that cannot appear in a namespace/surface pair by construction. */
const KEY_SEPARATOR = '\u0000';

/** Mint a key from its two axes (exported so callers need no format knowledge). */
export const chatRuntimeKey = (namespace: ChatNamespace, surface: ChatSurface): ChatRuntimeKey =>
    `${namespace}${KEY_SEPARATOR}${surface}`;

/** `session:<id>` for an addressable conversation. */
export const sessionSurface = (sessionId: string): ChatSurface => `session:${sessionId}`;

/** True when a surface is a new-chat gesture rather than an addressable session. */
export const isNewSurface = (surface: ChatSurface): boolean => surface.startsWith('new:');

// ——— Run vocabulary ——————————————————————————————————————————————————————————

export type ChatRunKind = 'send' | 'regenerate';

/**
 * A run's terminal state. 'active' while it streams; the settle replaces it with
 * one of the three outcomes. Cancel marks the run `cancelled` immediately (so the
 * settle takes the cancel branch) but keeps it `active` until it actually
 * unwinds; that is why both fields exist.
 */
export type ChatRunTerminal = 'active' | 'completed' | 'cancelled' | 'failed';

export type ChatRun = {
    /** Monotonic request id, unique for the dashboard's lifetime. */
    requestId: string;
    kind: ChatRunKind;
    /** The conversation key this run owns. Migrated with the surface. */
    key: ChatRuntimeKey;
    /** Storage surface at start (`session:<id>` or `new:<n>`). */
    surface: ChatSurface;
    /** Addressable conversation id at start, null for a brand-new chat. */
    sessionId: string | null;
    /** Pinned transport/mode/base; a later switch never retargets this run. */
    mode: ChatMode;
    providerBase: string;
    controller: AbortController | null;
    cancelled: boolean;
    terminal: ChatRunTerminal;
};

export type ChatRunInput = {
    requestId: string;
    kind: ChatRunKind;
    sessionId: string | null;
    mode: ChatMode;
    providerBase: string;
    controller: AbortController | null;
};

// ——— Keyed state ——————————————————————————————————————————————————————————————

/** Refcounted busy phases; `status` is derived from these. */
export type ChatRuntimePhases = { sending: number; saving: number; loading: number };

/**
 * One conversation's mutable state. Every field that used to be a single global
 * cell lives here; the transcript deliberately does NOT (the record stays the
 * canonical history, re-read on selection).
 */
export type ChatRuntimeEntry = {
    draft: string;
    attachments: readonly ChatDraftAttachment[];
    pending: ChatPendingTurn | null;
    streaming: string;
    regeneratingIndex: number | null;
    error: string;
    systemDraft: string;
    editingSystem: boolean;
    phases: ChatRuntimePhases;
    run: ChatRun | null;
};

/** Immutable view of one entry + its derived status, handed to the projection. */
export type ChatRuntimeSnapshot = Readonly<ChatRuntimeEntry> & {
    key: ChatRuntimeKey;
    namespace: ChatNamespace;
    surface: ChatSurface;
    status: ChatStatus;
};

export type ChatRuntimePatch = Partial<
    Pick<
        ChatRuntimeEntry,
        | 'draft'
        | 'attachments'
        | 'pending'
        | 'streaming'
        | 'regeneratingIndex'
        | 'error'
        | 'systemDraft'
        | 'editingSystem'
    >
>;

/** Host hooks the runtime needs; `releasePreview` revokes one object URL. */
export type ChatRuntimeOptions = {
    /** Release one attachment object URL (api: attachments.releaseAttachmentPreview). */
    releasePreview?: (url: string) => void;
};

export type ChatRuntime = {
    // ——— active axes ———
    namespace(): ChatNamespace;
    surface(): ChatSurface;
    activeKey(): ChatRuntimeKey;
    /** `session:<id>` for an addressable id (format helper). */
    sessionSurface: typeof sessionSurface;
    keyFor(namespace: ChatNamespace, surface: ChatSurface): ChatRuntimeKey;
    /** Mint a fresh `new:<n>` surface WITHOUT activating it. */
    mintSurface(): ChatSurface;

    // ——— switching ———
    /** Point the runtime at one namespace/surface pair. */
    activate(namespace: ChatNamespace, surface: ChatSurface): ChatRuntimeKey;
    /** Mint a new surface in the ACTIVE namespace and activate it. */
    beginNewSurface(): ChatRuntimeKey;
    /**
     * Move the active `new:<n>` entry to `session:<id>` (same namespace), or
     * activate the session surface when the current one is already a session.
     * Everything (draft, attachments, pending, streaming, error, status, run)
     * moves with it, so a first send never loses its buffers when the record id
     * becomes known.
     */
    adoptSession(sessionId: string): ChatRuntimeKey;
    /** Move one surface entry onto another under the active namespace. */
    migrateSurface(from: ChatSurface, to: ChatSurface): ChatRuntimeKey;
    /** Move composer text + staged attachments (used by a namespace switch). */
    transferComposer(fromKey: ChatRuntimeKey, toKey: ChatRuntimeKey): void;

    // ——— entries ———
    /** Follow migration aliases, then read the entry (created lazily). */
    entry(key?: ChatRuntimeKey): ChatRuntimeEntry;
    /** Follow aliases, then read without creating; undefined when unknown. */
    peek(key?: ChatRuntimeKey): ChatRuntimeEntry | undefined;
    snapshot(key?: ChatRuntimeKey): ChatRuntimeSnapshot;
    statusOf(key?: ChatRuntimeKey): ChatStatus;
    isActive(key: ChatRuntimeKey): boolean;
    /** Apply one patch to a key's entry and notify its subscribers. */
    patch(key: ChatRuntimeKey, patch: ChatRuntimePatch): void;

    // ——— composer state ———
    setDraft(key: ChatRuntimeKey, value: string): void;
    setAttachments(key: ChatRuntimeKey, value: readonly ChatDraftAttachment[]): void;
    setSystemDraft(key: ChatRuntimeKey, value: string): void;
    setEditingSystem(key: ChatRuntimeKey, value: boolean): void;
    setError(key: ChatRuntimeKey, value: string): void;

    // ——— phases / locks ———
    beginPhase(key: ChatRuntimeKey, phase: ChatPhase): void;
    endPhase(key: ChatRuntimeKey, phase: ChatPhase): void;
    isBusy(key: ChatRuntimeKey, phase: ChatPhase): boolean;

    // ——— runs ———
    /** Start the key's one run; null when a run already owns that conversation. */
    beginRun(key: ChatRuntimeKey, input: ChatRunInput): ChatRun | null;
    /** The key's live run (null when idle). */
    run(key?: ChatRuntimeKey): ChatRun | null;
    /**
     * Any run addressed to one conversation id IN ONE NAMESPACE (used by the
     * delete/clear/preload guards). B6: the same id may be tracked in both
     * namespaces (same-string dual ownership is supported), so a run in the
     * other transport's namespace must never block this one. Defaults to the
     * active namespace.
     */
    runForSession(sessionId: string, namespace?: ChatNamespace): ChatRun | null;
    /** How many runs are live across all surfaces (run-token-safe releases). */
    runCount(): number;
    /** Every live run, for teardown (each transport gets its abort). */
    allRuns(): readonly ChatRun[];
    /**
     * The newest `new:<n>` surface in one namespace that still holds a live
     * composer draft or attachments. Used by the core to recover a failed first
     * send's input when its originating new-chat surface is no longer active (a
     * create that failed before any record id existed has no sidebar row).
     */
    recoverySurface(namespace?: ChatNamespace): ChatSurface | null;
    /** Attach a conversation id to a run after a first-send record was created. */
    addressRun(run: ChatRun, sessionId: string): void;
    /** Flag + abort only THIS run. False when it is not live/cancellable. */
    cancelRun(run: ChatRun): boolean;
    /**
     * Unwind a run exactly once. Clears the run and its live overlays on its own
     * entry; returns true only when the caller still owned the run.
     */
    finishRun(run: ChatRun, terminal: Exclude<ChatRunTerminal, 'active'>): boolean;

    // ——— selection intents ———
    /** Read the current navigation generation (no bump). */
    selectionEpoch(): number;
    /** Bump the navigation generation and return the new token. */
    beginSelection(): number;
    selectionCurrent(token: number): boolean;

    // ——— previews / teardown ———
    /**
     * Strip an object URL from every entry that references it. True when at
     * least one entry did, i.e. the URL was part of a live draft and may be
     * revoked. A URL already handed to a send snapshot is untouched.
     */
    detachPreview(url: string): boolean;
    /** Subscribe to keyed writes; the listener receives the resolved key. */
    subscribe(listener: (key: ChatRuntimeKey) => void): () => void;
    /** Drop one conversation's entry and revoke its staged preview URLs. */
    forgetKey(key: ChatRuntimeKey): void;
    /** Revoke every object URL still referenced by any entry. */
    dispose(): void;
};

/** Frozen empty attachment list, so an equal clear compares by identity. */
const NO_ATTACHMENTS: readonly ChatDraftAttachment[] = Object.freeze([]);

const emptyEntry = (): ChatRuntimeEntry => ({
    draft: '',
    attachments: NO_ATTACHMENTS,
    pending: null,
    streaming: '',
    regeneratingIndex: null,
    error: '',
    systemDraft: '',
    editingSystem: false,
    phases: { sending: 0, saving: 0, loading: 0 },
    run: null
});

/** The strongest live phase, exactly the contract's status precedence. */
const statusOfPhases = (phases: ChatRuntimePhases): ChatStatus => {
    if (phases.sending > 0) return 'sending';
    if (phases.saving > 0) return 'saving';
    if (phases.loading > 0) return 'loading';
    return 'idle';
};

/**
 * Build one dashboard's keyed runtime. The factory is deliberately plain: no
 * timers, no microtasks, no framework state, so a unit test can drive it
 * synchronously and the core plugin can own its single instance.
 */
export function createChatRuntime(options: ChatRuntimeOptions = {}): ChatRuntime {
    const releasePreview = options.releasePreview ?? (() => undefined);

    // ——— active axes ———
    let activeNamespace: ChatNamespace = 'online';
    let activeSurface: ChatSurface = 'new:0';
    let surfaceSequence = 0;

    // Namespace -> the last surface the runtime was placed on. Kept per namespace
    // so a namespace switch necessarily leaves the other namespace's surface; the
    // core always activates a freshly minted surface on a switch.
    const namespaceSurfaces = new Map<ChatNamespace, ChatSurface>();

    // Resolved key -> entry. Migration moves an entry and records an alias, so a
    // component that captured `new:1` before the record id landed still reaches
    // the migrated entry without knowing the new key.
    const entries = new Map<ChatRuntimeKey, ChatRuntimeEntry>();
    const aliases = new Map<ChatRuntimeKey, ChatRuntimeKey>();
    const listeners = new Set<(key: ChatRuntimeKey) => void>();

    let selection = 0;

    const keyFor = (namespace: ChatNamespace, surface: ChatSurface): ChatRuntimeKey =>
        chatRuntimeKey(namespace, surface);

    /** Follow migration aliases transitively (cycles are impossible by design). */
    const resolveKey = (key: ChatRuntimeKey): ChatRuntimeKey => {
        let current = key;
        const seen = new Set<ChatRuntimeKey>();
        while (true) {
            const next = aliases.get(current);
            if (next === undefined || seen.has(next)) return current;
            seen.add(current);
            current = next;
        }
    };

    const currentKey = (): ChatRuntimeKey => keyFor(activeNamespace, activeSurface);

    const keyParts = (key: ChatRuntimeKey): { namespace: ChatNamespace; surface: ChatSurface } => {
        const separator = key.indexOf(KEY_SEPARATOR);
        if (separator < 0) return { namespace: activeNamespace, surface: key };
        return {
            namespace: key.slice(0, separator) as ChatNamespace,
            surface: key.slice(separator + 1)
        };
    };

    const ensure = (key: ChatRuntimeKey): ChatRuntimeEntry => {
        const resolved = resolveKey(key);
        const existing = entries.get(resolved);
        if (existing !== undefined) return existing;
        const created = emptyEntry();
        entries.set(resolved, created);
        return created;
    };

    const notify = (key: ChatRuntimeKey): void => {
        const resolved = resolveKey(key);
        // Snapshot first: a listener may unsubscribe during the pass.
        for (const listener of [...listeners]) listener(resolved);
    };

    const snapshotOf = (key: ChatRuntimeKey): ChatRuntimeSnapshot => {
        const resolved = resolveKey(key);
        const entry = ensure(resolved);
        const parts = keyParts(resolved);
        return Object.freeze({
            key: resolved,
            namespace: parts.namespace,
            surface: parts.surface,
            draft: entry.draft,
            attachments: entry.attachments,
            pending: entry.pending,
            streaming: entry.streaming,
            regeneratingIndex: entry.regeneratingIndex,
            error: entry.error,
            systemDraft: entry.systemDraft,
            editingSystem: entry.editingSystem,
            phases: Object.freeze({ ...entry.phases }),
            run: entry.run,
            status: statusOfPhases(entry.phases)
        });
    };

    const patch = (key: ChatRuntimeKey, next: ChatRuntimePatch): void => {
        const resolved = resolveKey(key);
        const entry = ensure(resolved);
        let changed = false;
        for (const field of Object.keys(next) as (keyof ChatRuntimePatch)[]) {
            const value = next[field];
            if (value === undefined) continue;
            if (entry[field] === value) continue;
            // TypeScript cannot narrow a union write from a `keyof` loop; each
            // field's value is exactly its declared type (the patch type says so).
            (entry as unknown as Record<string, unknown>)[field] = value;
            changed = true;
        }
        if (changed) notify(resolved);
    };

    const beginPhase = (key: ChatRuntimeKey, phase: ChatPhase): void => {
        const resolved = resolveKey(key);
        const entry = ensure(resolved);
        entry.phases[phase] += 1;
        notify(resolved);
    };

    const endPhase = (key: ChatRuntimeKey, phase: ChatPhase): void => {
        const resolved = resolveKey(key);
        const entry = entries.get(resolved);
        if (entry === undefined || entry.phases[phase] <= 0) return;
        entry.phases[phase] -= 1;
        notify(resolved);
    };

    const beginRun = (key: ChatRuntimeKey, input: ChatRunInput): ChatRun | null => {
        const resolved = resolveKey(key);
        const entry = ensure(resolved);
        // ONE generation per conversation remains forbidden: the same key cannot
        // host two runs, while other keys are unaffected.
        if (entry.run !== null) return null;
        const parts = keyParts(resolved);
        const run: ChatRun = {
            requestId: input.requestId,
            kind: input.kind,
            key: resolved,
            surface: parts.surface,
            sessionId: input.sessionId,
            mode: input.mode,
            providerBase: input.providerBase,
            controller: input.controller,
            cancelled: false,
            terminal: 'active'
        };
        entry.run = run;
        entry.phases.sending += 1;
        notify(resolved);
        return run;
    };

    const finishRun = (
        run: ChatRun,
        terminal: Exclude<ChatRunTerminal, 'active'>
    ): boolean => {
        const resolved = resolveKey(run.key);
        const entry = entries.get(resolved);
        if (entry === undefined || entry.run !== run) return false;
        entry.run = null;
        entry.phases.sending = Math.max(0, entry.phases.sending - 1);
        // The live overlays belong to this run alone. Clearing them here means a
        // background settle can never leave its bubbles pinned to its key.
        entry.pending = null;
        entry.streaming = '';
        entry.regeneratingIndex = null;
        run.terminal = terminal;
        run.key = resolved;
        notify(resolved);
        return true;
    };

    const runForSession = (
        sessionId: string,
        namespace: ChatNamespace = activeNamespace
    ): ChatRun | null => {
        // The ENTRY key names the namespace a run was started in (a run never
        // changes namespace; its mode is pinned at beginRun). Matching on the key
        // rather than on `run.mode` keeps this true even if a future flow ever
        // addresses a run across the axis deliberately.
        for (const [key, entry] of entries) {
            if (entry.run === null || entry.run.sessionId !== sessionId) continue;
            if (keyParts(key).namespace !== namespace) continue;
            return entry.run;
        }
        return null;
    };

    const recoverySurface = (
        namespace: ChatNamespace = activeNamespace
    ): ChatSurface | null => {
        let bestSurface: ChatSurface | null = null;
        let bestSequence = -1;
        for (const key of entries.keys()) {
            const parts = keyParts(key);
            if (parts.namespace !== namespace || !isNewSurface(parts.surface)) continue;
            const entry = entries.get(key);
            if (entry === undefined) continue;
            if (entry.draft.length === 0 && entry.attachments.length === 0) continue;
            const sequence = Number(parts.surface.slice('new:'.length));
            if (!Number.isFinite(sequence) || sequence <= bestSequence) continue;
            bestSurface = parts.surface;
            bestSequence = sequence;
        }
        return bestSurface;
    };

    const migrateSurface = (from: ChatSurface, to: ChatSurface): ChatRuntimeKey => {
        const fromKey = keyFor(activeNamespace, from);
        const toKey = keyFor(activeNamespace, to);
        if (fromKey === toKey) return toKey;
        const source = entries.get(fromKey);
        if (source !== undefined) {
            // Migration targets a freshly created record, so its entry is empty by
            // construction; overwriting is the honest move (the old surface WAS the
            // new-chat gesture that just became this record).
            entries.set(toKey, source);
            entries.delete(fromKey);
            if (source.run !== null) {
                source.run.key = toKey;
                source.run.surface = to;
            }
        }
        aliases.set(fromKey, toKey);
        if (namespaceSurfaces.get(activeNamespace) === from) {
            namespaceSurfaces.set(activeNamespace, to);
        }
        if (activeSurface === from) activeSurface = to;
        notify(toKey);
        return toKey;
    };

    return {
        namespace: () => activeNamespace,
        surface: () => activeSurface,
        activeKey: currentKey,
        sessionSurface,
        keyFor,
        mintSurface: () => {
            surfaceSequence += 1;
            return `new:${surfaceSequence}`;
        },

        activate: (namespace, surface) => {
            activeNamespace = namespace;
            activeSurface = surface;
            namespaceSurfaces.set(namespace, surface);
            return currentKey();
        },
        beginNewSurface: () => {
            surfaceSequence += 1;
            activeSurface = `new:${surfaceSequence}`;
            namespaceSurfaces.set(activeNamespace, activeSurface);
            return currentKey();
        },
        adoptSession: (sessionId) => {
            const target = sessionSurface(sessionId);
            if (activeSurface === target) return currentKey();
            if (isNewSurface(activeSurface)) return migrateSurface(activeSurface, target);
            activeSurface = target;
            namespaceSurfaces.set(activeNamespace, target);
            return currentKey();
        },
        migrateSurface,
        transferComposer: (fromKey, toKey) => {
            const from = entries.get(resolveKey(fromKey));
            const to = ensure(toKey);
            if (from === undefined || from === to) return;
            to.draft = from.draft;
            to.attachments = from.attachments;
            to.systemDraft = from.systemDraft;
            to.editingSystem = from.editingSystem;
            to.error = from.error;
            from.draft = '';
            from.attachments = NO_ATTACHMENTS;
            from.systemDraft = '';
            from.editingSystem = false;
            from.error = '';
            notify(resolveKey(fromKey));
            notify(resolveKey(toKey));
        },

        entry: (key = currentKey()) => ensure(key),
        peek: (key = currentKey()) => entries.get(resolveKey(key)),
        snapshot: (key = currentKey()) => snapshotOf(key),
        statusOf: (key = currentKey()) => statusOfPhases(ensure(key).phases),
        isActive: (key) => resolveKey(key) === currentKey(),
        patch,

        setDraft: (key, value) => patch(key, { draft: value }),
        setAttachments: (key, value) => patch(key, { attachments: value }),
        setSystemDraft: (key, value) => patch(key, { systemDraft: value }),
        setEditingSystem: (key, value) => patch(key, { editingSystem: value }),
        setError: (key, value) => patch(key, { error: value }),

        beginPhase,
        endPhase,
        isBusy: (key, phase) => {
            const entry = entries.get(resolveKey(key));
            return entry !== undefined && entry.phases[phase] > 0;
        },

        beginRun,
        run: (key = currentKey()) => entries.get(resolveKey(key))?.run ?? null,
        runForSession,
        runCount: () => {
            let count = 0;
            for (const entry of entries.values()) if (entry.run !== null) count += 1;
            return count;
        },
        allRuns: () => {
            const runs: ChatRun[] = [];
            for (const entry of entries.values()) if (entry.run !== null) runs.push(entry.run);
            return runs;
        },
        recoverySurface,
        addressRun: (run, sessionId) => {
            run.sessionId = sessionId;
        },
        cancelRun: (run) => {
            if (run.terminal !== 'active' || run.cancelled) return false;
            // Flag first: the settle must recognise the abort as a user stop even
            // when the provider rejection wins the race.
            run.cancelled = true;
            try {
                run.controller?.abort();
            } catch {
                // A transport without abort support still resolves; the flag keeps
                // the settle on the cancel branch.
            }
            return true;
        },
        finishRun,

        selectionEpoch: () => selection,
        beginSelection: () => {
            selection += 1;
            return selection;
        },
        selectionCurrent: (token) => token === selection,

        detachPreview: (url) => {
            let found = false;
            for (const [key, entry] of entries) {
                if (!entry.attachments.some((draft) => draft.previewUrl === url)) continue;
                found = true;
                entry.attachments = Object.freeze(
                    entry.attachments.map((draft) => {
                        if (draft.previewUrl !== url) return draft;
                        // Keep the record and its bytes; only the UI-only preview
                        // goes, so a chip falls back to its safe data URL.
                        const { previewUrl: _preview, ...rest } = draft;
                        return rest;
                    })
                );
                notify(key);
            }
            return found;
        },
        subscribe: (listener) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        forgetKey: (key) => {
            const resolved = resolveKey(key);
            const entry = entries.get(resolved);
            if (entry === undefined) return;
            for (const draft of entry.attachments) {
                if (draft.previewUrl !== undefined) releasePreview(draft.previewUrl);
            }
            entries.delete(resolved);
            // Drop every alias whose RESOLVED terminal is the deleted conversation
            // (alias chains can be longer than one link after a failed first turn
            // and a retry), so a stale captured key cannot resurrect an entry for a
            // deleted record through an intermediate alias.
            for (const alias of [...aliases.keys()]) {
                if (resolveKey(alias) === resolved) aliases.delete(alias);
            }
            notify(resolved);
        },
        dispose: () => {
            const urls = new Set<string>();
            for (const entry of entries.values()) {
                for (const draft of entry.attachments) {
                    if (draft.previewUrl !== undefined) urls.add(draft.previewUrl);
                }
            }
            entries.clear();
            aliases.clear();
            listeners.clear();
            for (const url of urls) releasePreview(url);
        }
    };
}
