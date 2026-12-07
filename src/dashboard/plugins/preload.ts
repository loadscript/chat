// Chat PRELOAD plugin (T2): the hidden conversation-as-preset binding.
//
// WHAT THIS OWNS (and nothing else):
//   1. the four commands — arm / cancel / set / clear — with every refusal and its
//      exact sentence (contract.ts documents the signatures);
//   2. the observable `ChatPreloadFeed` published as `chat.preloads`: the ACTIVE
//      transport's target -> source bindings, the armed target, the async
//      hydration/applying state and the online plugin availability. A SERVICE whose
//      value is a state-shaped handle, because every `chat.*` STATE id belongs to
//      the chat core (the same reason `chat.notices` publishes a feed);
//   3. hydration of the OPEN conversation's source id, so a fresh browser or
//      another device paints the badge without a reload: OFFLINE from the durable
//      local document, ONLINE from the server's `chat-preload` session-plugin
//      setting, VALIDATED against the source conversation's existence;
//   4. the one-attempt mutation lock (F1/F2): an attempt token, a published
//      reading/applying phase, immediate disarm+invalidate on a surface change, and
//      a Cancel that only aborts before the durable write.
//
// BINDING AUTHORITY (F3). The plugin owns a namespace-scoped IN-MEMORY map:
//   OFFLINE  seeded from the durable local document; every successful write updates
//            it only after localStorage accepted the row (a failed offline write
//            fails clearly and publishes nothing);
//   ONLINE   updated from the ACTUAL server reads/writes; the `online` map in
//            localStorage is only a best-effort warm-start cache. A quota/blocked
//            mirror therefore can never erase a server success or a fresh-browser
//            hydration badge, and a stale async result is dropped by the attempt /
//            hydration sequences before it can touch the map.
//
// WHAT THIS DELIBERATELY DOES NOT OWN:
//   - the offline injection. `plugins/source.ts` reads the offline binding through
//     ../preload at send/regenerate time, so a composition without THIS plugin is
//     still legal;
//   - the online injection. The server resolves `source_id` live on every turn; the
//     browser never sends the source's messages (see api/harness.ts).
//
// NO REACT, NO JSX, NO DOM.
import type { DashboardPlugin } from '@rightless/dashboards';
import {
    CHAT_CELLS_SERVICE,
    CHAT_EPOCH_SERVICE,
    CHAT_RUNTIME_SERVICE,
    CHAT_ERROR_EVENT,
    CHAT_PRELOAD_ARM_COMMAND,
    CHAT_PRELOAD_CANCEL_COMMAND,
    CHAT_PRELOAD_CLEAR_COMMAND,
    CHAT_PRELOAD_SERVICE,
    CHAT_PRELOAD_SET_COMMAND,
    PLUGIN_IDS,
    type ChatCells,
    type ChatEpoch,
    type ChatGuard,
    type ChatMode,
    type ChatPreloadClearInput,
    type ChatPreloadFeed,
    type ChatPreloadSetInput,
    type ChatPreloadState,
    type ChatPreloadSupport,
    type NoticeEvent
} from '../contract';
import {
    HARNESS_PRELOAD_PLUGIN_ID,
    clearHarnessPreloadSource,
    readHarnessPreloadSource,
    readHarnessSession,
    writeHarnessPreloadSource
} from '../../api/harness';
import {
    PRELOAD_ARM_NO_SESSION_MESSAGE,
    PRELOAD_BUSY_MESSAGE,
    PRELOAD_SELF_MESSAGE,
    PRELOAD_SENDING_MESSAGE,
    PRELOAD_SOURCE_MISSING_MESSAGE,
    PRELOAD_SOURCE_REQUIRED_MESSAGE,
    PRELOAD_STALE_TARGET_MESSAGE,
    PRELOAD_STORAGE_FAILED_MESSAGE,
    PRELOAD_UNSUPPORTED_MESSAGE,
    cachePreloadBindingMap,
    clearPreloadSource,
    readPreloadSources,
    subscribePreloadSources,
    writePreloadSource
} from '../preload';
import { namespaceStore, readableFailure } from './source';
import type { ChatRuntime } from '../runtime';
import { describeChatOptions, type ChatConfig, type ChatPluginOptions } from './options';

/**
 * The feed's local observable — structurally identical to the framework's cells
 * (`get` / `set` / `subscribe`, immutable writes, SameValueZero change detection)
 * exactly like `createNoticeFeed` (plugins/notices.ts:75-103). It lives here
 * because the preload snapshot is a different value and `notices.ts` is not this
 * plugin's to widen.
 */
export const createPreloadFeed = (initial: ChatPreloadState): ChatPreloadFeed => {
    let value = initial;
    const subscribers = new Set<() => void>();
    return {
        get: (): ChatPreloadState => value,
        set: (
            next: ChatPreloadState | ((previous: ChatPreloadState) => ChatPreloadState)
        ): void => {
            const resolved =
                typeof next === 'function'
                    ? (next as (previous: ChatPreloadState) => ChatPreloadState)(value)
                    : next;
            // Equal writes notify nobody. The plugin publishes fresh frozen
            // snapshots on discrete events (a selection, a command, a storage
            // write), so identity equality is the honest test here.
            if (resolved === value) return;
            value = resolved;
            // Snapshot first: a listener may unsubscribe during the pass.
            for (const subscriber of [...subscribers]) subscriber();
        },
        subscribe: (listener: () => void): (() => void) => {
            subscribers.add(listener);
            return () => {
                subscribers.delete(listener);
            };
        }
    };
};

/**
 * Does this failure prove the ONLINE server does not ship the plugin?
 *
 * The harness client flattens a 404 into the contract's own sentence
 * (`Unknown plugin "chat-preload" in session "..."` — the server's `missing()`
 * helper), so the sentence is the only evidence the browser receives: status
 * codes never reach the projection. Both halves are required, so an unrelated
 * "unknown plugin" for a different id cannot disable this feature.
 */
export const isUnsupportedPreloadFailure = (reason: unknown): boolean => {
    const message = readableFailure(reason).toLowerCase();

    return message.includes('unknown plugin') && message.includes(HARNESS_PRELOAD_PLUGIN_ID);
};

/**
 * Does this failure prove the SOURCE CONVERSATION is definitively gone?
 *
 * The harness answers an unknown session id with `Unknown session "<id>".` (the
 * server's `missing('session', ...)` helper), which is a 404 flattened to that
 * sentence. A transport/5xx failure must NOT match: clearing a valid binding
 * because the network blipped would silently lose the operator's selection.
 */
export const isMissingPreloadSourceFailure = (reason: unknown): boolean =>
    /unknown session/i.test(readableFailure(reason));

/** One in-flight set/clear. `phase` is what the feed publishes. */
type PreloadMutation = {
    /** The attempt token compared against `attemptSequence`. */
    token: number;
    kind: 'set' | 'clear';
    targetId: string;
    mode: ChatMode;
    phase: 'reading' | 'applying';
    /** Snapshot for the activity release (namespace-scoped, like every flow). */
    guard: ChatGuard;
    /** True once `activity.end('saving')` ran (or was skipped as stale). */
    released: boolean;
    /**
     * The banner text present when this attempt began. A success retires the
     * banner ONLY while it still carries this exact text AND the plugin authored
     * it — a refusal that arrived DURING the attempt (a competing busy refusal)
     * or a newer failure from another flow is never erased by this success.
     */
    banner: string;
};

export function createPreloadPlugin(options: ChatPluginOptions = {}): DashboardPlugin {
    const config: ChatConfig = describeChatOptions(options);

    return {
        id: PLUGIN_IDS.chatPreload,
        // The cells (including `chat.activeSessionId` / `chat.mode`), the epoch
        // guard and the busy tracker are the core's, and this setup reads them: the
        // edge is mandatory (`requires` makes those setup-time service reads
        // defined).
        requires: [PLUGIN_IDS.chatCore],
        setup(api) {
            const cells = api.getService<ChatCells>(CHAT_CELLS_SERVICE);
            const epoch = api.getService<ChatEpoch>(CHAT_EPOCH_SERVICE);
            const runtime = api.getService<ChatRuntime>(CHAT_RUNTIME_SERVICE);
            // Teardown flag: a write to a DETACHED cell throws 'disposed', so every
            // async settle re-checks it before touching one.
            let alive = true;

            // ——— binding authority (see the header) ————————————————————————————
            // Seeded from the durable/cache document ONCE per dashboard. From then
            // on only real server responses, successful offline writes and delete
            // cleanup may change it; localStorage is never read back for the feed.
            const stored = readPreloadSources();
            const bindingMaps: Record<ChatMode, Map<string, string>> = {
                online: new Map(Object.entries(stored.online)),
                offline: new Map(Object.entries(stored.offline))
            };

            const bindingsOf = (mode: ChatMode): Readonly<Record<string, { sourceId: string }>> => {
                const bindings: Record<string, { sourceId: string }> = {};
                for (const [targetId, sourceId] of bindingMaps[mode]) {
                    bindings[targetId] = Object.freeze({ sourceId });
                }

                return Object.freeze(bindings);
            };

            // ——— published state (all mutation goes through `publish`) ————————
            const initialMode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';
            let armedTargetId: string | null = null;
            // Offline is always supported; online starts unknown until a server
            // read/write answers (the UI must not claim support it has not seen).
            let support: ChatPreloadSupport = initialMode === 'offline' ? 'supported' : 'unknown';
            let hydratingTargetId: string | null = null;
            // The observed surface, so a change can disarm (and hydrate) without
            // depending on which command wrote the cell.
            let observedSessionId: string | null = cells.activeSessionId.get();
            let observedMode: ChatMode = initialMode;

            const feed = createPreloadFeed(
                Object.freeze({
                    bindings: bindingsOf(initialMode),
                    armedTargetId: null,
                    support,
                    hydratingTargetId: null,
                    applyingTargetId: null,
                    applyingPhase: 'idle'
                })
            );
            api.service<ChatPreloadFeed>(CHAT_PRELOAD_SERVICE, feed);

            /** Publish ONE frozen snapshot of the ACTIVE transport's bindings. */
            const publish = (): void => {
                if (!alive) return;
                const mode = modeNow();
                feed.set(
                    Object.freeze({
                        bindings: bindingsOf(mode),
                        armedTargetId,
                        support,
                        hydratingTargetId,
                        applyingTargetId: mutation?.targetId ?? null,
                        applyingPhase: mutation?.phase ?? 'idle'
                    })
                );
            };

            /**
             * The plugin's OWN last surfaced sentence. A later success retires the
             * banner ONLY while it still carries the text captured when that
             * attempt began AND the plugin authored it — so a newer failure from
             * another flow, or a busy refusal that arrived DURING the attempt, is
             * never erased by the attempt's success (R2c's rule,
             * plugins/sessions.ts:154-199).
             */
            let reportedError = '';

            /** Surface one refusal: the banner cell plus the event its mirror listens to. */
            const fail = (message: string): void => {
                if (!alive) return;
                reportedError = message;
                cells.error.set(message);
                api.emit(CHAT_ERROR_EVENT, { message } satisfies NoticeEvent);
            };

            /**
             * Retire THIS plugin's prior failure after a successful retry.
             *
             * `banner` is the error text observed when the successful attempt
             * started. Requiring it to still equal BOTH the current banner and the
             * plugin's own last sentence is what keeps the retry from clearing a
             * newer/unrelated banner (F4).
             */
            const clearOwnError = (banner: string): void => {
                if (!alive) return;
                if (banner === '' || reportedError !== banner) return;
                if (cells.error.get() === banner) cells.error.set('');
            };

            const modeNow = (): ChatMode => (cells.mode.get() === 'offline' ? 'offline' : 'online');

            /** Mirror the ONLINE map into its best-effort cache (never authoritative). */
            const mirrorOnlineCache = (): void => {
                try {
                    cachePreloadBindingMap(
                        'online',
                        Object.fromEntries(bindingMaps.online.entries())
                    );
                } catch {
                    // Cache-only write: the in-memory/server truth is unaffected.
                }
            };

            // ——— the attempt lock (F1/F2) ————————————————————————————————————————
            // `attemptSequence` is a monotonic validity token. Cancel (pre-write),
            // an active-conversation change and a mode change all bump it, so an
            // in-flight attempt aborts at its next check WITHOUT writing. Once the
            // durable write has started the token still matters for publishing, but
            // the write itself is not aborted (see `mutation.phase`).
            let attemptSequence = 0;
            let mutation: PreloadMutation | null = null;

            /** True while `token` is still the live attempt. */
            const attemptCurrent = (token: number): boolean =>
                mutation !== null && mutation.token === token && attemptSequence === token;

            /**
             * True while the attempt may still write: live token, unchanged
             * namespace/mode AND the epoch's surface pair (the same check every
             * long-running flow uses, plugins/core.ts CHAT_EPOCH_SERVICE).
             */
            const attemptWritable = (state: PreloadMutation): boolean =>
                alive &&
                attemptCurrent(state.token) &&
                modeNow() === state.mode &&
                cells.activeSessionId.get() === state.targetId &&
                epoch.surfaceCurrent(state.guard);

            /**
             * Release the 'saving' phase exactly once, and only into the namespace
             * that took it: a mode switch already called `activity.reset()` for the
             * new namespace (plugins/core.ts), so a stale settle must not decrement
             * its counts (the releasePhase rule in plugins/sessions.ts:125-143).
             */
            const releaseMutationActivity = (state: PreloadMutation): void => {
                if (state.released) return;
                state.released = true;
                // NOT epoch-gated: the phase was taken on the TARGET key in the
                // mode's namespace, so a mode switch (or a surface move) must not
                // strand that conversation 'saving' for the next visit. The old
                // global tracker was reset by the namespace switch; a keyed count
                // is not (see plugins/sessions.ts `releasePhase`).
                if (alive) {
                    runtime.endPhase(
                        runtime.keyFor(state.mode, runtime.sessionSurface(state.targetId)),
                        'saving'
                    );
                }
            };

            /**
             * Begin one set/clear attempt. The caller has already validated the
             * cheap conditions; this takes the mutation lock, publishes the
             * 'reading' phase and takes the existing 'saving' busy slot — which is
             * exactly what makes `chat.message.send`/`regenerate` refuse until the
             * mutation settles (no ad-hoc sleeps, no second busy tracker).
             */
            const beginMutation = (
                kind: 'set' | 'clear',
                targetId: string,
                mode: ChatMode,
                phase: 'reading' | 'applying'
            ): PreloadMutation => {
                const token = ++attemptSequence;
                const state: PreloadMutation = {
                    token,
                    kind,
                    targetId,
                    mode,
                    phase,
                    guard: epoch.capture(),
                    released: false,
                    banner: cells.error.get()
                };
                mutation = state;
                runtime.beginPhase(
                    runtime.keyFor(mode, runtime.sessionSurface(targetId)),
                    'saving'
                );
                publish();

                return state;
            };

            /** Move a live attempt into its durable-write phase and publish it. */
            const markApplying = (state: PreloadMutation): void => {
                if (!attemptCurrent(state.token) || state.phase === 'applying') return;
                state.phase = 'applying';
                publish();
            };

            /** Drop the attempt lock (only when this attempt still owns it) and republish. */
            const settleMutation = (state: PreloadMutation): void => {
                if (mutation !== null && mutation.token === state.token) mutation = null;
                publish();
                releaseMutationActivity(state);
            };

            /**
             * Invalidate every pending attempt (surface/mode moved or Cancel before
             * the write). A 'reading' attempt releases its busy slot immediately: it
             * will never write. An 'applying' attempt keeps the slot until its PATCH
             * settles — the write is genuinely still running.
             */
            const invalidateAttempt = (): void => {
                attemptSequence += 1;
                const current = mutation;
                mutation = null;
                if (current !== null && current.phase === 'reading') releaseMutationActivity(current);
            };

            // ——— hydration ————————————————————————————————————————————————————
            // Every result is tagged with a sequence number, and only the newest
            // result may publish: a selection/mode change (or a set/clear, which
            // owns the binding from that moment) bumps it, so a slow read for a
            // surface the operator already left can never re-stamp the badge.
            let hydrationSequence = 0;

            /** Drop an in-flight hydration (it may not publish) and its loading flag. */
            const invalidateHydration = (): void => {
                hydrationSequence += 1;
                hydratingTargetId = null;
            };

            /**
             * Read the ACTIVE conversation's binding.
             *
             * OFFLINE: the in-memory offline map (kept in step with the durable
             * document) is the authority; this only settles the support label.
             * ONLINE: one `GET .../plugins/chat-preload`, then an EXISTENCE check of
             * a non-empty source. A definitively deleted source clears the server
             * reference and the local state; a transient lookup failure keeps the
             * binding (a network blip must not erase a valid setting).
             */
            const hydrate = async (): Promise<void> => {
                if (!alive) return;
                // A mutation owns the binding; its `finally` re-runs this when the
                // surface moved. Skipping avoids a read landing before its PATCH.
                if (mutation !== null) return;
                const attempt = ++hydrationSequence;
                const mode = modeNow();
                const targetId = cells.activeSessionId.get();
                // Capture the banner this hydration is retrying (F4): a failure
                // that lands while it reads is not this read's to clear.
                const banner = cells.error.get();

                if (mode === 'offline') {
                    support = 'supported';
                    hydratingTargetId = null;
                    clearOwnError(banner);
                    publish();
                    return;
                }

                if (targetId === null) {
                    // The new-chat surface: no record exists to hydrate, and the
                    // previous target's badge is not this surface's to show.
                    hydratingTargetId = null;
                    publish();
                    return;
                }

                const hydrationCurrent = (): boolean =>
                    alive &&
                    attempt === hydrationSequence &&
                    modeNow() === 'online' &&
                    cells.activeSessionId.get() === targetId;

                hydratingTargetId = targetId;
                publish();
                try {
                    const storedSource = await readHarnessPreloadSource(targetId);
                    if (!hydrationCurrent()) return;

                    // SELF IS DEFINITIVELY INVALID: the server rejects it, so a
                    // stored self id is a dangling reference to repair, not a badge.
                    let sourceId = storedSource === targetId ? '' : storedSource;

                    if (sourceId !== '') {
                        try {
                            await readHarnessSession(sourceId);
                            if (!hydrationCurrent()) return;
                        } catch (reason) {
                            if (!hydrationCurrent()) return;
                            if (isMissingPreloadSourceFailure(reason)) {
                                // Definitively gone: drop it this round and repair
                                // the server reference below.
                                sourceId = '';
                            } else {
                                // Transient: KEEP the known binding (and its badge),
                                // surface why the check failed, and NEVER PATCH a
                                // setting away on a blip. The server row is intact;
                                // the next successful hydration re-validates it.
                                support = 'supported';
                                hydratingTargetId = null;
                                bindingMaps.online.set(targetId, sourceId);
                                mirrorOnlineCache();
                                publish();
                                fail(readableFailure(reason));
                                return;
                            }
                        }
                    }

                    support = 'supported';
                    hydratingTargetId = null;
                    if (sourceId === '') {
                        bindingMaps.online.delete(targetId);
                    } else {
                        bindingMaps.online.set(targetId, sourceId);
                    }
                    mirrorOnlineCache();
                    publish();
                    clearOwnError(banner);

                    // The stored value named a source that is gone (or the target
                    // itself). Clear the SERVER reference so no later turn runs with
                    // a dead preload. This is a durable PATCH: it takes the same
                    // mutation lock (sending pauses, Cancel shows applying) and its
                    // failure is surfaced without restoring the dead badge.
                    if (storedSource !== '' && sourceId === '') {
                        const repair = beginMutation('clear', targetId, 'online', 'applying');
                        try {
                            await clearHarnessPreloadSource(targetId);
                        } catch (reason) {
                            // The repair PATCH is non-abortable and may be held
                            // across a namespace/surface move. A late rejection must
                            // NOT paint its failure into the surface that replaced
                            // the repair's own: `attemptWritable` is the exact
                            // token + mode + target + surface test the set/clear
                            // writes use. While the repair is still current, its
                            // failure stays visible (the server reference may not
                            // have been cleared). Activity settles either way.
                            if (attemptWritable(repair)) fail(readableFailure(reason));
                        } finally {
                            settleMutation(repair);
                        }
                    }
                } catch (reason) {
                    if (!hydrationCurrent()) return;
                    hydratingTargetId = null;
                    if (isUnsupportedPreloadFailure(reason)) {
                        // Older server: no plugin row exists, so no online binding
                        // can exist either. Drop the cache entry and publish the
                        // explicit state the UI disables against.
                        support = 'unsupported';
                        bindingMaps.online.delete(targetId);
                        mirrorOnlineCache();
                        publish();
                        return;
                    }
                    // A transient read failure is not evidence of "no binding":
                    // publish the map as it stands (a warm-start cache entry stays
                    // visible) and surface the failure.
                    publish();
                    fail(readableFailure(reason));
                }
            };

            /** Schedule a hydrate after the current task, collapsing bursts. */
            let hydrateQueued = false;
            const scheduleHydrate = (): void => {
                if (!alive || hydrateQueued) return;
                hydrateQueued = true;
                queueMicrotask(() => {
                    hydrateQueued = false;
                    if (alive) void hydrate();
                });
            };

            // ——— commands ——————————————————————————————————————————————————————

            /**
             * Arm the OPEN conversation for a source pick. Client-only: nothing is
             * read or written, and a binding already on the target survives (the
             * pending pick replaces it only if it is committed).
             */
            const arm = (): boolean => {
                if (!alive) return false;
                if (mutation !== null) {
                    fail(PRELOAD_BUSY_MESSAGE);
                    return false;
                }
                const targetId = cells.activeSessionId.get();
                if (targetId === null) {
                    // The null surface has no record to bind; the UI hides the
                    // control there and this guard is the programmatic twin.
                    fail(PRELOAD_ARM_NO_SESSION_MESSAGE);
                    return false;
                }
                if (modeNow() === 'online' && support === 'unsupported') {
                    fail(PRELOAD_UNSUPPORTED_MESSAGE);
                    return false;
                }
                if (armedTargetId === targetId) return true;
                armedTargetId = targetId;
                publish();
                return true;
            };

            /**
             * Cancel the picker.
             *
             * THREE CASES, deliberately different:
             *   - ordinary armed/idle: disarm, keep the binding;
             *   - an attempt still READING its source: invalidate it (no durable
             *     write can start) and disarm;
             *   - an attempt APPLYING its durable PATCH: NO-OP. The write cannot be
             *     aborted, so pretending to cancel it would leave the UI and the
             *     server disagreeing; the control shows the applying state and the
             *     settle reconciles/disarms.
             */
            const cancel = (): void => {
                if (!alive) return;
                if (mutation !== null) {
                    if (mutation.phase === 'applying') return;
                    invalidateAttempt();
                    armedTargetId = null;
                    publish();
                    return;
                }
                if (armedTargetId === null) return;
                armedTargetId = null;
                publish();
            };

            /**
             * Bind one source conversation to the OPEN target.
             *
             * ORDER MATTERS: every refusal happens BEFORE a write; the source is
             * probed through the PINNED store of the mode that started the command;
             * EVERY await is followed by a validity re-check (attempt token, active
             * target, mode, epoch surface and the send busy slot) before the durable
             * write may start; the online write lands BEFORE the state is published;
             * and the command never navigates.
             */
            const setSource = async (input: ChatPreloadSetInput): Promise<boolean> => {
                if (!alive) return false;
                const targetId = (input?.targetId ?? '').trim();
                const sourceId = (input?.sourceId ?? '').trim();
                // No target means no surface to bind; the UI cannot send this.
                if (targetId.length === 0) return false;
                if (sourceId.length === 0) {
                    fail(PRELOAD_SOURCE_REQUIRED_MESSAGE);
                    return false;
                }
                if (sourceId === targetId) {
                    fail(PRELOAD_SELF_MESSAGE);
                    return false;
                }
                if (mutation !== null) {
                    fail(PRELOAD_BUSY_MESSAGE);
                    return false;
                }
                // A reply in flight has already frozen its own context snapshot;
                // changing the binding now would silently apply to the NEXT turn
                // while the composer shows the new source. Refuse instead.
                // A run in THIS target conversation freezes its context snapshot;
                // a run in another conversation (A while the user preloads B) does
                // not. `chat.preload.set` touches only the target's binding (R3).
                // B6: the lookup is namespace-scoped — a same-string run in the
                // other transport must neither block this gesture nor be affected
                // by it.
                if (runtime.runForSession(targetId, modeNow()) !== null) {
                    fail(PRELOAD_SENDING_MESSAGE);
                    return false;
                }
                const mode = modeNow();
                if (mode === 'online' && support === 'unsupported') {
                    fail(PRELOAD_UNSUPPORTED_MESSAGE);
                    return false;
                }
                if (cells.activeSessionId.get() !== targetId) {
                    fail(PRELOAD_STALE_TARGET_MESSAGE);
                    return false;
                }

                // This gesture owns the binding from now on: a hydrate that was
                // already reading the OLD value must not land after the commit.
                invalidateHydration();
                const state = beginMutation('set', targetId, mode, 'reading');
                try {
                    // The source must EXIST in the namespace that is about to
                    // store the binding. A pinned store (not the live facade)
                    // keeps the check honest if the mode flips mid-read. ONLINE the
                    // probe is the SESSION row only: its transcript is the server's
                    // to read at send time, never this page's snapshot.
                    const store = namespaceStore(config, mode, cells.providerBase.get());
                    try {
                        if (mode === 'offline') await store.read(sourceId);
                        else await readHarnessSession(sourceId);
                    } catch {
                        if (attemptCurrent(state.token)) fail(PRELOAD_SOURCE_MISSING_MESSAGE);
                        return false;
                    }

                    // POST-AWAIT VALIDITY: Cancel, a selection move, a mode flip or
                    // a send that somehow won the race all abort here, BEFORE the
                    // durable write. Silent on purpose: the operator either
                    // cancelled or navigated away, and the new surface must not
                    // receive a stale failure.
                    if (!attemptWritable(state)) return false;
                    // B6: the same-id run in the OTHER namespace no longer blocks.
                    if (runtime.runForSession(targetId, mode) !== null) {
                        if (attemptCurrent(state.token)) fail(PRELOAD_SENDING_MESSAGE);
                        return false;
                    }

                    if (mode === 'offline') {
                        markApplying(state);
                        try {
                            writePreloadSource('offline', targetId, sourceId);
                        } catch {
                            // A binding that would not survive a reload is not a
                            // binding: report the storage failure, publish nothing.
                            if (attemptCurrent(state.token)) fail(PRELOAD_STORAGE_FAILED_MESSAGE);
                            return false;
                        }
                        // The durable write landed; the in-memory map follows it.
                        bindingMaps.offline.set(targetId, sourceId);
                    } else {
                        markApplying(state);
                        try {
                            await writeHarnessPreloadSource(targetId, sourceId);
                        } catch (reason) {
                            if (isUnsupportedPreloadFailure(reason)) {
                                if (attemptCurrent(state.token)) {
                                    support = 'unsupported';
                                    publish();
                                    fail(PRELOAD_UNSUPPORTED_MESSAGE);
                                }
                                return false;
                            }
                            if (attemptCurrent(state.token)) fail(readableFailure(reason));
                            return false;
                        }
                        // The SERVER write landed: it is authoritative even if the
                        // surface moved while the PATCH was in flight. The result is
                        // scoped to its own namespace/target; the new surface keeps
                        // its own hydration/picker state.
                        support = 'supported';
                        bindingMaps.online.set(targetId, sourceId);
                    }

                    // Committed: reconcile the (possibly warm-start) cache and
                    // close THIS target's picker. The `finally` publishes the
                    // settled snapshot (binding, applying phase cleared), so a
                    // subscriber never sees an armed picker beside a fresh binding.
                    if (mode === 'online') mirrorOnlineCache();
                    if (armedTargetId === targetId) armedTargetId = null;
                    if (modeNow() === mode) clearOwnError(state.banner);
                    return true;
                } finally {
                    settleMutation(state);
                    if (alive && (modeNow() !== mode || cells.activeSessionId.get() !== targetId)) {
                        // The surface moved during the attempt (and its own hydrate
                        // was skipped while the mutation was busy).
                        scheduleHydrate();
                    }
                }
            };

            /**
             * Drop the target's binding (or its online server value).
             *
             * The source is NEVER read: clearing must work after the source was
             * deleted, which is exactly when the operator reaches for it. ONLINE
             * the reset is `{ source_id: null }` (the contract's "restore the
             * declared default"), so it needs no knowledge of the old value. A clear
             * has no pre-write read, so it enters the APPLYING phase directly and
             * Cancel cannot abort it.
             */
            const clearSource = async (input: ChatPreloadClearInput): Promise<boolean> => {
                if (!alive) return false;
                const targetId = (input?.targetId ?? '').trim();
                if (targetId.length === 0) return false;
                if (mutation !== null) {
                    fail(PRELOAD_BUSY_MESSAGE);
                    return false;
                }
                const mode = modeNow();
                invalidateHydration();
                const state = beginMutation('clear', targetId, mode, 'applying');
                try {
                    if (mode === 'offline') {
                        try {
                            clearPreloadSource('offline', targetId);
                        } catch {
                            if (attemptCurrent(state.token)) fail(PRELOAD_STORAGE_FAILED_MESSAGE);
                            return false;
                        }
                        bindingMaps.offline.delete(targetId);
                    } else if (support === 'unsupported') {
                        // The server has no plugin row, so it never stored one.
                        // Drop the local cache/memory and report the reached goal.
                        bindingMaps.online.delete(targetId);
                        mirrorOnlineCache();
                    } else {
                        try {
                            await clearHarnessPreloadSource(targetId);
                        } catch (reason) {
                            if (isUnsupportedPreloadFailure(reason)) {
                                // Same reached goal as above: the plugin is absent,
                                // not the clear failed.
                                support = 'unsupported';
                                bindingMaps.online.delete(targetId);
                                mirrorOnlineCache();
                                if (armedTargetId === targetId) armedTargetId = null;
                                return true;
                            }
                            if (attemptCurrent(state.token)) fail(readableFailure(reason));
                            return false;
                        }
                        // Server-authoritative removal, scoped to its namespace.
                        support = 'supported';
                        bindingMaps.online.delete(targetId);
                        mirrorOnlineCache();
                    }

                    // The `finally` publishes the settled snapshot (binding
                    // removed, applying phase cleared).
                    if (armedTargetId === targetId) armedTargetId = null;
                    if (modeNow() === mode) clearOwnError(state.banner);
                    return true;
                } finally {
                    settleMutation(state);
                    if (
                        alive &&
                        (modeNow() !== mode || cells.activeSessionId.get() !== targetId)
                    ) {
                        scheduleHydrate();
                    }
                }
            };

            api.command<void, boolean>(CHAT_PRELOAD_ARM_COMMAND, () => arm());
            api.command<void, void>(CHAT_PRELOAD_CANCEL_COMMAND, () => cancel());
            api.command<ChatPreloadSetInput, Promise<boolean>>(CHAT_PRELOAD_SET_COMMAND, (input) =>
                setSource(input)
            );
            api.command<ChatPreloadClearInput, Promise<boolean>>(
                CHAT_PRELOAD_CLEAR_COMMAND,
                (input) => clearSource(input)
            );

            // ——— reactive subscriptions (state is truth, events are live-only) ——
            // A surface change is IMMEDIATE state: disarm, invalidate the pending
            // attempt and PUBLISH in the same tick, so no stale old-target picker
            // survives and no stale async result can re-stamp the new surface. The
            // hydrate (if any) then adopts the new surface's own binding.
            const onActiveSessionChange = cells.activeSessionId.subscribe(() => {
                if (!alive) return;
                const targetId = cells.activeSessionId.get();
                if (targetId === observedSessionId) {
                    scheduleHydrate();
                    return;
                }
                observedSessionId = targetId;
                armedTargetId = null;
                invalidateAttempt();
                // Publish even when no picker was visible: the applying/reading
                // phase belongs to the surface that was LEFT.
                publish();
                scheduleHydrate();
            });

            // The MODE moved: the binding maps are per namespace, so the feed
            // republishes the other map, the support label restarts, and the picker
            // is disarmed/invalidated in the same tick.
            const onModeChange = cells.mode.subscribe(() => {
                if (!alive) return;
                const mode = modeNow();
                if (mode !== observedMode) {
                    observedMode = mode;
                    armedTargetId = null;
                    support = mode === 'offline' ? 'supported' : 'unknown';
                    invalidateAttempt();
                    invalidateHydration();
                    publish();
                }
                scheduleHydrate();
            });

            // The ONLY external writer today is the sessions delete cleanup. It
            // must reach this plugin's in-memory maps (the online cache is not the
            // authority): a forgotten conversation cannot keep a preload nor serve
            // as one. The plugin's own write/clear notifications are informational.
            const offStorage = subscribePreloadSources((change) => {
                if (!alive || change.kind !== 'forget') return;
                const map = bindingMaps[change.mode];
                let changed = map.delete(change.removedId);
                for (const [targetId, sourceId] of [...map]) {
                    if (sourceId !== change.removedId) continue;
                    map.delete(targetId);
                    changed = true;
                }
                if (changed) publish();
            });

            // Initial hydrate — deferred one microtask, like every other chat
            // plugin's first read, so composition finishes first and the feed
            // exists before its first subscriber mounts.
            scheduleHydrate();

            return () => {
                // `alive` FIRST: every handler above writes a cell.
                alive = false;
                onActiveSessionChange();
                onModeChange();
                offStorage();
            };
        }
    };
}

/** The default-configured preload plugin (deployment defaults; see ./chat.ts). */
export const preloadPlugin: DashboardPlugin = createPreloadPlugin();
