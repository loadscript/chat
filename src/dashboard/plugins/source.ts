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
import { listHarnessThreads, selectConversationThread } from '../../api/harness';
import { regenerateHarnessMessage } from '../../api/regenerate';
import { agentPrefixMessages } from '../../agents';
import {
    CHAT_ACTIVITY_SERVICE,
    CHAT_CELLS_SERVICE,
    CHAT_CONVERSATIONS_SERVICE,
    CHAT_EPOCH_SERVICE,
    CHAT_ERROR_EVENT,
    CHAT_MESSAGE_CANCEL_COMMAND,
    CHAT_MESSAGE_REGENERATE_COMMAND,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_PROVIDER_SERVICE,
    CHAT_SESSION_CREATED_EVENT,
    CHAT_SESSION_SELECTED_EVENT,
    CHAT_STATUS_STATE,
    CHAT_STREAM_CANCELLED_EVENT,
    CHAT_STREAMING_TURN_SENTINEL,
    CHAT_STREAM_COMPLETED_EVENT,
    CHAT_STREAM_DELTA_EVENT,
    CHAT_STREAM_STARTED_EVENT,
    CHAT_TRANSCRIPT_UPDATED_EVENT,
    CHAT_VOICE_STOP_COMMAND,
    PLUGIN_IDS,
    type ChatActivity,
    type ChatCells,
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

/** One in-flight stream, plus everything the cancel/rollback paths need. */
type InflightSend = {
    requestId: string;
    /** The surface the send started on (null = the new-chat surface). */
    sessionId: string | null;
    model: string;
    controller: AbortController | null;
    /** Set by `chat.message.cancel` so the settle takes the cancel branch. */
    cancelled: boolean;
};

/** The in-flight conversation the R14 poller follows (the oracle's `pendingConversationId`). */
type WatchTarget = {
    sessionId: string;
    store: ConversationStore;
    guard: ChatGuard;
    timer: ReturnType<typeof setInterval>;
};

export function createSourcePlugin(options: ChatPluginOptions = {}): DashboardPlugin {
    const config: ChatConfig = describeChatOptions(options);

    return {
        id: PLUGIN_IDS.chatSource,
        // The core plugin owns the cells and the epoch guard, and this setup reads
        // BOTH during setup (it subscribes to the cells and publishes facades over
        // them), so the edge is mandatory: `requires` is what makes a setup-time
        // service read defined rather than a lucky coincidence.
        requires: [PLUGIN_IDS.chatCore],
        setup(api) {
            const cells = api.getService<ChatCells>(CHAT_CELLS_SERVICE);
            const epoch = api.getService<ChatEpoch>(CHAT_EPOCH_SERVICE);
            const activity = api.getService<ChatActivity>(CHAT_ACTIVITY_SERVICE);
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
            let inflight: InflightSend | null = null;
            let requestSequence = 0;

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
                    // An ONGOING send on this very conversation owns the surface:
                    // its completion applies the canonical record, so adopting a
                    // pre-turn snapshot now would yank the in-flight bubbles away.
                    if (inflight !== null) return;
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
            const armWatch = (sessionId: string, store: ConversationStore): void => {
                if (watch !== null && watch.sessionId === sessionId) return;
                stopWatch();
                watch = {
                    sessionId,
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
                if (inflight !== null) return;
                const sessionId = cells.activeSessionId.get();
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
                    !isConversationPending(row.status)
                ) {
                    stopWatch();
                    return;
                }
                armWatch(
                    sessionId,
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
                const prompt = agent || leadsWithSystem ? '' : cells.systemDraft.get().trim();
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
             * Release the shared in-flight buffers, but ONLY while this request
             * still owns them: a superseded completion must never clear a newer
             * send's buffers (:2600-2604, :4089-4095).
             */
            const releaseBuffers = (requestId: string): void => {
                if (inflight === null || inflight.requestId !== requestId) return;
                inflight = null;
                cells.pending.set(null);
                cells.streaming.set('');
                // The in-place regeneration row unmounts with the buffer, and the
                // target index is only meaningful while that row is live: a later
                // turn must never be painted with the live row after a settle.
                cells.regeneratingIndex.set(null);
                // The live row unmounts with those two clears, and no stream is
                // running any more: its collapse sentinel goes with it. A normal
                // completion has already folded the settled turn it produced; this
                // covers stop, failure and any superseding settle.
                cells.collapsedTurns.set((previous) =>
                    previous.includes(CHAT_STREAMING_TURN_SENTINEL)
                        ? Object.freeze(
                              previous.filter((index) => index !== CHAT_STREAMING_TURN_SENTINEL)
                          )
                        : previous
                );
                activity.end('sending');
                // The send no longer owns the watch, so the state-derived rule gets
                // the last word: a row that is STILL 'pending' (a failed rollback
                // cleanup, a slow server settle) keeps being followed.
                syncWatch();
            };

            /**
             * Roll back the up-front 'pending' record a failed or stopped turn
             * created: a generation that never produced a reply must leave no
             * phantom conversation behind (the "saves nothing" contract,
             * :4113-4131). Best-effort: a failed cleanup leaves a tracked, empty
             * record the operator can delete by hand, and never surfaces a second
             * error over the real one.
             */
            const rollBackPendingRecord = async (
                store: ConversationStore,
                createdPending: string | null,
                guard: ChatGuard
            ): Promise<void> => {
                if (createdPending === null) return;
                try {
                    await store.remove(createdPending);
                } catch {
                    // Ignored on purpose (see the doc comment).
                }
                if (!alive || !epoch.namespaceCurrent(guard)) return;
                cells.sessions.set((previous) => removeSummary(previous, createdPending));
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

            const send = async (): Promise<void> => {
                if (!alive) return;
                // S1: put the microphone down BEFORE the draft is read (the oracle does
                // exactly this at :3874-3879), so the transcript written so far is the
                // text that gets sent and the engine cannot rewrite the composer during
                // the provider round-trip. See `haltVoiceSession` for why this is a call
                // and not only the `chat.stream.started` event.
                haltVoiceSession();
                const draftText = cells.draft.get();
                const text = draftText.trim();
                const chosenModel = cells.model.get();
                // A blank draft or an unselected model never reaches the network, a
                // second send cannot interleave into a running stream, and a prompt
                // blur save owns the conversation write until it completes
                // (:3882-3890 â€” the oracle read `savingSystemPrompt()`, which this
                // model expresses as the single 'saving' status label).
                if (!text || !chosenModel) return;
                if (inflight !== null || activity.isBusy('saving')) return;

                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';

                // ——— R4: freeze the attachment half of the draft —————————————
                // A read still in flight would submit a turn whose marker is in the
                // text but whose bytes are not: refuse it. The composer already
                // disables send; this is the programmatic-command guard.
                const draftAttachments = cells.attachments.get();
                if (hasAttachmentReads(draftAttachments)) {
                    const message = 'Wait for the attachments to finish reading before sending.';
                    if (alive) {
                        cells.error.set(message);
                        api.emit(CHAT_ERROR_EVENT, { message } satisfies NoticeEvent);
                    }
                    return;
                }
                // A marker the user deleted by hand must not leave an orphan payload
                // behind. Reconcile BEFORE building records, and tell the composer
                // (the cell write removes the chip too).
                //
                // EXACTLY-ONCE RULE: a marker duplicated in the text cannot map to
                // one record on the harness transport. Refuse the whole send with a
                // local reason and leave the draft/chips untouched, so the user can
                // remove the duplicate and press send again. Silently dropping the
                // record here would submit text that looks attached but is not.
                const reconciled = draftAttachmentsForText(draftText, draftAttachments);
                if (reconciled.duplicates.length > 0) {
                    const message = duplicateAttachmentMarkerMessage(reconciled.duplicates);
                    if (alive) {
                        cells.error.set(message);
                        api.emit(CHAT_ERROR_EVENT, { message } satisfies NoticeEvent);
                    }
                    return;
                }
                if (reconciled.removed.length > 0) {
                    releaseDraftAttachmentPreviews(reconciled.removed);
                    cells.attachments.set(Object.freeze(reconciled.kept));
                }
                const sentAttachments = reconciled.kept;
                let attachmentRecords: ChatAttachment[];
                try {
                    // `readyAttachmentPayload` projects the EXACT seven wire fields;
                    // preview URLs and every other UI-only member stay behind.
                    attachmentRecords = readyAttachmentPayload(sentAttachments);
                } catch (reason) {
                    const message = readableFailure(reason);
                    if (alive) {
                        cells.error.set(message);
                        api.emit(CHAT_ERROR_EVENT, { message } satisfies NoticeEvent);
                    }
                    return;
                }
                // OFFLINE has no attachment channel. Reject BEFORE the draft/pending
                // cells are cleared: nothing is sent, nothing is persisted, and the
                // composer keeps both text and attachments for an online retry.
                if (mode === 'offline' && attachmentRecords.length > 0) {
                    if (alive) {
                        cells.error.set(OFFLINE_ATTACHMENTS_MESSAGE);
                        api.emit(CHAT_ERROR_EVENT, {
                            message: OFFLINE_ATTACHMENTS_MESSAGE
                        } satisfies NoticeEvent);
                    }
                    return;
                }

                // Snapshot BEFORE the first await: the namespace the writes land
                // in, the surface the reply belongs to, and the staleness guard.
                const guard = epoch.capture();
                const startSessionId = cells.activeSessionId.get();
                const providerBase = cells.providerBase.get();
                const store = namespaceStore(config, mode, providerBase);
                const client = streamClientFor(mode, providerBase);

                requestSequence += 1;
                const requestId = `request-${requestSequence}`;
                const controller =
                    typeof AbortController === 'function' ? new AbortController() : null;
                inflight = {
                    requestId,
                    sessionId: startSessionId,
                    model: chosenModel,
                    controller,
                    cancelled: false
                };

                // Build the VISIBLE half synchronously, exactly as before: this is the
                // last read of the composer/transcript cells before any await, so a
                // navigation during the preload read below can never make this turn's
                // history belong to another chat.
                const { history, systemPrefix, baseMessages } = buildHistory(text, attachmentRecords);

                // ——— T2: the hidden preload source (OFFLINE only) —————————————
                // The binding is captured HERE, before the first await, and the
                // source is read through the pinned store only when a binding exists.
                // A missing/self reference aborts with a specific banner BEFORE the
                // composer is cleared or a pending bubble exists: the draft and the
                // attachments survive and the provider is never called. A turn with
                // no binding keeps the original same-tick pending bubble.
                const boundSourceId = boundPreloadSource(mode, startSessionId);
                let preloadBlock: readonly ChatMessage[] = emptyPreloadBlock();
                if (boundSourceId.length > 0 && startSessionId !== null) {
                    const preloaded = await resolvePreloadBlock(
                        startSessionId,
                        boundSourceId,
                        store
                    );
                    if (preloaded.problem !== '') {
                        // Drop the request slot this attempt just took (nothing was
                        // begun or published, so there is no buffer to release).
                        if (inflight !== null && inflight.requestId === requestId) inflight = null;
                        // F6 FAILURE TWIN: the read may fail after a SAME-MODE
                        // navigation, where the namespace is unchanged. The banner
                        // belongs to the surface that started the turn, so use the
                        // surface guard (not the namespace guard) exactly like the
                        // success path; the original target still sees the failure.
                        if (alive && epoch.surfaceCurrent(guard)) reportFailure(preloaded.problem);
                        return;
                    }
                    preloadBlock = preloaded.block;
                    // F6 POST-AWAIT SURFACE GUARD: the source read is the only new
                    // await before the composer/pending writes and the provider
                    // call. If the operator navigated away or flipped the mode while
                    // it ran, this turn is stale: abort WITHOUT touching the new
                    // surface (no pending bubble, no composer clear, no provider
                    // request) and release the request slot this attempt took.
                    if (!alive || !epoch.surfaceCurrent(guard)) {
                        if (inflight !== null && inflight.requestId === requestId) inflight = null;
                        return;
                    }
                }
                // The source block sits AFTER the target's own leading prompt
                // material (the agent block or draft prompt is ONE authored unit —
                // see `withChatPreload`) and BEFORE the target's visible history +
                // this turn. It is deliberately NOT folded into
                // `systemPrefix`/`baseMessages`: the persistence branches below
                // must write only the target's own rows.
                const outbound: ChatMessage[] = withChatPreload(
                    history,
                    preloadBlock,
                    systemPrefix.length
                );

                activity.begin('sending');
                cells.error.set('');
                // Hand the composer text + attachments to the pending bubble, then
                // clear both: the in-flight turn renders live, BEFORE persistence
                // (:3915-3918). `at` is the wall-clock submission instant the
                // loading affordance reports. Preview URLs stay ALIVE until the
                // settle, because a failure/cancel may restore this exact snapshot.
                const pendingTurn: ChatPendingTurn = Object.freeze({
                    text,
                    at: Date.now(),
                    ...(attachmentRecords.length > 0
                        ? { attachments: Object.freeze([...attachmentRecords]) }
                        : {})
                });
                cells.pending.set(pendingTurn);
                cells.streaming.set('');
                cells.draft.set('');
                cells.attachments.set(Object.freeze([]));

                /**
                 * Restore the sent composer snapshot after a failure/cancel — but
                 * ONLY while the composer is still untouched. A draft or attachment
                 * the user added while the reply was in flight is newer truth and
                 * must never be overwritten by the stale attempt. When restoring is
                 * not safe the snapshot's object URLs are released so they cannot
                 * leak for the rest of the page's life.
                 */
                const restoreComposerSnapshot = (): void => {
                    if (!alive || !epoch.surfaceCurrent(guard)) {
                        releaseDraftAttachmentPreviews(sentAttachments);
                        return;
                    }
                    const currentDraft = cells.draft.get();
                    const currentAttachments = cells.attachments.get();
                    if (currentDraft.length > 0 || currentAttachments.length > 0) {
                        releaseDraftAttachmentPreviews(sentAttachments);
                        return;
                    }
                    cells.draft.set(text);
                    cells.attachments.set(Object.freeze([...sentAttachments]));
                };

                // ONLINE new chat: create the record BEFORE generating, marked
                // 'pending', so the id exists (and is tracked) for the whole
                // generation window â€” that id is exactly what the poller watches,
                // and a reload during generation restores the chat instead of
                // losing it (:3961-3995). OFFLINE keeps the original order (create
                // after the stream): there is no server to poll, so the local
                // record is written settled. Declared outside the try so the
                // failure path can roll it back.
                let createdPending: string | null = null;
                // The id the completed turn belongs to (announced on the stream
                // events; '' only for an OFFLINE new chat, which has no id until
                // the pair is persisted).
                let announcedId = startSessionId ?? '';
                // The canonical settled record, kept for the summary/usage apply.
                let settled: ConversationRecord | null = null;

                try {
                    if (startSessionId === null && mode === 'online') {
                        const created = await store.create({
                            model: chosenModel,
                            status: 'pending'
                        });
                        createdPending = created.conversationId;
                        announcedId = created.conversationId;
                        if (alive && epoch.surfaceCurrent(guard)) {
                            // The pending row appears immediately: a record that
                            // starts EMPTY (the server derives the title from the
                            // completed pair) is still visible, tracked and pollable.
                            cells.sessions.set((previous) =>
                                mergeSummary(previous, summaryFromRecord(created))
                            );
                        }
                        // No poller: an online in-flight turn is followed by the
                        // update stream this send opens, and `syncWatch` keeps
                        // the timer down in this mode.
                    } else if (startSessionId !== null && mode === 'online') {
                        // An ongoing request on an already-tracked conversation: the
                        // record is not marked pending (its history is only rewritten
                        // when the turn completes), but the id is still watched for
                        // the duration of the request, exactly like the create path.
                        // The stream owns the settlement here, so no timer is
                        // armed for the conversation this send is running in.
                    }

                    const started: StreamStartedEvent = { sessionId: announcedId, requestId };
                    api.emit(CHAT_STREAM_STARTED_EVENT, started);

                    // No silent call to the default app server in offline mode: a
                    // blank base rejects with the configuration explanation.
                    if (mode === 'offline' && providerBase.trim().length === 0) {
                        throw new Error(OFFLINE_BASE_REQUIRED);
                    }

                    // Per-token snapshot: live deltas land in `chat.streaming` ONLY
                    // while this send's surface is still current â€” a stream whose
                    // mode or session was switched away settles silently, its
                    // persisted record staying in the captured namespace
                    // (:3908-3914). `stream()` builds the OpenAI-compatible payload
                    // `{ model, stream: true, stream_options: { include_usage: true },
                    // messages }` (api/provider.ts:146-151) and hands back the
                    // ACCUMULATED text plus the final usage frame.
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
                        onDelta: (accumulated: string): void => {
                            if (!alive || !epoch.surfaceCurrent(guard)) return;
                            cells.streaming.set(accumulated);
                            const delta: StreamDeltaEvent = {
                                sessionId: announcedId,
                                requestId,
                                text: accumulated
                            };
                            api.emit(CHAT_STREAM_DELTA_EVENT, delta);
                        }
                    });

                    // A stopped stream RESOLVES (it does not reject) with whatever
                    // text arrived. Nothing is persisted: the operator pressed stop,
                    // so the draft goes back into the composer for a retry.
                    if (inflight?.cancelled === true || result.aborted) {
                        await rollBackPendingRecord(store, createdPending, guard);
                        stopWatch();
                        if (alive && epoch.surfaceCurrent(guard)) {
                            const cancelled: StreamCancelledEvent = {
                                sessionId: announcedId,
                                requestId,
                                text: result.content
                            };
                            api.emit(CHAT_STREAM_CANCELLED_EVENT, cancelled);
                            restoreComposerSnapshot();
                        } else {
                            // Detached surface/namespace: the snapshot cannot be
                            // restored anywhere, so its preview URLs are released.
                            releaseDraftAttachmentPreviews(sentAttachments);
                        }
                        releaseBuffers(requestId);
                        return;
                    }

                    // Per-message attribution: the assistant turn records the model
                    // that produced it, so every response stays marked after reload
                    // (:4011-4013). `usage` is attached only when the provider
                    // reported it â€” a gateway with no usage frame must not overwrite
                    // the record's aggregate with an explicit undefined (:4029).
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
                        // New chat: reuse the pending record created above when
                        // there was one, otherwise create now (the offline path),
                        // then append the completed pair. The conversation started
                        // EMPTY, so the append order is exactly
                        // [system?, user, assistant].
                        conversationId =
                            createdPending ??
                            (await store.create({ model: chosenModel })).conversationId;
                        settled = await store.append(conversationId, {
                            messages: [...systemPrefix, userMessage, assistantMessage],
                            model: chosenModel,
                            ...usageInput
                        });
                    } else if (systemPrefix.length > 0 && mode !== 'online') {
                        // An existing chat gaining its FIRST leading block: an
                        // append can only attach to the END, so the whole history is
                        // replaced through the identified PUT to keep the block at
                        // index 0 (an agent block also drops the record's previous
                        // system turn) (:4032-4042).
                        //
                        // OFFLINE ONLY. Online the server owns the transcript: the
                        // run already appended the turn, and the leading prompt is
                        // the session's agent INSTRUCTION (plugins/system-prompt.ts),
                        // not a transcript entry. A whole-history PUT here would
                        // rewrite the committed conversation from the client's copy.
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
                        // Regular turn on an existing chat: append the completed
                        // pair; the facade answers with the canonical record.
                        settled = await store.append(conversationId, {
                            messages: [userMessage, assistantMessage],
                            model: chosenModel,
                            ...usageInput
                        });
                    }
                    announcedId = settled.conversationId;

                    // A completed turn makes this model the browser's remembered
                    // last-used one, mode-agnostic: remembered models survive mode
                    // switches by design (:4081-4083).
                    storeStoredModel(chosenModel);

                    // The request is over: stop watching the id, and settle the
                    // sidebar row to the canonical record. The row is refreshed in
                    // the SENDING namespace even when the operator navigated away,
                    // so the completed turn stays discoverable there (:4096-4105).
                    if (watch !== null && watch.sessionId === settled.conversationId) stopWatch();
                    if (alive && epoch.namespaceCurrent(guard)) {
                        const summary = summaryFromRecord(settled);
                        cells.sessions.set((previous) => mergeSummary(previous, summary));
                        const created: SessionCreatedEvent = {
                            sessionId: summary.conversationId,
                            title: summary.title
                        };
                        api.emit(CHAT_SESSION_CREATED_EVENT, created);
                    }

                    // SURFACE + EPOCH GUARD: the fresh record applies ONLY while the
                    // operator has not navigated away and the mode has not changed
                    // (:4053-4080). Applying it to a switched-away chat would yank
                    // the view back to the sending conversation; the storage write
                    // above already landed in the sending namespace, so no history
                    // is lost. The surface writes happen as ONE batch, with the
                    // session id written LAST because adopting a new-chat record into
                    // a session is itself a surface switch (it bumps the guard).
                    if (alive && epoch.surfaceCurrent(guard)) {
                        const messages: readonly ChatMessage[] = Object.freeze([...settled.messages]);
                        cells.transcript.set(messages);
                        // The default fold keeps every turn but the newest assistant
                        // reply folded. A reply the operator folded WHILE it streamed
                        // keeps that fold now that it is a real row: the live row's
                        // sentinel is translated to the settled assistant index, and
                        // `releaseBuffers` drops the sentinel afterwards.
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
                        // The draft prompt is now persisted (or was never needed):
                        // clear it and its editor, returning the system turn to the
                        // persisted message's chrome.
                        cells.systemDraft.set('');
                        cells.editingSystem.set(false);
                        cells.editingIndex.set(null);
                        if (cells.activeSessionId.get() !== settled.conversationId) {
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

                    releaseBuffers(requestId);
                    // The turn is committed: the draft snapshot's object URLs have
                    // no reader anywhere (the composer was cleared, history renders
                    // recorded bytes via data URLs), so release them now.
                    releaseDraftAttachmentPreviews(sentAttachments);
                    const completed: StreamCompletedEvent = {
                        sessionId: announcedId,
                        requestId,
                        text: result.content
                    };
                    api.emit(CHAT_STREAM_COMPLETED_EVENT, completed);
                } catch (reason) {
                    // EPOCH GUARD: failures (including the offline blank-endpoint
                    // rejection) surface in the banner only in the namespace that
                    // sent â€” the NEW mode's banner and draft must not receive the
                    // stale operation's error (:4107-4144).
                    const senderStillCurrent = alive && epoch.namespaceCurrent(guard);
                    if (createdPending !== null) {
                        await rollBackPendingRecord(store, createdPending, guard);
                    }
                    if (
                        senderStillCurrent &&
                        watch !== null &&
                        watch.sessionId === (createdPending ?? startSessionId)
                    ) {
                        // The request is over (and its record may be gone).
                        stopWatch();
                    }
                    if (senderStillCurrent) {
                        const message = readableFailure(reason);
                        cells.error.set(message);
                        const failure: NoticeEvent = { message };
                        api.emit(CHAT_ERROR_EVENT, failure);
                        // Restore the draft + attachments so a failed stream can be
                        // retried without re-attaching — only on the surface that
                        // sent it, and only while that composer is still untouched
                        // (see `restoreComposerSnapshot`). Detached settle paths
                        // release the snapshot's preview URLs instead.
                        if (epoch.surfaceCurrent(guard)) restoreComposerSnapshot();
                        else releaseDraftAttachmentPreviews(sentAttachments);
                    } else {
                        // The namespace switched (or the dashboard was disposed)
                        // while the request ran: the composer cell that was cleared
                        // at send time belongs to the OTHER namespace now and must
                        // not receive this snapshot. Nothing can reach these object
                        // URLs any more, so release them HERE — the pre-fix path only
                        // released inside `senderStillCurrent`, leaking every preview
                        // of a request that failed after a mode switch.
                        releaseDraftAttachmentPreviews(sentAttachments);
                    }
                    releaseBuffers(requestId);
                }
            };

            // ——— regenerate one assistant turn IN PLACE (W3) ————————————————————
            // Replace-only: the target's own row is rewritten and every later row
            // stays exactly as it was. The model context is ONLY the transcript
            // before the target — offline `slice(0, index)`, online the server's
            // raw-transcript rule ("entries before this one") reached through the
            // regenerate route. No alternate versions, no fork, no pending user
            // bubble, and the composer draft/attachments are never read or written.
            //
            // ONE GENERATION AT A TIME: this reuses the send flow's `inflight`
            // slot, activity label, AbortController, epoch guard, namespace store
            // and release discipline, so a send and a regeneration can never run
            // together and `chat.message.cancel` stops either one.
            const regenerate = async (index: number): Promise<void> => {
                if (!alive) return;
                // Same refusal as send(): a second generation would interleave
                // its deltas into the shared buffer, and a storage save owns the
                // record until it settles.
                if (inflight !== null || activity.isBusy('saving')) return;

                const transcript = cells.transcript.get();
                const target = transcript[index];
                // The control only renders on assistant rows (MessageTurn); this is
                // the programmatic guard. A stale index (row deleted, role switched,
                // out of range) is a silent no-op, like a blank send.
                if (target === undefined || target.role !== 'assistant') return;

                const chosenModel = cells.model.get();
                // The send flow also refuses with no selected model. Online the
                // route could inherit the session model, but the UI's contract is
                // "regenerate with the selected model", so a blank pick is a no-op.
                if (!chosenModel) return;

                // Both transports persist against ONE conversation: online the
                // harness session, offline the local record. The new-chat surface
                // has no address to rewrite.
                const startSessionId = cells.activeSessionId.get();
                if (startSessionId === null) {
                    const message = 'Open a conversation before regenerating a message.';
                    if (alive) {
                        cells.error.set(message);
                        api.emit(CHAT_ERROR_EVENT, { message } satisfies NoticeEvent);
                    }
                    return;
                }

                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';
                const providerBase = cells.providerBase.get();
                // Same refusal as send(): OFFLINE never dials the default app
                // server, and the banner carries the configuration explanation.
                if (mode === 'offline' && providerBase.trim().length === 0) {
                    if (alive) {
                        cells.error.set(OFFLINE_BASE_REQUIRED);
                        api.emit(CHAT_ERROR_EVENT, {
                            message: OFFLINE_BASE_REQUIRED
                        } satisfies NoticeEvent);
                    }
                    return;
                }

                // Snapshot BEFORE the first await: the namespace the offline write
                // lands in, the surface the live row belongs to, and the transcript
                // the replacement is built from. Later rows are copied from THIS
                // snapshot, so regeneration can never reorder or rewrite them.
                const guard = epoch.capture();
                const store = namespaceStore(config, mode, providerBase);
                const client = streamClientFor(mode, providerBase);

                requestSequence += 1;
                const requestId = `request-${requestSequence}`;
                const controller =
                    typeof AbortController === 'function' ? new AbortController() : null;
                inflight = {
                    requestId,
                    sessionId: startSessionId,
                    model: chosenModel,
                    controller,
                    cancelled: false
                };

                // ——— T2: the hidden preload source (OFFLINE only) —————————————
                // The regenerated row's context is the transcript BEFORE it; the
                // source block is prepended to that same context (after the target's
                // own leading system turns). The binding is captured before any await
                // and the source is read through the pinned store only when one
                // exists — a missing source aborts before the live row exists, so
                // nothing is persisted, the target and every later row stay
                // untouched, and the provider is not called.
                const boundSourceId = boundPreloadSource(mode, startSessionId);
                let preloadBlock: readonly ChatMessage[] = emptyPreloadBlock();
                if (boundSourceId.length > 0) {
                    const preloaded = await resolvePreloadBlock(
                        startSessionId,
                        boundSourceId,
                        store
                    );
                    if (preloaded.problem !== '') {
                        if (inflight !== null && inflight.requestId === requestId) inflight = null;
                        // F6 FAILURE TWIN: the read may fail after a SAME-MODE
                        // navigation, where the namespace is unchanged. The banner
                        // belongs to the surface that started the turn, so use the
                        // surface guard (not the namespace guard) exactly like the
                        // success path; the original target still sees the failure.
                        if (alive && epoch.surfaceCurrent(guard)) reportFailure(preloaded.problem);
                        return;
                    }
                    preloadBlock = preloaded.block;
                    // F6 POST-AWAIT SURFACE GUARD: same rule as the send. A source
                    // read that outlived the surface must not mount a live row or
                    // call the provider for the conversation the operator left.
                    if (!alive || !epoch.surfaceCurrent(guard)) {
                        if (inflight !== null && inflight.requestId === requestId) inflight = null;
                        return;
                    }
                }

                activity.begin('sending');
                cells.error.set('');
                // The target owns the live row: TranscriptStream swaps the persisted
                // turn at this index for the streaming one and suppresses the tail
                // row. `pending` is deliberately untouched — no user bubble exists.
                cells.regeneratingIndex.set(index);
                cells.streaming.set('');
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

                // Per-token snapshots land only while THIS surface is current, the
                // same detach rule the send uses; the server-side (online) or local
                // (offline) write still completes in its captured conversation.
                const onDelta = (accumulated: string): void => {
                    if (!alive || !epoch.surfaceCurrent(guard)) return;
                    cells.streaming.set(accumulated);
                    const delta: StreamDeltaEvent = {
                        sessionId: announcedId,
                        requestId,
                        text: accumulated
                    };
                    api.emit(CHAT_STREAM_DELTA_EVENT, delta);
                };
                // A provider `reset` frame discards the text accumulated so far: the
                // live row goes back to its loading state, and observers get a ''
                // delta rather than a stale snapshot.
                const onReset = (): void => {
                    if (!alive || !epoch.surfaceCurrent(guard)) return;
                    cells.streaming.set('');
                    const delta: StreamDeltaEvent = {
                        sessionId: announcedId,
                        requestId,
                        text: ''
                    };
                    api.emit(CHAT_STREAM_DELTA_EVENT, delta);
                };

                // The replacement row. `included: false` is durable state of the row
                // being replaced (the transcript `+` placeholder), so it survives a
                // rewrite of that same row; nothing else about the target is kept
                // (a regenerated reply is a NEW assistant message).
                const replacementOf = (content: string, model: string): ChatMessage => ({
                    role: 'assistant',
                    content,
                    ...(model ? { model } : {}),
                    ...(target.included === false ? { included: false } : {})
                });

                // Every success path emits this text as the completed frame; an
                // abort returns early (cancel branch) and never reaches it.
                let settledText = '';
                // A `done` whose follow-up canonical read failed. The banner is
                // emitted AFTER `chat.stream.completed` because that event is the
                // notices plugin's "success clears the banner" signal — setting it
                // before the completion would make the failure vanish instantly.
                let postSuccessFailure = '';

                try {
                    if (mode === 'offline') {
                        // EXACTLY the preceding transcript: no target row, no later
                        // row, no rebuilt agent/system prefix — plus the target's
                        // hidden preload block, which the server-side route would
                        // have resolved from the same stored binding. This mirrors
                        // the online route's "entries before this one" rule locally.
                        const result = await client.stream({
                            model: chosenModel,
                            messages: withChatPreload(transcript.slice(0, index), preloadBlock),
                            ...(controller ? { signal: controller.signal } : {}),
                            onDelta
                        });

                        // A stop RESOLVES with the partial text. Nothing is persisted:
                        // the target and every later row stay exactly as they were.
                        if (inflight?.cancelled === true || result.aborted) {
                            if (alive && epoch.surfaceCurrent(guard)) {
                                const cancelled: StreamCancelledEvent = {
                                    sessionId: announcedId,
                                    requestId,
                                    text: result.content
                                };
                                api.emit(CHAT_STREAM_CANCELLED_EVENT, cancelled);
                            }
                            releaseBuffers(requestId);
                            return;
                        }

                        settledText = result.content;
                        // Replace ONLY the target. A whole-array PUT is the local
                        // store's existing history-write path, and the only one that
                        // can rewrite a middle row.
                        //
                        // COMPLETION-TIME SAFETY CHECK: the stream can run for a long
                        // time, and localStorage is shared with every other tab. The
                        // transcript commands are blocked while `regeneratingIndex`
                        // is set, but an out-of-band write (another tab, a storage
                        // event) is not. Re-read the canonical local record and
                        // refuse to apply the snapshot if ANY row moved — the target
                        // included. Writing the stale snapshot here is exactly how a
                        // later turn the reviewer deleted was resurrected.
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
                            // The record vanished while generating: nothing to
                            // position-locally replace, and re-creating it from the
                            // snapshot would resurrect a deleted conversation.
                            throw new Error(CONVERSATION_MISSING_WHILE_REGENERATING);
                        }
                        if (!sameConversationMessages(current.messages, transcript)) {
                            throw new Error(CONVERSATION_CHANGED_WHILE_REGENERATING);
                        }
                        const record = await store.replace(startSessionId, {
                            messages: [...messages]
                        });

                        // Adopt the array we wrote (not the record's copy) so later
                        // rows stay byte-identical in the UI even when the local
                        // validator normalizes a stored body on the way through.
                        if (alive && epoch.surfaceCurrent(guard)) {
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
                        // Resolve the host thread that holds this conversation; the
                        // regenerate client maps the PROJECTED index to the durable
                        // message id itself (it re-reads the raw transcript).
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
                            // The displayed target's content is the stale-selection
                            // guard: the route re-reads the raw transcript, and if
                            // another tab replaced this row in between, the same
                            // projected index would address a DIFFERENT answer. The
                            // client refuses before POSTing in that case.
                            expectedContent: target.content,
                            ...(controller ? { signal: controller.signal } : {}),
                            onDelta,
                            onReset
                        });

                        // A stop can land AFTER the server committed but before the
                        // client read `done`; the abort is then too late to undo the
                        // replacement. Re-read the canonical conversation and adopt
                        // it when this surface is still current: a re-read when the
                        // server never wrote returns the unchanged history, so this
                        // is safe either way. Best-effort — a failed read keeps the
                        // pre-request transcript and the cancel still settles.
                        if (inflight?.cancelled === true || result.aborted) {
                            try {
                                const record = await store.read(startSessionId);
                                if (alive && epoch.surfaceCurrent(guard)) {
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
                            if (alive && epoch.surfaceCurrent(guard)) {
                                const cancelled: StreamCancelledEvent = {
                                    sessionId: announcedId,
                                    requestId,
                                    text: result.content
                                };
                                api.emit(CHAT_STREAM_CANCELLED_EVENT, cancelled);
                            }
                            releaseBuffers(requestId);
                            return;
                        }

                        settledText = result.content;
                        // The server already wrote the replacement into the raw
                        // transcript (later entries preserved). Adopt the canonical
                        // re-read; a whole-history PUT must never happen online.
                        try {
                            const record = await store.read(startSessionId);
                            if (alive && epoch.surfaceCurrent(guard)) {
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
                            // `done` landed but the follow-up read failed. Losing the
                            // whole transcript would be worse than a one-row local
                            // patch: apply the streamed result to the target and
                            // surface the read failure. Later rows still come from
                            // the pre-request snapshot, so they cannot be disturbed.
                            const message = readableFailure(reason);
                            if (alive && epoch.surfaceCurrent(guard)) {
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
                                // Recorded, then surfaced after the completed event
                                // (see `postSuccessFailure`); the transcript patch
                                // above already kept the target and later rows.
                                postSuccessFailure = message;
                            }
                        }
                    }

                    releaseBuffers(requestId);
                    const completed: StreamCompletedEvent = {
                        sessionId: announcedId,
                        requestId,
                        text: settledText
                    };
                    api.emit(CHAT_STREAM_COMPLETED_EVENT, completed);
                    // The read failure is surfaced AFTER the completion's
                    // "clear the banner" signal (notices plugin), so the operator
                    // sees the report instead of an instantly erased line.
                    if (postSuccessFailure !== '' && alive && epoch.namespaceCurrent(guard)) {
                        cells.error.set(postSuccessFailure);
                        api.emit(CHAT_ERROR_EVENT, {
                            message: postSuccessFailure
                        } satisfies NoticeEvent);
                    }
                } catch (reason) {
                    // FAILURE leaves the target and every later row untouched:
                    // offline nothing was persisted, online the server never
                    // reported `done`. The banner follows the send's namespace
                    // rule — only the namespace that started the request sees it.
                    if (alive && epoch.namespaceCurrent(guard)) {
                        const message = readableFailure(reason);
                        cells.error.set(message);
                        api.emit(CHAT_ERROR_EVENT, { message } satisfies NoticeEvent);
                    }
                    releaseBuffers(requestId);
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
            // no append, and the write is position-local. It reuses the shared
            // inflight/cancel/guard buffers (see `regenerate`).
            api.command<number, Promise<void>>(CHAT_MESSAGE_REGENERATE_COMMAND, (index) =>
                regenerate(index)
            );

            api.command<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND, () => {
                const current = inflight;
                if (current === null) return false;
                // A stop that already landed is not a second stop: the control is
                // winding the stream down, and reporting true again would let a
                // double-click claim it had cancelled something new.
                if (current.cancelled) return false;
                // Flag FIRST, so the settle recognises the abort as a user stop
                // rather than a provider failure even if the rejection wins the
                // race; then cancel the request itself.
                current.cancelled = true;
                try {
                    current.controller?.abort();
                } catch {
                    // A transport without abort support still resolves; the flag
                    // keeps the settle on the cancel branch.
                }
                return true;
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
                // The live target belongs to the dashboard being torn down: drop
                // it with the plugin (a detached settle returns early at
                // `releaseBuffers`, so it cannot clear this itself).
                cells.regeneratingIndex.set(null);
                stopWatch();
                onModeChange();
                onProviderBaseChange();
                onSessionsChange();
                onActiveSessionChange();
                onModelChange();
                const current = inflight;
                inflight = null;
                try {
                    current?.controller?.abort();
                } catch {
                    // Teardown: the request is being dropped anyway.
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
