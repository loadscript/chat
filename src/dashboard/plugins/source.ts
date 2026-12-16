// Chat SOURCE plugin: the transport layer of the dashboard.
//
// It publishes the two services every other chat surface consumes, and it owns
// the streaming send pipeline (the ported `submit`, components/ChatAssistantApp.tsx
// :3872-4150), the R14 pending-conversation poller (:2843-2895) and the model
// catalog effect (:2730-2794).
//
// THE MODE-ROUTING FACADE (the part that is easy to get wrong):
//   Services are FROZEN at setup â€” `api.service(id, value)` publishes one object
//   for the life of the dashboard, and `instance.service()` never re-resolves it.
//   But the storage namespace and the provider base are RUNTIME state (Settings
//   flips `chat.mode` / `chat.providerBase` whenever the operator likes). A facade
//   captured at setup would therefore keep talking to the namespace that happened
//   to be active when the dashboard was built. So every method of
//   `chat.conversations` reads the two cells AT CALL TIME and delegates to a
//   freshly built `createConversationStore(mode, { baseUrl, providerBase })`.
//   That is the only correct shape for online/offline switching under a frozen
//   service registry.
//
//   Long-running flows must NOT use the live facade for their writes: a stream
//   that started online and is still running when the user flips to offline has to
//   finish persisting into the ONLINE namespace, or the turn is lost (the oracle
//   captured its `storage` closure for exactly this reason â€” :2477-2503, :4064).
//   Every such flow therefore pins ONE store with `namespaceStore()` before its
//   first await and keeps that pinned store throughout. The facade stays the live
//   routing seam for one-shot reads issued by other plugins' commands.
//
// NO REACT, NO JSX. DOM-free: everything this file touches is the cells, the two
// facades and the fetch layer behind them.
import type { DashboardPlugin } from '@rightless/dashboards';
import { isString } from '@presource/core';
import {
    isConversationPending,
    type ChatAttachment,
    type ChatMessage,
    type ConversationRecord
} from '../../api/conversation';
import {
    entryAgentId,
    listHarnessThreads,
    selectConversationThread,
    setHarnessConversationModel
} from '../../api/harness';
import { regenerateHarnessMessage } from '../../api/regenerate';
import { agentPrefixMessages } from '../../agents';
import {
    CHAT_CELLS_SERVICE,
    CHAT_CONVERSATIONS_SERVICE,
    CHAT_EPOCH_SERVICE,
    CHAT_ERROR_EVENT,
    CHAT_MESSAGE_CANCEL_COMMAND,
    CHAT_MESSAGE_REGENERATE_COMMAND,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_PROVIDER_SERVICE,
    CHAT_RUNTIME_SERVICE,
    CHAT_SESSION_CREATED_EVENT,
    CHAT_SESSION_SELECTED_EVENT,
    CHAT_STREAM_CANCELLED_EVENT,
    CHAT_STREAMING_TURN_SENTINEL,
    CHAT_STREAM_COMPLETED_EVENT,
    CHAT_STREAM_DELTA_EVENT,
    CHAT_STREAM_STARTED_EVENT,
    CHAT_TRANSCRIPT_UPDATED_EVENT,
    CHAT_VOICE_STOP_COMMAND,
    PLUGIN_IDS,
    type ChatCells,
    type ChatDraftAttachment,
    type ChatEpoch,
    type ChatGuard,
    type ChatMode,
    type ChatPendingTurn,
    type NoticeEvent,
    type SessionCreatedEvent,
    type SessionSelectedEvent,
    type StreamCancelledEvent,
    type StreamCompletedEvent,
    type StreamDeltaEvent,
    type StreamStartedEvent,
    type TranscriptUpdatedEvent
} from '../contract';
import type { ChatRun, ChatRuntime, ChatRuntimeKey } from '../runtime';
import {
    createConversationStore,
    type ConversationStore,
    type ConversationStoreMode
} from '../services/conversations';
import {
    createHarnessProviderClient,
    createProviderClient,
    type ProviderClient
} from '../services/provider';
import {
    defaultCollapsedIndices,
    isUnstartedTranscript,
    mergeSummary,
    readStoredModel,
    removeSummary,
    resolveAgentPrefix,
    storeStoredModel,
    summaryFromRecord
} from './core';
import {
    OFFLINE_ATTACHMENTS_MESSAGE,
    draftAttachmentsForText,
    duplicateAttachmentMarkerMessage,
    hasAttachmentReads,
    readyAttachmentPayload,
    releaseDraftAttachmentPreviews
} from '../attachments';
import {
    PRELOAD_SELF_MESSAGE,
    PRELOAD_SOURCE_MISSING_MESSAGE,
    emptyPreloadBlock,
    preloadBlockOf,
    preloadSourceFor,
    withChatPreload
} from '../preload';
import { describeChatOptions, type ChatConfig, type ChatPluginOptions } from './options';

// A readable, actionable explanation for an unconfigured OFFLINE provider base,
// surfaced in the banner instead of a silent request to the default app server
// (components/ChatAssistantApp.tsx:4003-4008; the same guard lives inside
// services/provider.ts:72-73).
export const OFFLINE_BASE_REQUIRED =
    'Configure the offline provider base URL in Settings (for example, http://192.168.50.109:8800/providers/private/v1) to stream model replies offline â€” the model catalog lives under its /models route and replies stream from /chat/completions; the default app server is not used in offline mode.';

/**
 * The storage namespace of ONE mode, built from the resolved deployment endpoint
 * plus the provider base that was live at the moment of the call.
 * Exported for the sibling chat plugins (sessions / transcript / system-prompt),
 * which pin a store before their first await for the same captured-namespace
 * reason the source plugin does.
 */
export const namespaceStore = (
    config: ChatConfig,
    mode: ChatMode,
    providerBase: string
): ConversationStore =>
    createConversationStore(mode === 'offline' ? 'offline' : 'online', {
        baseUrl: config.baseUrl,
        providerBase
    });

/** Any thrown value -> the readable banner text the oracle showed. */
export const readableFailure = (reason: unknown): string => {
    if (reason instanceof Error) return reason.message;
    if (isString(reason)) return reason;
    return String(reason);
};

/**
 * The offline regeneration's completion-time conflict: the local record no
 * longer matches the pre-request snapshot (another tab, a storage event, any
 * out-of-band write). The replacement is NOT applied; the newer record wins.
 */
export const CONVERSATION_CHANGED_WHILE_REGENERATING =
    'The conversation changed while regenerating; the replacement was not applied. Reopen the conversation to see the latest version.';

/** The offline record disappeared while the replacement was generating. */
export const CONVERSATION_MISSING_WHILE_REGENERATING =
    'The conversation no longer exists, so the regenerated reply was not applied.';

// Structural equality for one attachment record (the seven wire fields). Used
// by the offline completion check; object identity is deliberately not required
// because the local store round-trips a detached copy.
const sameAttachment = (left: ChatAttachment, right: ChatAttachment): boolean =>
    left.id === right.id &&
    left.kind === right.kind &&
    left.marker === right.marker &&
    left.name === right.name &&
    left.mime === right.mime &&
    left.size === right.size &&
    left.data === right.data;

// Structural equality for one transcript row. The comparison MIRRORS the local
// store's parser (api/offline.ts `localParseMessages`): content and model are
// trimmed on persistence, an empty attachment list is dropped, and only the
// literal `included: false` is meaningful. The surface deliberately adopts the
// array it WROTE after an offline regeneration (so later rows stay byte-identical
// in the UI), which can carry provider whitespace the store normalized; without
// this normalization a second regeneration would mistake that harmless
// normalization for an out-of-band edit and refuse.
const sameMessage = (left: ChatMessage, right: ChatMessage): boolean => {
    if (left.role !== right.role || left.content.trim() !== right.content.trim()) return false;
    if ((left.model ?? '').trim() !== (right.model ?? '').trim()) return false;
    if ((left.included === false) !== (right.included === false)) return false;
    const leftAttachments = left.attachments ?? [];
    const rightAttachments = right.attachments ?? [];
    if (leftAttachments.length !== rightAttachments.length) return false;
    for (let index = 0; index < leftAttachments.length; index += 1) {
        if (!sameAttachment(leftAttachments[index], rightAttachments[index])) return false;
    }

    return true;
};

/**
 * True when the stored history is still structurally the array the
 * regeneration snapshotted. An offline regeneration is a read-stream-write cycle,
 * so any row that moved in between (the target included) means the replacement
 * cannot be applied position-locally: writing it would resurrect deleted rows or
 * overwrite a newer edit.
 */
export const sameConversationMessages = (
    left: readonly ChatMessage[],
    right: readonly ChatMessage[]
): boolean => {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
        if (!sameMessage(left[index], right[index])) return false;
    }

    return true;
};

/** One in-flight conversation the R14 poller follows (the oracle's `pendingConversationId`). */
type WatchTarget = {
    sessionId: string;
    // B6: the namespace whose store/run this watch follows. A same-string id can
    // be live in both namespaces, and the poller must never be gated (or its row
    // merged) by the other transport's conversation.
    mode: ChatMode;
    store: ConversationStore;
    guard: ChatGuard;
    timer: ReturnType<typeof setInterval>;
};

export function createSourcePlugin(options: ChatPluginOptions = {}): DashboardPlugin {
    const config: ChatConfig = describeChatOptions(options);

    return {
        id: PLUGIN_IDS.chatSource,
        // The core plugin owns the cells, the keyed runtime and the epoch guard,
        // and this setup reads ALL THREE during setup (it subscribes to the cells,
        // publishes facades over them and keys every run through the runtime), so
        // the edge is mandatory: `requires` is what makes a setup-time service read
        // defined rather than a lucky coincidence.
        requires: [PLUGIN_IDS.chatCore],
        setup(api) {
            const cells = api.getService<ChatCells>(CHAT_CELLS_SERVICE);
            const epoch = api.getService<ChatEpoch>(CHAT_EPOCH_SERVICE);
            const runtime = api.getService<ChatRuntime>(CHAT_RUNTIME_SERVICE);
            // Teardown flag: every async settle checks it before touching a cell,
            // because a write to a DETACHED cell throws 'disposed'
            // (packages/rightless/dashboards/src/extensions/state.ts:42-46).
            let alive = true;

            // â€”â€”â€” `chat.conversations`: the mode-routing facade â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”
            // Built ONCE; every method resolves the live mode/base per call (see
            // the header). `mode` is a getter so a consumer reading
            // `conversations.mode` also sees the live value.
            const routed = (): ConversationStore =>
                namespaceStore(config, cells.mode.get(), cells.providerBase.get());
            const conversations: ConversationStore = {
                get mode(): ConversationStoreMode {
                    return cells.mode.get() === 'offline' ? 'offline' : 'online';
                },
                list: (ids: string[]) => routed().list(ids),
                create: (input) => routed().create(input),
                read: (id: string) => routed().read(id),
                append: (id: string, input) => routed().append(id, input),
                replace: (id: string, input) => routed().replace(id, input),
                remove: (id: string) => routed().remove(id),
                tracked: () => routed().tracked(),
                track: (id: string) => routed().track(id),
                untrack: (id: string) => routed().untrack(id)
            };
            api.service<ConversationStore>(CHAT_CONVERSATIONS_SERVICE, conversations);

            // â€”â€”â€” `chat.provider`: the ONLINE relay client â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”
            // ONE online client for the whole dashboard, because the online
            // transport carries no base URL: the harness API root is the page
            // origin and the provider lives server-side. OFFLINE streams through
            // a client bound to `chat.providerBase` instead (the standard
            // OpenAI-compatible routes), cached per base so a settings edit does
            // not rebuild the transport on every send.
            // ONLINE is the HARNESS conversation plane: the catalog is
            // `POST /models` and a reply is `POST /sessions/{id}/tasks` plus the
            // `harness.v1` update stream. The stream doubles (factory + clock) come
            // from the resolved options, so a test can drive frames deterministically
            // while production dials the platform WebSocket at the same origin.
            const onlineClient = createHarnessProviderClient({
                ...(config.stream.socketFactory === undefined
                    ? {}
                    : { socketFactory: config.stream.socketFactory }),
                ...(config.stream.schedule === undefined
                    ? {}
                    : { schedule: config.stream.schedule })
            });
            api.service<ProviderClient>(CHAT_PROVIDER_SERVICE, onlineClient);

            const offlineClients = new Map<string, ProviderClient>();
            const offlineClient = (base: string): ProviderClient => {
                // The cache key is the canonical base form (trimmed, no trailing
                // slashes) so 'http://h:8800/p/v1/' and 'http://h:8800/p/v1' share
                // one client â€” services/provider.ts:78 normalizes both anyway.
                const key = base.trim().replace(/\/+$/, '');
                const cached = offlineClients.get(key);
                if (cached) return cached;
                const client = createProviderClient(key);
                offlineClients.set(key, client);
                return client;
            };
            // The transport a flow in `mode` streams through, pinned to the base
            // that was live when the flow started.
            const streamClientFor = (mode: ChatMode, providerBase: string): ProviderClient =>
                mode === 'offline' ? offlineClient(providerBase) : onlineClient;

            // â€”â€”â€” the send snapshot (the oracle's `activeSend`) â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”
            // ——— the send/regenerate run bookkeeping (R3) ————————————————————————
            // ONE run per conversation key, tracked in the keyed runtime; this
            // counter only mints request ids. The old singleton `inflight` is gone:
            // it was the root of "the user cannot do anything in another chat while
            // one runs".
            let requestSequence = 0;

            /**
             * Surface one failure for a CONVERSATION key (never the global banner of
             * whatever chat happens to be active). The runtime stores it in that
             * conversation's entry, the core projects it only while the key is
             * active, and the notice mirror ignores the event when the key moved —
             * so a background settlement can never paint the operator's chat.
             */
            const reportKeyedFailure = (key: ChatRuntimeKey, message: string): void => {
                if (!alive) return;
                runtime.setError(key, message);
                // Emit the RESOLVED key: a first send migrates `new:<n>` onto the
                // created `session:<id>`, and observers must compare the same key the
                // runtime now holds.
                api.emit(CHAT_ERROR_EVENT, {
                    message,
                    key: runtime.snapshot(key).key
                } satisfies NoticeEvent);
            };

            /** True while the run's key is still the one in front of the operator. */
            const runSurfaceActive = (run: ChatRun): boolean => runtime.isActive(run.key);

            /**
             * Release a run exactly once. The live overlays are cleared on the run's
             * OWN entry; the collapse sentinel is a single surface-global flag, so
             * it is only cleared when this run's key is active or no other run is
             * alive (a background A settling must not unfold the live row of a
             * running B).
             */
            const releaseRun = (
                run: ChatRun,
                terminal: Exclude<ChatRun['terminal'], 'active'>
            ): void => {
                const owned = runtime.finishRun(run, terminal);
                if (!owned) return;
                if (!alive) return;
                if (!runSurfaceActive(run) && runtime.runCount() > 0) return;
                cells.collapsedTurns.set((previous) =>
                    previous.includes(CHAT_STREAMING_TURN_SENTINEL)
                        ? Object.freeze(
                              previous.filter((index) => index !== CHAT_STREAMING_TURN_SENTINEL)
                          )
                        : previous
                );
                syncWatch();
            };

            /**
             * Put a failed/cancelled turn's composer snapshot back on ITS OWN key.
             * Unlike the pre-R3 flow this works after the operator switched away:
             * the draft and the attachment records wait in the conversation's entry
             * and reappear when it is selected again. A newer draft/attachment in
             * that conversation is newer truth and wins; the snapshot's object URLs
             * are then released so they cannot leak.
             */
            const restoreComposerSnapshot = (
                key: ChatRuntimeKey,
                text: string,
                attachments: readonly ChatDraftAttachment[]
            ): void => {
                if (!alive) {
                    releaseDraftAttachmentPreviews(attachments);
                    return;
                }
                const current = runtime.snapshot(key);
                if (current.draft.length > 0 || current.attachments.length > 0) {
                    releaseDraftAttachmentPreviews(attachments);
                    return;
                }
                runtime.patch(key, {
                    draft: text,
                    attachments: Object.freeze([...attachments])
                });
            };

            // â€”â€”â€” the R14 poller â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”
            // Scoped to the ONE id this browser has a live request for, exactly the
            // oracle's `pendingConversationId` watch target
            // (components/ChatAssistantApp.tsx:2611, :2843-2895): the timer exists
            // only for the duration of a real request, so a settled conversation is
            // never polled and a pending record left behind by a closed tab is not
            // polled forever (nothing is waiting on it). OFFLINE never polls â€”
            // there is no server to follow, and the local store is written settled
            // (:2844).
            let watch: WatchTarget | null = null;
            // Locally abandoned, still-'pending' records we deliberately kept (a
            // failed/cancelled first turn the operator had opened). They must not
            // be polled forever by the local transport: nothing is going to settle
            // them unless the user sends again.
            const abandonedPending = new Set<string>();

            const stopWatch = (): void => {
                if (watch === null) return;
                clearInterval(watch.timer);
                watch = null;
            };

            /** One poll tick: merge the sidebar row, adopt the record once settled. */
            const pollOnce = async (): Promise<void> => {
                const target = watch;
                if (target === null) return;
                if (!epoch.namespaceCurrent(target.guard)) {
                    stopWatch();
                    return;
                }
                try {
                    const record = await target.store.read(target.sessionId);
                    // A mode switch during the read detaches the result: the other
                    // namespace's sidebar and surface own themselves now.
                    if (watch !== target || !epoch.namespaceCurrent(target.guard)) return;
                    cells.sessions.set((previous) => mergeSummary(previous, summaryFromRecord(record)));
                    // Still in flight: the surface belongs to the send flow, only
                    // the sidebar row follows the server here.
                    if (isConversationPending(record.status)) return;
                    // An ONGOING run on this very conversation owns the surface:
                    // its completion applies the canonical record, so adopting a
                    // pre-turn snapshot now would yank the in-flight bubbles away.
                    // A background run in ANOTHER conversation does not gate this,
                    // and (B6) neither does a same-string run in the other
                    // namespace: the watch carries the namespace it follows.
                    if (runtime.runForSession(target.sessionId, target.mode) !== null) return;
                    if (cells.activeSessionId.get() !== target.sessionId) {
                        // Settled while the operator was looking at another chat:
                        // the row is updated, the watch is done.
                        stopWatch();
                        return;
                    }
                    // Settled server-side (another tab, a retried send, a
                    // server-side completion): adopt it so the open chat shows the
                    // finished turn without waiting for a reload.
                    const messages: readonly ChatMessage[] = Object.freeze([...record.messages]);
                    cells.transcript.set(messages);
                    cells.collapsedTurns.set(defaultCollapsedIndices(messages));
                    cells.usage.set(record.usage ?? null);
                    stopWatch();
                    const updated: TranscriptUpdatedEvent = {
                        sessionId: target.sessionId,
                        turnCount: messages.length
                    };
                    api.emit(CHAT_TRANSCRIPT_UPDATED_EVENT, updated);
                } catch (reason) {
                    if (watch !== target || !epoch.namespaceCurrent(target.guard)) return;
                    // A conversation that vanished server-side stops being watched
                    // and is untracked; any other failure keeps the timer running
                    // (the next tick retries while the request is still in flight).
                    if (readableFailure(reason).includes('not found')) {
                        conversations.untrack(target.sessionId);
                        cells.sessions.set((previous) =>
                            removeSummary(previous, target.sessionId)
                        );
                        stopWatch();
                    }
                }
            };

            /**
             * Arm (or re-arm) the watch for one id in one namespace. Re-arming for
             * the same id keeps the running cadence; a different id restarts it with
             * the store of the namespace that owns it.
             */
            const armWatch = (
                sessionId: string,
                mode: ChatMode,
                store: ConversationStore
            ): void => {
                // Same id IN THE SAME NAMESPACE keeps the running cadence; a mode
                // change must restart the watch against the new namespace's store.
                if (watch !== null && watch.sessionId === sessionId && watch.mode === mode) return;
                stopWatch();
                watch = {
                    sessionId,
                    mode,
                    store,
                    guard: epoch.capture(),
                    timer: setInterval(() => void pollOnce(), config.pollIntervalMs)
                };
            };

            /**
             * Re-derive the watch target from STATE rather than from events (the
             * framework's rule: state is truth, events are live-only). Two things
             * arm it, exactly the oracle's two `pendingConversationId` assignments
             * (components/ChatAssistantApp.tsx:3987, :3994):
             *   - an in-flight send owns the watch for its whole duration (the send
             *     armed it explicitly, with its OWN pinned namespace, so nothing
             *     here may touch it);
             *   - otherwise, a selected conversation whose sidebar row still says
             *     'pending' is followed until it settles â€” the case the R14 poller
             *     exists for (another tab or a server-side completion finishing the
             *     turn this browser is looking at).
             * OFFLINE never polls (no server to follow, :2844), and a session or
             * mode switch lands here through the cell subscriptions below, which is
             * how "stop on session switch / mode change" happens without any plugin
             * having to call into this one.
             */
            const syncWatch = (): void => {
                const sessionId = cells.activeSessionId.get();
                // A run on the OPEN conversation owns its surface; the poller must
                // not race it. A run in a background conversation is irrelevant,
                // and so is (B6) a same-string run in the other namespace: only the
                // current namespace's conversation is on screen.
                if (
                    sessionId !== null &&
                    runtime.runForSession(sessionId, runtime.namespace()) !== null
                ) {
                    stopWatch();
                    return;
                }
                const row =
                    sessionId === null
                        ? undefined
                        : cells.sessions.get().find(
                            (candidate) => candidate.conversationId === sessionId
                        );
                if (
                    // OFFLINE-only since the harness rebuild: online an in-flight
                    // turn is followed by the `harness.v1` stream (the send
                    // flow's own observation), so a `running` row would otherwise
                    // have this timer re-read the whole conversation every two
                    // seconds for information the socket already delivered. The
                    // cross-device case the poller used to cover online is listed
                    // in MISSING-FEATURES.md as replaced by per-send streaming.
                    cells.mode.get() === 'online' ||
                    sessionId === null ||
                    row === undefined ||
                    !isConversationPending(row.status) ||
                    abandonedPending.has(sessionId)
                ) {
                    stopWatch();
                    return;
                }
                armWatch(
                    sessionId,
                    cells.mode.get(),
                    namespaceStore(config, cells.mode.get(), cells.providerBase.get())
                );
            };

            // â€”â€”â€” the leading block a new chat opens with â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”
            /**
             * Ported verbatim from components/ChatAssistantApp.tsx:3934-3960. An
             * agent chosen for new chats supplies its system prompt PLUS its example
             * conversation (agentPrefixMessages) and REPLACES the chat's own system
             * turn; with no agent, the local prompt draft prepends one system
             * message, and only while the record has no leading system turn. Blank
             * prompts and blank example turns are dropped by agentPrefixMessages
             * itself, never as empty provider messages.
             * The block attaches only while the chat has not really started (a blank
             * surface or a prompt-only record), so a later send can never duplicate
             * the example turns.
             */
            const buildHistory = (
                key: ChatRuntimeKey,
                text: string,
                attachments: readonly ChatAttachment[] = []
            ): {
                history: ChatMessage[];
                systemPrefix: ChatMessage[];
                baseMessages: ChatMessage[];
            } => {
                const transcript = cells.transcript.get();
                const agent = resolveAgentPrefix(cells.agents.get(), cells.agent.get());
                const agentBlock: ChatMessage[] =
                    agent && isUnstartedTranscript(transcript)
                        ? [...agentPrefixMessages(agent)]
                        : [];
                // An attached agent block replaces the chat's own system prompt
                // block, so the record's leading system turn is dropped alongside it.
                const baseMessages: ChatMessage[] =
                    agentBlock.length > 0
                        ? transcript.filter((message) => message.role !== 'system')
                        : [...transcript];
                const leadsWithSystem = transcript[0]?.role === 'system';
                // R3: the prompt draft belongs to THIS conversation key. Reading the
                // projected cell would be equivalent while the send started on the
                // active surface, but the key is the honest source and keeps a
                // background retry independent of what is on screen.
                const prompt =
                    agent || leadsWithSystem ? '' : runtime.snapshot(key).systemDraft.trim();
                const systemPrefix: ChatMessage[] =
                    agentBlock.length > 0
                        ? agentBlock
                        : prompt
                            ? [{ role: 'system', content: prompt }]
                            : [];
                // The outgoing user turn carries the attachment RECORDS beside its
                // marker text. Offline never reaches here with any (the send flow
                // rejects attachments first); online the harness reads them from the
                // submit body, not from this history, but the object stays complete
                // for any local consumer and for the persisted pair.
                const history: ChatMessage[] = [
                    ...systemPrefix,
                    ...baseMessages,
                    {
                        role: 'user',
                        content: text,
                        ...(attachments.length > 0 ? { attachments: [...attachments] } : {})
                    }
                ];
                return { history, systemPrefix, baseMessages };
            };

            /**
             * PRESERVE the up-front pending record a failed or stopped FIRST turn
             * created. B1 changes the pre-R3 "a generation that saved nothing
             * leaves nothing" cleanup: deleting the record also deletes the ONLY
             * selectable destination for the restored draft when the create was a
             * first turn. In that case the origin key is a `session:<id>` surface
             * with no sidebar row, so a later New chat mints a blank surface and
             * the operator's text becomes unreachable.
             *
             * Keeping the empty record is deliberately conservative:
             *   - the row remains selectable for a retry (the draft/attachments are
             *     keyed to it and the next send appends to the same record);
             *   - `abandonedPending` keeps the offline poller from spinning on a
             *     'pending' row that no run will settle;
             *   - the operator can delete the empty conversation explicitly.
             *
             * Returns true exactly when a record was kept, so the caller can open
             * it only while the origin surface still owns the latest navigation.
             */
            const preservePendingRecord = (createdPending: string | null): boolean => {
                if (!alive || createdPending === null) return false;
                abandonedPending.add(createdPending);
                return true;
            };

            /**
             * B1: decide where a failed/stopped send's input goes back to, and make
             * sure that destination is REACHABLE.
             *
             * The pre-R3 flow restored the snapshot under the send's origin key and
             * relied on that surface still being on screen. After R3 a first send
             * migrates `new:<n>` onto `session:<id>`; if the operator opens another
             * chat while it runs, the origin entry is background and — worse — the
             * rollback used to DELETE the empty pending record, so nothing in the
             * sidebar could ever select that draft again. B1 keeps the record and
             * restores onto it; selecting the row brings the text and chips back.
             *
             * The key is built from the RUN'S namespace explicitly, never from the
             * active one: a namespace switch during the run must not write this
             * conversation's draft/error into the other namespace's active entry.
             * `runtime.patch` follows migration aliases, so the same call lands on the
             * migrated `session:<id>` entry when the migration did happen.
             *
             * Preview URLs are released ONLY when the plugin is dead. Navigation is
             * not a reason to release: the parked draft still references those bytes
             * and the operator can travel back to it.
             */
            const settleInterruptedSend = (input: {
                mode: ChatMode;
                originKey: ChatRuntimeKey;
                createdPending: string | null;
                selectionToken: number;
                text: string;
                attachments: readonly ChatDraftAttachment[];
            }): ChatRuntimeKey => {
                // A created record owns the input from now on. Without one, the
                // origin new-chat surface is the only destination that exists.
                const destinationKey =
                    input.createdPending === null
                        ? input.originKey
                        : runtime.keyFor(
                              input.mode,
                              runtime.sessionSurface(input.createdPending)
                          );
                if (!alive) {
                    // The plugin is gone: nothing can read the snapshot any more.
                    releaseDraftAttachmentPreviews(input.attachments);
                    return destinationKey;
                }
                restoreComposerSnapshot(
                    destinationKey,
                    input.text,
                    input.attachments
                );
                const kept = preservePendingRecord(input.createdPending);
                // Auto-open the kept row ONLY while the send still owns the
                // foreground (origin key active), no newer navigation happened, the
                // operator has not selected a conversation (a first send keeps the
                // id null until completion), and the row is actually listed. That
                // last check skips the namespace-switch case, where the create-time
                // row merge was namespace-gated: there the sidebar listing on the
                // return trip is the selectable destination.
                if (
                    kept &&
                    input.createdPending !== null &&
                    runtime.isActive(input.originKey) &&
                    runtime.selectionCurrent(input.selectionToken) &&
                    cells.activeSessionId.get() === null &&
                    cells.sessions
                        .get()
                        .some(
                            (row) => row.conversationId === input.createdPending
                        )
                ) {
                    cells.activeSessionId.set(input.createdPending);
                }
                return destinationKey;
            };

            /**
             * Halt a live voice session at the head of a send (S1) — the ported half of
             * the oracle's `submit()` opening, `recognizer()?.dispose();
             * recognizer(null); listening(false);` (:3874-3879).
             *
             * WHY A CALL AND NOT ONLY THE EVENT: `chat.voice` also halts itself on
             * `chat.stream.started` (plugins/voice.ts), which covers every producer of a
             * stream — but that event is emitted only AFTER the online new-chat POST has
             * created the pending record (:525-550), while `send()` reads and clears the
             * draft here (:464/:506). A recognizer left running through that round-trip
             * rewrites the just-cleared composer with stale transcript text, which is the
             * bug. Halting here matches the oracle's ordering; the event subscription
             * stays as the seam for every other caller. Both are idempotent.
             *
             * `chat.voice.stop` is the contract's "put the microphone down" command
             * (silent teardown, keeps the partial transcript for review). It is wrapped
             * because `chat.voice` is an ADD-ON: the headless chat set
             * (plugins/chat.ts) registers no such command, and an `unknown-command`
             * throw must never take a send down.
             */
            const haltVoiceSession = (): void => {
                try {
                    api.execute<void, boolean>(CHAT_VOICE_STOP_COMMAND);
                } catch {
                    // No voice plugin in this composition: nothing to halt.
                }
            };

            /**
             * The target's bound source id, captured BEFORE the first await of a
             * turn ('' = no binding). OFFLINE only; the online server owns its own
             * copy and the browser must not read it.
             */
            const boundPreloadSource = (mode: ChatMode, targetId: string | null): string =>
                mode === 'offline' && targetId !== null ? preloadSourceFor('offline', targetId) : '';

            /**
             * Resolve one ALREADY-CAPTURED source id with the PINNED store and build
             * the block the next request prepends (T2).
             *
             * The caller only awaits this when a binding EXISTS, so a turn without a
             * preload keeps the old synchronous path (the pending bubble appears in
             * the same tick the command was dispatched) and an ONLINE turn never
             * reads a source at all — the server resolves the stored `source_id`
             * live, and sending the rows from here would double-inject.
             *
             * The source record is read through `store`, the namespace this flow is
             * already pinned to (an offline->online switch mid-read cannot move the
             * read's authority). A problem is RETURNED instead of thrown so the
             * caller can abort before the destructive composer/live-row writes: the
             * draft, the attachments and both transcripts stay exactly as they were
             * and the provider is not called.
             *
             * ONE LEVEL: only `messages` of the resolved source are used. The
             * source's own binding is never consulted, so A->B and B->A cannot
             * recurse.
             */
            const resolvePreloadBlock = async (
                targetId: string,
                sourceId: string,
                store: ConversationStore
            ): Promise<{ block: readonly ChatMessage[]; problem: string }> => {
                // SELF IS CHECKED AGAIN AT EXPANSION: `chat.preload.set` refuses it,
                // but a hand-edited or corrupt binding document must never make a
                // conversation prepend its own history.
                if (sourceId === targetId) {
                    return { block: emptyPreloadBlock(), problem: PRELOAD_SELF_MESSAGE };
                }

                try {
                    const source = await store.read(sourceId);

                    return { block: preloadBlockOf(source.messages), problem: '' };
                } catch {
                    // A deleted/unreadable source is NOT a silent no-op: the turn is
                    // aborted with a specific sentence (see the callers), because
                    // sending without the promised context would answer a different
                    // question than the operator set up.
                    return { block: emptyPreloadBlock(), problem: PRELOAD_SOURCE_MISSING_MESSAGE };
                }
            };

            /** One refusal on the banner (cell + event) — the preload abort's voice. */
            const reportFailure = (message: string): void => {
                if (!alive) return;
                cells.error.set(message);
                api.emit(CHAT_ERROR_EVENT, { message } satisfies NoticeEvent);
            };

            /**
             * Send the active conversation's composer (R3 version).
             *
             * The flow is the shipped one, but every write is keyed:
             *   - the composer snapshot, pending bubble, streaming buffer and error
             *     live under the surface key captured BEFORE the first await;
             *   - the run is registered in the keyed runtime, so another
             *     conversation can send while this one streams and Stop only aborts
             *     the run the active key owns;
             *   - a first turn materializes an addressable 'pending' record BEFORE
             *     streaming in BOTH modes, then migrates the `new:<n>` key onto
             *     `session:<id>` so switch-away/back keeps the buffers and the draft;
             *   - the settle applies to the cells only while this run's key is still
             *     active. A background A keeps persisting and updating its own
             *     sidebar row/error, and nothing it does paints the open B.
             */
            const send = async (): Promise<void> => {
                if (!alive) return;
                // S1: put the microphone down BEFORE the draft is read (the oracle does
                // exactly this at :3874-3879), so the transcript written so far is the
                // text that gets sent and the engine cannot rewrite the composer during
                // the provider round-trip. See `haltVoiceSession` for why this is a call
                // and not only the `chat.stream.started` event.
                haltVoiceSession();
                const key = runtime.activeKey();
                const entry = runtime.snapshot(key);
                const draftText = entry.draft;
                const text = draftText.trim();
                const chosenModel = cells.model.get();
                // A blank draft or an unselected model never reaches the network; a
                // run already owning THIS conversation and a save owning THIS
                // conversation also refuse. Neither lock is global any more.
                if (!text || !chosenModel) return;
                if (runtime.run(key) !== null || runtime.isBusy(key, 'saving')) return;

                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';

                // ——— R4: freeze the attachment half of the draft —————————————
                // A read still in flight would submit a turn whose marker is in the
                // text but whose bytes are not: refuse it. The composer already
                // disables send; this is the programmatic-command guard.
                const draftAttachments = entry.attachments;
                if (hasAttachmentReads(draftAttachments)) {
                    reportKeyedFailure(
                        key,
                        'Wait for the attachments to finish reading before sending.'
                    );
                    return;
                }
                // A marker the user deleted by hand must not leave an orphan payload
                // behind. Reconcile BEFORE building records, and tell the composer
                // (the keyed write removes the chip too).
                //
                // EXACTLY-ONCE RULE: a marker duplicated in the text cannot map to
                // one record on the harness transport. Refuse the whole send with a
                // local reason and leave the keyed draft/chips untouched, so the user
                // can remove the duplicate and press send again.
                const reconciled = draftAttachmentsForText(draftText, draftAttachments);
                if (reconciled.duplicates.length > 0) {
                    reportKeyedFailure(key, duplicateAttachmentMarkerMessage(reconciled.duplicates));
                    return;
                }
                if (reconciled.removed.length > 0) {
                    releaseDraftAttachmentPreviews(reconciled.removed);
                    runtime.setAttachments(key, Object.freeze(reconciled.kept));
                }
                const sentAttachments = reconciled.kept;
                let attachmentRecords: ChatAttachment[];
                try {
                    // `readyAttachmentPayload` projects the EXACT seven wire fields;
                    // preview URLs and every other UI-only member stay behind.
                    attachmentRecords = readyAttachmentPayload(sentAttachments);
                } catch (reason) {
                    reportKeyedFailure(key, readableFailure(reason));
                    return;
                }
                // OFFLINE has no attachment channel. Reject BEFORE the draft/pending
                // cells are cleared: nothing is sent, nothing is persisted, and the
                // composer keeps both text and attachments for an online retry.
                if (mode === 'offline' && attachmentRecords.length > 0) {
                    reportKeyedFailure(key, OFFLINE_ATTACHMENTS_MESSAGE);
                    return;
                }

                // Snapshot BEFORE the first await: the namespace the writes land in,
                // the origin surface, the transport, and the staleness guard.
                const guard = epoch.capture();
                const startSessionId = cells.activeSessionId.get();
                const startSurface = runtime.surface();
                const providerBase = cells.providerBase.get();
                const store = namespaceStore(config, mode, providerBase);
                const client = streamClientFor(mode, providerBase);
                // Navigation generation at send time: if the operator selects another
                // conversation while this turn runs, the auto-select below must not
                // override that newer intent.
                const selectionToken = runtime.selectionEpoch();

                requestSequence += 1;
                const requestId = `request-${requestSequence}`;
                const controller =
                    typeof AbortController === 'function' ? new AbortController() : null;
                const run = runtime.beginRun(key, {
                    requestId,
                    kind: 'send',
                    sessionId: startSessionId,
                    mode,
                    providerBase,
                    controller
                });
                // Another run won the same conversation in this tick (or a phase
                // lock did): nothing to do.
                if (run === null) return;

                // Build the VISIBLE half synchronously, exactly as before: this is the
                // last read of the transcript before any await, so a navigation during
                // the preload read below can never make this turn's history belong to
                // another chat.
                const { history, systemPrefix, baseMessages } = buildHistory(
                    key,
                    text,
                    attachmentRecords
                );

                // ——— T2: the hidden preload source (OFFLINE only) —————————————
                // The binding is captured HERE, before the first await, and the
                // source is read through the pinned store only when a binding exists.
                // A missing/self reference aborts with a specific banner BEFORE the
                // composer is cleared or a pending bubble exists.
                const boundSourceId = boundPreloadSource(mode, startSessionId);
                let preloadBlock: readonly ChatMessage[] = emptyPreloadBlock();
                if (boundSourceId.length > 0 && startSessionId !== null) {
                    const preloaded = await resolvePreloadBlock(
                        startSessionId,
                        boundSourceId,
                        store
                    );
                    if (preloaded.problem !== '') {
                        runtime.finishRun(run, 'failed');
                        reportKeyedFailure(key, preloaded.problem);
                        return;
                    }
                    preloadBlock = preloaded.block;
                    // The source read is the only new await before the composer writes
                    // and the provider call. A navigation during it means the turn was
                    // never really started: abort WITHOUT touching any surface (the
                    // origin key keeps its draft/attachments untouched).
                    if (!alive || !runtime.isActive(key) || !epoch.namespaceCurrent(guard)) {
                        runtime.finishRun(run, 'failed');
                        return;
                    }
                }
                // The source block sits AFTER the target's own leading prompt
                // material and BEFORE the target's visible history + this turn.
                const outbound: ChatMessage[] = withChatPreload(
                    history,
                    preloadBlock,
                    systemPrefix.length
                );

                // No silent call to the default app server in offline mode. Checked
                // BEFORE the composer clear and the pending record, so a misconfigured
                // offline send creates neither a record nor a lost draft.
                if (mode === 'offline' && providerBase.trim().length === 0) {
                    runtime.finishRun(run, 'failed');
                    reportKeyedFailure(key, OFFLINE_BASE_REQUIRED);
                    return;
                }

                // Hand the composer text + attachments to the pending bubble, then
                // clear both under the origin key. Preview URLs stay ALIVE in the
                // snapshot until the settle, because a failure/cancel restores it.
                const pendingTurn: ChatPendingTurn = Object.freeze({
                    text,
                    at: Date.now(),
                    ...(attachmentRecords.length > 0
                        ? { attachments: Object.freeze([...attachmentRecords]) }
                        : {})
                });
                runtime.patch(key, {
                    error: '',
                    pending: pendingTurn,
                    streaming: '',
                    draft: '',
                    attachments: Object.freeze([])
                });

                // The pending record created by a first turn (both modes), and the id
                // every stream event announces. `announcedId` is '' until a record
                // exists; both transports materialize one before streaming.
                let createdPending: string | null = null;
                let announcedId = startSessionId ?? '';
                let settled: ConversationRecord | null = null;

                try {
                    if (startSessionId === null) {
                        // FIRST TURN: materialize an addressable pending record before
                        // streaming (online as before; offline is the R3 addition, so a
                        // switched-away offline run still has a sidebar destination and
                        // a key to return to). The record is EMPTY; the completed pair
                        // is appended when the stream settles.
                        const created = await store.create({
                            model: chosenModel,
                            status: 'pending'
                        });
                        createdPending = created.conversationId;
                        announcedId = created.conversationId;
                        runtime.addressRun(run, announcedId);
                        abandonedPending.delete(announcedId);
                        if (alive && epoch.namespaceCurrent(guard)) {
                            // Migrate the new-chat key onto the record id in the SAME
                            // namespace. Only then may the sidebar row be selected:
                            // selecting it lands on the entry that holds the pending
                            // bubble, the draft and the run.
                            runtime.migrateSurface(
                                startSurface,
                                runtime.sessionSurface(announcedId)
                            );
                            cells.sessions.set((previous) =>
                                mergeSummary(previous, summaryFromRecord(created))
                            );
                        }
                    }

                    const started: StreamStartedEvent = { sessionId: announcedId, requestId };
                    api.emit(CHAT_STREAM_STARTED_EVENT, started);

                    // Per-token snapshots land on THIS key only. The core projects
                    // them while the key is active; a switched-away conversation keeps
                    // its buffer in the entry for the trip back.
                    const onDelta = (accumulated: string): void => {
                        if (!alive) return;
                        runtime.patch(key, { streaming: accumulated });
                        const delta: StreamDeltaEvent = {
                            sessionId: announcedId,
                            requestId,
                            text: accumulated
                        };
                        api.emit(CHAT_STREAM_DELTA_EVENT, delta);
                    };

                    const result = await client.stream({
                        model: chosenModel,
                        messages: outbound,
                        // Online, the run belongs to a CONVERSATION rather than to
                        // this request: the transport needs the id it submits into
                        // (created just above on a first send). OFFLINE ignores it.
                        sessionId: announcedId,
                        // ONLINE-ONLY turn payload; empty is omitted so a text-only
                        // request stays byte-identical to the pre-R4 shape.
                        ...(attachmentRecords.length > 0 ? { attachments: attachmentRecords } : {}),
                        ...(controller ? { signal: controller.signal } : {}),
                        onDelta
                    });

                    // A stopped stream RESOLVES (it does not reject) with whatever
                    // text arrived. Nothing is persisted: the operator pressed stop,
                    // so the draft goes back into ITS conversation for a retry. B1:
                    // the destination is the kept pending record when one exists, so
                    // the input stays selectable even after the operator navigated
                    // away or switched namespaces mid-stream.
                    if (run.cancelled || result.aborted) {
                        settleInterruptedSend({
                            mode,
                            originKey: key,
                            createdPending,
                            selectionToken,
                            text,
                            attachments: sentAttachments
                        });
                        if (watch !== null && watch.sessionId === (createdPending ?? startSessionId)) {
                            stopWatch();
                        }
                        if (alive && epoch.namespaceCurrent(guard)) {
                            const cancelled: StreamCancelledEvent = {
                                sessionId: announcedId,
                                requestId,
                                text: result.content
                            };
                            api.emit(CHAT_STREAM_CANCELLED_EVENT, cancelled);
                        }
                        releaseRun(run, 'cancelled');
                        return;
                    }

                    // Per-message attribution: the assistant turn records the model
                    // that produced it, so every response stays marked after reload.
                    // `usage` is attached only when the provider reported it.
                    const assistantMessage: ChatMessage = {
                        role: 'assistant',
                        content: result.content,
                        model: chosenModel
                    };
                    const userMessage: ChatMessage = {
                        role: 'user',
                        content: text,
                        ...(attachmentRecords.length > 0
                            ? { attachments: [...attachmentRecords] }
                            : {})
                    };
                    const usageInput = result.usage ? { usage: result.usage } : {};

                    let conversationId = startSessionId;
                    if (conversationId === null) {
                        // The pending record created above is empty, so the append
                        // order is exactly [system?, user, assistant].
                        conversationId = createdPending ?? '';
                        settled = await store.append(conversationId, {
                            messages: [...systemPrefix, userMessage, assistantMessage],
                            model: chosenModel,
                            ...usageInput
                        });
                    } else if (systemPrefix.length > 0 && mode !== 'online') {
                        // An existing chat gaining its FIRST leading block: an append
                        // can only attach to the END, so the whole history is replaced
                        // (offline only; online the prompt is the agent instruction).
                        settled = await store.replace(conversationId, {
                            messages: [
                                ...systemPrefix,
                                ...baseMessages,
                                userMessage,
                                assistantMessage
                            ],
                            ...usageInput
                        });
                    } else {
                        settled = await store.append(conversationId, {
                            messages: [userMessage, assistantMessage],
                            model: chosenModel,
                            ...usageInput
                        });
                    }
                    announcedId = settled.conversationId;

                    // A completed turn makes this model the browser's remembered
                    // last-used one, mode-agnostic.
                    storeStoredModel(chosenModel);

                    if (watch !== null && watch.sessionId === settled.conversationId) stopWatch();

                    // The sidebar row belongs to the namespace, so it is refreshed even
                    // when the operator navigated away: the completed turn stays
                    // discoverable in the namespace that sent it.
                    if (alive && epoch.namespaceCurrent(guard)) {
                        const summary = summaryFromRecord(settled);
                        cells.sessions.set((previous) => mergeSummary(previous, summary));
                        const created: SessionCreatedEvent = {
                            sessionId: summary.conversationId,
                            title: summary.title
                        };
                        api.emit(CHAT_SESSION_CREATED_EVENT, created);
                    }

                    // SURFACE RULE (R3): apply the canonical record only while THIS
                    // run's key is the active surface. The identity check replaces the
                    // old accumulate-once guard and, unlike a surface epoch, it is
                    // still true after an away-and-back round trip — which is exactly
                    // the "switch back restores the finished chat" acceptance case.
                    if (alive && epoch.namespaceCurrent(guard) && runtime.isActive(key)) {
                        const messages: readonly ChatMessage[] = Object.freeze([...settled.messages]);
                        cells.transcript.set(messages);
                        // A reply the operator folded WHILE it streamed keeps that
                        // fold now that it is a real row: the live row's sentinel is
                        // translated to the settled assistant index.
                        const settledFold = defaultCollapsedIndices(messages);
                        const newestIndex = messages.length - 1;
                        const streamWasFolded = cells.collapsedTurns
                            .get()
                            .includes(CHAT_STREAMING_TURN_SENTINEL);
                        cells.collapsedTurns.set(
                            streamWasFolded && messages[newestIndex]?.role === 'assistant'
                                ? Object.freeze(
                                      [...new Set([...settledFold, newestIndex])].sort(
                                          (left, right) => left - right
                                      )
                                  )
                                : settledFold
                        );
                        cells.usage.set(settled.usage ?? null);
                        cells.editingIndex.set(null);
                        // The prompt draft is now persisted (or was never needed).
                        runtime.patch(key, { systemDraft: '', editingSystem: false });
                        // Auto-select the record a first turn created — but only while
                        // no newer navigation intent exists. Selecting B while A was
                        // streaming must not be yanked back to A.
                        if (
                            startSessionId === null &&
                            runtime.selectionCurrent(selectionToken) &&
                            cells.activeSessionId.get() !== settled.conversationId
                        ) {
                            cells.activeSessionId.set(settled.conversationId);
                        }
                        const updated: TranscriptUpdatedEvent = {
                            sessionId: settled.conversationId,
                            turnCount: messages.length
                        };
                        api.emit(CHAT_TRANSCRIPT_UPDATED_EVENT, updated);
                        const selected: SessionSelectedEvent = {
                            sessionId: settled.conversationId
                        };
                        api.emit(CHAT_SESSION_SELECTED_EVENT, selected);
                    }

                    releaseRun(run, 'completed');
                    // The turn is committed: the draft snapshot's object URLs have no
                    // reader anywhere, so release them now.
                    releaseDraftAttachmentPreviews(sentAttachments);
                    const completed: StreamCompletedEvent = {
                        sessionId: announcedId,
                        requestId,
                        text: result.content
                    };
                    api.emit(CHAT_STREAM_COMPLETED_EVENT, completed);
                } catch (reason) {
                    const message = readableFailure(reason);
                    // B1: restore the input to the kept record (or the origin
                    // new-chat surface when no record exists), even after the
                    // operator moved to another chat or namespace. The destination
                    // key names its own namespace, so this can never paint the
                    // conversation in front of the operator.
                    const destinationKey = settleInterruptedSend({
                        mode,
                        originKey: key,
                        createdPending,
                        selectionToken,
                        text,
                        attachments: sentAttachments
                    });
                    if (watch !== null && watch.sessionId === (createdPending ?? startSessionId)) {
                        stopWatch();
                    }
                    // The failure belongs to the destination key, in its namespace.
                    // It is stored there even when the operator has moved on, and the
                    // notice mirror ignores the event for a non-active key — so the
                    // banner shows it exactly when the input is reachable again.
                    if (alive) reportKeyedFailure(destinationKey, message);
                    releaseRun(run, 'failed');
                }
            };

            // ——— regenerate one assistant turn IN PLACE (W3) ————————————————————
            // Replace-only: the target's own row is rewritten and every later row
            // stays exactly as it was. The model context is ONLY the transcript
            // before the target — offline `slice(0, index)`, online the server's
            // raw-transcript rule. The composer draft/attachments are never touched.
            //
            // R3: the run, its live row (`regeneratingIndex`) and its buffer are
            // keyed, so a regeneration in A does not block a send in B and a
            // background settle cannot paint B's transcript.
            const regenerate = async (index: number): Promise<void> => {
                if (!alive) return;
                const key = runtime.activeKey();
                // One generation per conversation, and a save on THIS conversation
                // owns its record until it settles.
                if (runtime.run(key) !== null || runtime.isBusy(key, 'saving')) return;

                const transcript = cells.transcript.get();
                const target = transcript[index];
                // The control only renders on assistant rows; this is the
                // programmatic guard. A stale index is a silent no-op.
                if (target === undefined || target.role !== 'assistant') return;

                const chosenModel = cells.model.get();
                if (!chosenModel) return;

                const startSessionId = cells.activeSessionId.get();
                if (startSessionId === null) {
                    reportKeyedFailure(key, 'Open a conversation before regenerating a message.');
                    return;
                }

                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';
                const providerBase = cells.providerBase.get();
                // OFFLINE never dials the default app server.
                if (mode === 'offline' && providerBase.trim().length === 0) {
                    reportKeyedFailure(key, OFFLINE_BASE_REQUIRED);
                    return;
                }

                const guard = epoch.capture();
                const store = namespaceStore(config, mode, providerBase);
                const client = streamClientFor(mode, providerBase);

                requestSequence += 1;
                const requestId = `request-${requestSequence}`;
                const controller =
                    typeof AbortController === 'function' ? new AbortController() : null;
                const run = runtime.beginRun(key, {
                    requestId,
                    kind: 'regenerate',
                    sessionId: startSessionId,
                    mode,
                    providerBase,
                    controller
                });
                if (run === null) return;

                // ——— T2: the hidden preload source (OFFLINE only) —————————————
                const boundSourceId = boundPreloadSource(mode, startSessionId);
                let preloadBlock: readonly ChatMessage[] = emptyPreloadBlock();
                if (boundSourceId.length > 0) {
                    const preloaded = await resolvePreloadBlock(
                        startSessionId,
                        boundSourceId,
                        store
                    );
                    if (preloaded.problem !== '') {
                        runtime.finishRun(run, 'failed');
                        reportKeyedFailure(key, preloaded.problem);
                        return;
                    }
                    preloadBlock = preloaded.block;
                    if (!alive || !runtime.isActive(key) || !epoch.namespaceCurrent(guard)) {
                        runtime.finishRun(run, 'failed');
                        return;
                    }
                }

                // The target owns the live row: TranscriptStream swaps the persisted
                // turn at this index for the streaming one and suppresses the tail
                // row. `pending` is deliberately untouched — no user bubble exists.
                runtime.patch(key, {
                    error: '',
                    regeneratingIndex: index,
                    streaming: ''
                });
                // The replaced row is being read: close its editor (the one-editor
                // rule is list-level) and fold it open so the live text is visible.
                if (cells.editingIndex.get() === index) cells.editingIndex.set(null);
                cells.collapsedTurns.set((previous) =>
                    previous.includes(index)
                        ? Object.freeze(previous.filter((candidate) => candidate !== index))
                        : previous
                );

                const announcedId = startSessionId;
                const started: StreamStartedEvent = { sessionId: announcedId, requestId };
                api.emit(CHAT_STREAM_STARTED_EVENT, started);

                const onDelta = (accumulated: string): void => {
                    if (!alive) return;
                    runtime.patch(key, { streaming: accumulated });
                    const delta: StreamDeltaEvent = {
                        sessionId: announcedId,
                        requestId,
                        text: accumulated
                    };
                    api.emit(CHAT_STREAM_DELTA_EVENT, delta);
                };
                // A provider `reset` frame discards the text accumulated so far.
                const onReset = (): void => {
                    if (!alive) return;
                    runtime.patch(key, { streaming: '' });
                    const delta: StreamDeltaEvent = {
                        sessionId: announcedId,
                        requestId,
                        text: ''
                    };
                    api.emit(CHAT_STREAM_DELTA_EVENT, delta);
                };

                // The replacement row. `included: false` is durable state of the row
                // being replaced (the transcript `+` placeholder), so it survives a
                // rewrite of that same row.
                const replacementOf = (content: string, model: string): ChatMessage => ({
                    role: 'assistant',
                    content,
                    ...(model ? { model } : {}),
                    ...(target.included === false ? { included: false } : {})
                });

                let settledText = '';
                // A `done` whose follow-up canonical read failed; surfaced AFTER the
                // completed event (which is the notices plugin's success signal).
                let postSuccessFailure = '';

                try {
                    if (mode === 'offline') {
                        // EXACTLY the preceding transcript plus the target's hidden
                        // preload block. This mirrors the online route's rule locally.
                        const result = await client.stream({
                            model: chosenModel,
                            messages: withChatPreload(transcript.slice(0, index), preloadBlock),
                            ...(controller ? { signal: controller.signal } : {}),
                            onDelta
                        });

                        if (run.cancelled || result.aborted) {
                            if (alive && epoch.namespaceCurrent(guard)) {
                                const cancelled: StreamCancelledEvent = {
                                    sessionId: announcedId,
                                    requestId,
                                    text: result.content
                                };
                                api.emit(CHAT_STREAM_CANCELLED_EVENT, cancelled);
                            }
                            releaseRun(run, 'cancelled');
                            return;
                        }

                        settledText = result.content;
                        const replacement = replacementOf(result.content, chosenModel);
                        const messages: readonly ChatMessage[] = Object.freeze([
                            ...transcript.slice(0, index),
                            replacement,
                            ...transcript.slice(index + 1)
                        ]);
                        let current: ConversationRecord;
                        try {
                            current = await store.read(startSessionId);
                        } catch {
                            throw new Error(CONVERSATION_MISSING_WHILE_REGENERATING);
                        }
                        if (!sameConversationMessages(current.messages, transcript)) {
                            throw new Error(CONVERSATION_CHANGED_WHILE_REGENERATING);
                        }
                        const record = await store.replace(startSessionId, {
                            messages: [...messages],
                            // N-T3: the regeneration ran on `chosenModel`, so the
                            // conversation's last-used model follows the pick. The
                            // local store already inherits the stored model when
                            // this is absent; stating it is what makes a successful
                            // regenerate-with-another-model durable for every
                            // reader (a failed/cancelled run never reaches here).
                            model: chosenModel
                        });

                        if (alive && epoch.namespaceCurrent(guard) && runtime.isActive(key)) {
                            cells.transcript.set(messages);
                            cells.usage.set(record.usage ?? null);
                            const updated: TranscriptUpdatedEvent = {
                                sessionId: startSessionId,
                                turnCount: messages.length
                            };
                            api.emit(CHAT_TRANSCRIPT_UPDATED_EVENT, updated);
                        }
                        if (alive && epoch.namespaceCurrent(guard)) {
                            cells.sessions.set((previous) =>
                                mergeSummary(previous, summaryFromRecord(record))
                            );
                        }
                    } else {
                        // N-T6: the model save below must be a PURE entry-agent
                        // metadata PATCH. The entry identity is the `agent_models` key,
                        // and `setHarnessConversationModel` resolves it from the frozen
                        // definition (cached per session by api/harness.ts `entryAgentId`).
                        // Start that resolve NOW — in parallel with the thread roster and
                        // the generation — whenever the pick is not the model the sidebar
                        // currently records, so a successful changed-model run reaches the
                        // save with the identity already cached and issues NO definition
                        // read for it. Best-effort: a failed warm only makes the save pay
                        // its own resolve, exactly as before; it can never fail this run.
                        const summaryModel =
                            cells.sessions
                                .get()
                                .find((row) => row.conversationId === startSessionId)?.model ?? '';
                        const entryWarm =
                            chosenModel.length > 0 && summaryModel !== chosenModel
                                ? entryAgentId(startSessionId).catch(() => undefined)
                                : Promise.resolve(undefined);

                        const roster = await listHarnessThreads(startSessionId);
                        const thread = selectConversationThread(roster.items);
                        if (thread === null) {
                            throw new Error(
                                'This conversation has no transcript thread to regenerate in.'
                            );
                        }

                        const result = await regenerateHarnessMessage({
                            sessionId: startSessionId,
                            threadId: thread.id,
                            messageIndex: index,
                            model: chosenModel,
                            expectedContent: target.content,
                            ...(controller ? { signal: controller.signal } : {}),
                            onDelta,
                            onReset
                        });

                        if (run.cancelled || result.aborted) {
                            try {
                                const record = await store.read(startSessionId);
                                if (alive && epoch.namespaceCurrent(guard) && runtime.isActive(key)) {
                                    const messages: readonly ChatMessage[] = Object.freeze([
                                        ...record.messages
                                    ]);
                                    cells.transcript.set(messages);
                                    cells.usage.set(record.usage ?? null);
                                    const updated: TranscriptUpdatedEvent = {
                                        sessionId: startSessionId,
                                        turnCount: messages.length
                                    };
                                    api.emit(CHAT_TRANSCRIPT_UPDATED_EVENT, updated);
                                }
                            } catch {
                                // The pre-request transcript is the safe fallback.
                            }
                            if (alive && epoch.namespaceCurrent(guard)) {
                                const cancelled: StreamCancelledEvent = {
                                    sessionId: announcedId,
                                    requestId,
                                    text: result.content
                                };
                                api.emit(CHAT_STREAM_CANCELLED_EVENT, cancelled);
                            }
                            releaseRun(run, 'cancelled');
                            return;
                        }

                        settledText = result.content;
                        try {
                            // N-T6: the ONE history adoption on the online path is the
                            // canonical READ below. The server's regenerate route already
                            // committed the replacement (its raw rows, tool calls,
                            // reasoning and durable message ids are its document), so this
                            // client must never PUT a transcript back: an online
                            // whole-history PUT is a PROJECTED document
                            // (`transcriptFromMessages`), and it would irreversibly drop
                            // every row/toolCalls/reasoning/messageId the projection has no
                            // field for.
                            let record = await store.read(startSessionId);
                            // N-T6: the regenerate route's `model` is a ONE-SHOT preview
                            // swap; it never moves the session's entry model. A successful
                            // regeneration with another model therefore has to record the
                            // operator's pick as the conversation's LAST-USED model — and
                            // the only correct online write for that is the same
                            // entry-agent metadata PATCH a normal send uses
                            // (`setHarnessConversationModel`: `PATCH /sessions/{id}`
                            // `{agent_models}`). It is model metadata only: no transcript
                            // document, no revision read, no client-side projection.
                            //
                            // ONLY a differing pick writes: an unchanged pick must not
                            // re-PATCH a model the conversation already records, and a
                            // failed or cancelled run never reaches this block (the
                            // cancel branch returns above; a failure lands in the outer
                            // catch), so a model the run did not use can never be
                            // marked last-used.
                            if (chosenModel.length > 0 && record.model !== chosenModel) {
                                // Settle the warm started before the generation (normally
                                // already resolved while the stream ran), so the helper
                                // below finds the entry identity cached and this save is
                                // exactly the one metadata PATCH.
                                await entryWarm;
                                await setHarnessConversationModel(startSessionId, chosenModel);
                                // The model PATCH did reach the server, so keep the online
                                // provider client's per-session "last applied" cache in
                                // step even if the refresh read below fails: the next
                                // normal send of the same pick then costs no extra PATCH.
                                // (The `models` map in services/provider.ts's online
                                // client is that cache.)
                                client.rememberModel?.(startSessionId, chosenModel);
                                // Refresh the canonical record through the store after the
                                // metadata write, so `record.model` (and the sidebar
                                // summary derived from it) states the model the PATCH just
                                // made current. This is the store's ordinary read/list
                                // convention: the harness answers a write with a receipt,
                                // not the document.
                                record = await store.read(startSessionId);
                            }
                            if (alive && epoch.namespaceCurrent(guard) && runtime.isActive(key)) {
                                const messages: readonly ChatMessage[] = Object.freeze([
                                    ...record.messages
                                ]);
                                cells.transcript.set(messages);
                                cells.usage.set(record.usage ?? null);
                                const updated: TranscriptUpdatedEvent = {
                                    sessionId: startSessionId,
                                    turnCount: messages.length
                                };
                                api.emit(CHAT_TRANSCRIPT_UPDATED_EVENT, updated);
                            }
                            if (alive && epoch.namespaceCurrent(guard)) {
                                cells.sessions.set((previous) =>
                                    mergeSummary(previous, summaryFromRecord(record))
                                );
                            }
                        } catch (reason) {
                            // `done` landed but the follow-up read failed — or the
                            // N-T6 model metadata write/re-read did: apply the streamed
                            // result to the target locally and surface the failure after
                            // the completed event. Three honest states:
                            //   * the FIRST read failed or the PATCH itself failed: the
                            //     last-used model is unchanged;
                            //   * the PATCH succeeded and only the refresh read failed:
                            //     the server already records the new model, while the
                            //     sidebar summary keeps the previous one until the next
                            //     canonical read (the failure is reported, never hidden).
                            const message = readableFailure(reason);
                            if (alive && epoch.namespaceCurrent(guard) && runtime.isActive(key)) {
                                const replacement = replacementOf(
                                    result.content,
                                    result.model ?? chosenModel
                                );
                                const messages: readonly ChatMessage[] = Object.freeze([
                                    ...transcript.slice(0, index),
                                    replacement,
                                    ...transcript.slice(index + 1)
                                ]);
                                cells.transcript.set(messages);
                                const updated: TranscriptUpdatedEvent = {
                                    sessionId: startSessionId,
                                    turnCount: messages.length
                                };
                                api.emit(CHAT_TRANSCRIPT_UPDATED_EVENT, updated);
                            }
                            if (alive && epoch.namespaceCurrent(guard)) {
                                postSuccessFailure = message;
                            }
                        }
                    }

                    releaseRun(run, 'completed');
                    const completed: StreamCompletedEvent = {
                        sessionId: announcedId,
                        requestId,
                        text: settledText
                    };
                    api.emit(CHAT_STREAM_COMPLETED_EVENT, completed);
                    if (postSuccessFailure !== '' && alive && epoch.namespaceCurrent(guard)) {
                        reportKeyedFailure(key, postSuccessFailure);
                    }
                } catch (reason) {
                    // FAILURE leaves the target and every later row untouched. The
                    // banner belongs to this conversation's key in this namespace.
                    if (alive && epoch.namespaceCurrent(guard)) {
                        reportKeyedFailure(key, readableFailure(reason));
                    }
                    releaseRun(run, 'failed');
                }
            };

            // â€”â€”â€” the model catalog (ported mount/switch effect) â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”
            // ONLINE reads the private relay catalog (`providerUrl`). OFFLINE reads
            // the standard route derived from the single configured base
            // (`{base}/models`); a BLANK base issues NO request at all, the
            // remembered model (if any) keeps the composer usable, and the default
            // app server is never called silently (:2730-2766).
            // The sequence number is the `cancelled` flag of the oracle's effect: a
            // stale in-flight response may never land after a newer configuration
            // already owns the catalog cell (no cross-mode mixing, :2749/:2787).
            let catalogSequence = 0;
            // Suppresses the persistence subscription for the ONE change the oracle
            // deliberately did not persist (the catalog default adoption), while
            // every real model pick, inherited record model and completed turn still
            // writes MODEL_STORAGE_KEY. State stays truth: the cell is still the
            // single place the selection lives.
            let persistSuppressed = false;
            const adoptSilently = (id: string): void => {
                persistSuppressed = true;
                try {
                    cells.model.set(id);
                } finally {
                    persistSuppressed = false;
                }
            };
            const refreshModels = async (): Promise<void> => {
                const attempt = ++catalogSequence;
                const guard = epoch.capture();
                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';
                const base = cells.providerBase.get();
                if (mode === 'offline' && base.trim().length === 0) {
                    // Unconfigured catalog: NO fetch. A remembered model (if any)
                    // keeps the composer usable; there is no manual model to ask for.
                    if (!cells.model.get()) {
                        const initial = readStoredModel();
                        if (initial) adoptSilently(initial);
                    }
                    return;
                }
                try {
                    // ——— R2b: a SUCCESSFUL catalog is never lost by these guards ———
                    // Each of the three drops has a live re-trigger, so `chat.models`
                    // is never left blanked with nothing in flight (which is what would
                    // strand the picker on the remembered model, ModelPicker.tsx:221-226):
                    //   * `!alive` — the plugin is disposed and the dashboard it would
                    //     paint is gone with it (teardown at :949-964).
                    //   * `attempt !== catalogSequence` — a NEWER configuration owns the
                    //     cell and writes it on its own way out. The sequence moves only
                    //     at :808, i.e. from the mount effect (:945-947) or from a mode /
                    //     provider-base edit (:920-927), and every one of those calls
                    //     fetches (or returns early on the documented unconfigured-offline
                    //     rule at :812-819, where an empty catalog is the intent).
                    //   * `!epoch.namespaceCurrent(guard)` — the namespace moved, and the
                    //     ONLY writer of that counter is the core's mode subscription
                    //     (plugins/core.ts:556-557, the single `namespaceEpoch += 1`). The
                    //     same write also fires THIS plugin's mode subscription (:920-924),
                    //     the core is scheduled first
                    //     (`requires: ['chat.core']`, composition.ts:11-22 + plugins/
                    //     chat.ts:38), the write notifies listeners synchronously
                    //     (packages/rightless/dashboards/src/extensions/state.ts:55-68) and
                    //     a listener set delivers in SUBSCRIPTION order
                    //     (packages/rightless/dashboards/src/core/listeners.ts:32-61). So
                    //     the `resetNamespace()` that blanked `chat.models` (core.ts:536-555,
                    //     models at :542) is always followed by the replacement attempt —
                    //     reaching this branch with `attempt === catalogSequence` cannot
                    //     happen, and reaching it with an older attempt is the covered case
                    //     above. A listener that THROWS does not break that ordering: the
                    //     set keeps delivering to the rest and only then reports
                    //     `listener-failed` (listeners.ts:45-68), so the replacement
                    //     attempt is never skipped silently. Pinned end-to-end by
                    //     ./source.test.ts 'a mode flip mid-catalog never leaves the picker
                    //     on the remembered model'.
                    // The one way the picker really does stick on the preset is an EMPTY
                    // catalog, and a malformed-but-200 discovery answer (the stale-deploy
                    // symptom) now throws instead: packages/underload/harness
                    // src/frontend/api.ts `listProviderModels`, reported by the catch below.
                    const ids = await streamClientFor(mode, base).catalog();
                    if (!alive) return;
                    if (attempt !== catalogSequence) return;
                    if (!epoch.namespaceCurrent(guard)) return;
                    // `catalog()` is already deduplicated and sorted by the STRIPPED
                    // model name, so the picker order and the fresh-browser default
                    // follow model names rather than organisation prefixes
                    // (services/provider.ts:135-153).
                    cells.models.set(Object.freeze([...ids]));
                    // Priority: remembered last-used model, else the first sorted
                    // catalog entry. The catalog default itself is NOT persisted â€”
                    // only explicit picks and models that produced a turn are
                    // remembered (:2776-2782) â€” so the adoption below writes the cell
                    // with the persistence subscription suppressed for exactly one
                    // change. A first-run browser therefore keeps following the
                    // catalog's own order until the operator actually chooses.
                    if (!cells.model.get()) {
                        const initial = readStoredModel() || ids[0] || '';
                        if (initial) adoptSilently(initial);
                    }
                } catch (reason) {
                    if (!alive) return;
                    if (attempt !== catalogSequence) return;
                    if (!epoch.namespaceCurrent(guard)) return;
                    // A failed catalog fetch surfaces in the banner as-is: the
                    // picker stays empty until the base is fixed, and a remembered
                    // model still unblocks sending.
                    const message = readableFailure(reason);
                    cells.error.set(message);
                    api.emit(CHAT_ERROR_EVENT, { message } satisfies NoticeEvent);
                }
            };

            // â€”â€”â€” commands â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”â€”
            api.command<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND, () => send());
            // Replace-only regeneration of one assistant turn. Deliberately NOT
            // wired through `send()`: no draft read/clear, no pending user bubble,
            // no append, and the write is position-local. It reuses the keyed
            // runtime's run/cancel/phase locks (see `regenerate`).
            api.command<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, (index) =>
                regenerate(index)
            );

            /**
             * Stop the ACTIVE conversation's run only.
             *
             * R3: a background A keeps streaming while the operator reads B; the
             * composer's stop control on B must not abort A, and an idle surface's
             * stop is a false no-op. `chat.message.cancel` therefore addresses the
             * run owning the ACTIVE key, never "whatever is in flight anywhere".
             */
            api.command<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND, () => {
                const current = runtime.run(runtime.activeKey());
                if (current === null) return false;
                // Flag first, then abort; a stop already landed is not a second one.
                return runtime.cancelRun(current);
            });

            // â€”â€”â€” reactive subscriptions (state is truth, events are live-only) â€”â€”
            // Mode / provider-base changes move the catalog: the same re-run rule
            // the oracle encoded in its effect deps ([providerUrl, offline,
            // settings().providerBase], :2794). A mode switch also detaches the
            // previous namespace's watch, whose poller must not resume here
            // (:2849, :3402-3404).
            const onModeChange = cells.mode.subscribe(() => {
                stopWatch();
                syncWatch();
                void refreshModels();
            });
            const onProviderBaseChange = cells.providerBase.subscribe(() => {
                void refreshModels();
            });
            // The watch target follows the sidebar rows and the opened session, so
            // a session switch or a settle anywhere in the graph re-derives it
            // without any cross-plugin call.
            const onSessionsChange = cells.sessions.subscribe(syncWatch);
            const onActiveSessionChange = cells.activeSessionId.subscribe(syncWatch);
            // Every model change re-persists the remembered selection, so a reload
            // preselects it (MODEL_STORAGE_KEY, :1787-1802). On change rather than
            // inside one command because several surfaces move the model (a catalog
            // default, a selected chat, a completed turn) and each of them must
            // persist through the same path.
            const onModelChange = cells.model.subscribe(() => {
                if (alive && !persistSuppressed) storeStoredModel(cells.model.get());
            });

            // Initial catalog load â€” the oracle's mount effect. Deferred one
            // microtask so `createChatDashboard()` stays synchronous and every
            // plugin stays registered before the first request leaves.
            queueMicrotask(() => {
                if (alive) void refreshModels();
            });

            return () => {
                alive = false;
                // The live targets belong to the dashboard being torn down: drop
                // them with the plugin. Every run's transport is aborted; the core
                // disposes the keyed store afterwards and revokes its preview URLs.
                cells.regeneratingIndex.set(null);
                stopWatch();
                onModeChange();
                onProviderBaseChange();
                onSessionsChange();
                onActiveSessionChange();
                onModelChange();
                for (const current of runtime.allRuns()) {
                    try {
                        current.controller?.abort();
                    } catch {
                        // Teardown: the request is being dropped anyway.
                    }
                }
            };
        }
    };
}

/** The default-configured source plugin (deployment defaults; see ./chat.ts). */
export const sourcePlugin: DashboardPlugin = createSourcePlugin();

// Kept for the type-level assertions in the tests: the cells the send pipeline
// writes are exactly the ones the composer and the status chip read.
export type SendWrittenCells = Pick<
    ChatCells,
    'status' | 'error' | 'draft' | 'attachments' | 'pending' | 'streaming' | 'transcript'
>;
