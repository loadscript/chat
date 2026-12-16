// Chat CORE plugin: the whole `chat.*` state graph, in one registration site.
//
// WHY ONE PLUGIN OWNS EVERY CELL (and why the sibling chat plugins never call
// `api.state()` for a `chat.*` id): registration is setup-scoped AND the id space
// is global — `duplicate-state` is thrown at the second claim, and a plugin that
// throws during setup discards the whole dashboard (packages/rightless/dashboards/
// src/dashboard.ts:234-244, 'setup-failed'). So exactly one plugin may register
// the 30 cells, and every other chat plugin reaches them through the
// `chat.cells` service this file publishes (see CHAT_CELLS_SERVICE in
// ../contract.ts for why a service is the only available seam: the plugin API has
// no state READER).
//
// WHAT ELSE LIVES HERE:
//   1. the epoch guard (R7). The mode cell and the active-session cell each carry
//      a monotonic counter; every long-running flow in sessions/source/
//      transcript/system-prompt snapshots the pair before its first await and
//      drops its whole settle when the pair no longer matches. Ported from
//      components/ChatAssistantApp.tsx:2612-2624 (`modeEpoch`) plus the surface
//      identity the same component tracked with `activeSend.conversationId`
//      (:3903, :4066-4067) and `pendingConversationId` (:2611).
//      Bumped from a SUBSCRIPTION on the cells, not from a command: several
//      workers may write `chat.mode`/`chat.activeSessionId` (settings, session
//      list, add-on plugins) and the guard must not depend on which of them won
//      the command id. `chat.mode.set`/`chat.providerBase.set` themselves stay
//      with the settings surface — this plugin only reacts to the value landing.
//   2. the derived `chat.turns` writer. `chat.transcript` is the wire truth;
//      `chat.turns` is what the list paints (transcript + collapse set + the open
//      inline editor). It is recomputed here and written ONCE, so a component
//      never joins those cells itself — a fresh array per render breaks
//      useSyncExternalStore's snapshot-identity rule (see ../state-hooks.ts:17-24).
//   3. the pure domain helpers the other chat plugins share (summary projection,
//      default-collapse rule, agent prefix resolution, remembered-model storage).
//      They are exported as plain functions, not services: they are deterministic,
//      stateless and typechecked at import.
//
// NO REACT, NO JSX, NO fetch IN THIS FILE. Side effects at setup are limited to
// reading persisted browser state (settings / remembered model / registries) —
// the same reads the pre-rebuild component performed in its mount effects
// (components/ChatAssistantApp.tsx:2454, :2742, :2900).
import { arrayEach } from '@presource/core';
import type { DashboardPlugin, DashboardState } from '@rightless/dashboards';
import { readStoredAgents, type AgentDefinition, type ToolDefinition } from '../../agents';
import { harnessApiRoot, harnessApiRootSetting } from '../../api/harness';
import { loadAssistantSettings, saveAssistantSettings } from '../../api/offline';
import { isExcludedChatMessage } from '../../api/conversation';
import type { ConversationRecord, ConversationSummary } from '../../api/conversation';
import { createToolStore } from '../services/registries';
import { createChatRuntime, isNewSurface, type ChatRuntime } from '../runtime';
import { releaseAttachmentPreview } from '../attachments';
import {
    CHAT_ACTIVITY_SERVICE,
    CHAT_AGENT_STATE,
    CHAT_AGENTS_STATE,
    CHAT_ACTIVE_AGENT_STATE,
    CHAT_ACTIVE_SESSION_STATE,
    CHAT_ACTIVE_TOOL_STATE,
    CHAT_ASIDE_OPEN_STATE,
    CHAT_ATTACHMENTS_STATE,
    CHAT_AUTOSCROLL_STATE,
    CHAT_CELLS_SERVICE,
    CHAT_COLLAPSED_TURNS_STATE,
    CHAT_DRAFT_STATE,
    CHAT_DRAWER_OPEN_STATE,
    CHAT_EDITING_INDEX_STATE,
    CHAT_EPOCH_SERVICE,
    CHAT_EDITING_SYSTEM_STATE,
    CHAT_ERROR_STATE,
    CHAT_HARNESS_BASE_STATE,
    CHAT_LISTENING_STATE,
    CHAT_MODEL_STATE,
    CHAT_MODELS_STATE,
    CHAT_MODE_STATE,
    CHAT_PENDING_STATE,
    CHAT_PROVIDER_BASE_STATE,
    CHAT_REGENERATING_INDEX_STATE,
    CHAT_RUNTIME_SERVICE,
    CHAT_SESSIONS_STATE,
    CHAT_SIDEBAR_TAB_STATE,
    CHAT_STATUS_STATE,
    CHAT_STREAMING_STATE,
    CHAT_SYSTEM_DRAFT_STATE,
    CHAT_TOOLS_STATE,
    CHAT_TRANSCRIPT_STATE,
    CHAT_TURNS_STATE,
    CHAT_USAGE_STATE,
    PLUGIN_IDS,
    type ChatCells,
    type ChatDraftAttachment,
    type ChatMode,
    type ChatPendingTurn,
    type ChatRole,
    type ChatSession,
    type ChatStatus,
    type ChatTranscript,
    type ChatTurn,
    type ChatUsage,
    type SidebarTab
} from '../contract';
// The core registers NO components: the region contributions live in
// ./surfaces.ts, which keeps this file React-free (see the header note).

// The option shape and its resolver live in ./options (the URLs are deployment
// configuration, never literals); they are re-exported here so `composition.ts`
// and the sibling chat plugins have one import path.
import { describeChatOptions, type ChatConfig, type ChatPluginOptions } from './options';

export type { ChatConfig, ChatPluginOptions };

// ——— Remembered model (browser chrome state, NOT a dashboard cell) ——————————————
// The pre-rebuild UI persisted the last model actually used under this exact key
// (components/ChatAssistantApp.tsx:1742, :1787-1802) and the rebuilt UI keeps the
// key, so an upgrade restores the same selection with no migration.
export const MODEL_STORAGE_KEY = 'chat-assistant:model';

// Storage is best-effort everywhere in this package: a locked-down or
// embedded browser degrades to session-only selection instead of failing the
// dashboard (components/ChatAssistantApp.tsx:1785-1801).
export const readStoredModel = (): string => {
    try {
        return window.localStorage.getItem(MODEL_STORAGE_KEY) ?? '';
    } catch {
        return '';
    }
};

export const storeStoredModel = (id: string): void => {
    try {
        // A blank selection is never written: it would erase the remembered
        // model of a session that simply has not picked one yet.
        if (id) window.localStorage.setItem(MODEL_STORAGE_KEY, id);
    } catch {
        // Persistence is best-effort; the in-session selection still stands.
    }
};

// ——— Shared pure helpers ———————————————————————————————————————————————————————

/**
 * Compact sidebar projection of a full record (`chat.sessions` row).
 * `messageCount` is read from the MESSAGES, not the record field, exactly as the
 * oracle did (components/ChatAssistantApp.tsx:2340-2348), so a server that
 * reports a stale count still renders the true length.
 * Frozen copy: the cell holds readonly rows, and the same object is handed to the
 * sessions cell AND to the emitted events, so nobody may mutate it afterwards.
 */
export const summaryFromRecord = (record: ConversationRecord): ChatSession => {
    const summary: ConversationSummary = {
        conversationId: record.conversationId,
        title: record.title,
        model: record.model,
        status: record.status,
        messageCount: record.messages.length,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt
    };
    return Object.freeze(summary);
};

/**
 * Insert-or-replace one summary in the session list (pure).
 * The oracle's rule: an existing row is replaced IN PLACE (the sidebar order is
 * the server's most-recent-first order and must not jitter), a new row is
 * PREPENDED because it is the newest activity
 * (components/ChatAssistantApp.tsx:3277-3281, :4097-4102).
 */
export const mergeSummary = (
    list: readonly ChatSession[],
    summary: ChatSession
): readonly ChatSession[] => {
    const exists = list.some((chat) => chat.conversationId === summary.conversationId);
    if (!exists) return Object.freeze([summary, ...list]);
    return Object.freeze(
        list.map((chat) => (chat.conversationId === summary.conversationId ? summary : chat))
    );
};

/** Drop one summary from the session list (pure; used by delete and by rollback). */
export const removeSummary = (
    list: readonly ChatSession[],
    sessionId: string
): readonly ChatSession[] => Object.freeze(
    list.filter((chat) => chat.conversationId !== sessionId)
);

/**
 * Indices that start COLLAPSED when a record loads or replaces the history: every
 * turn except the LATEST assistant reply (questions and prompts fold to one-line
 * previews; the newest answer is the one turn worth reading). A record with no
 * assistant reply collapses everything (components/ChatAssistantApp.tsx:2355-2366).
 */
export const defaultCollapsedIndices = (transcript: ChatTranscript): readonly number[] => {
    let latestAssistantIndex = -1;
    arrayEach([...transcript], ({ index, value }) => {
        if (value.role === 'assistant') latestAssistantIndex = index;
    });
    const indices: number[] = [];
    arrayEach([...transcript], ({ index, value }) => {
        if (index !== latestAssistantIndex) indices.push(index);
    });
    return Object.freeze(indices);
};

/**
 * The view model the transcript list paints: one row per TRANSCRIPT message,
 * joined with the collapse set and the open inline editor.
 * `index` stays the transcript position (the `message-turn-{index}` testid
 * suffix), so the -1 system-prompt DRAFT row is deliberately NOT part of this
 * list: it is its own surface (testid `system-prompt-turn`) driven by
 * `chat.systemDraft` / `chat.editingSystem`, with -1 as its sentinel inside
 * `chat.collapsedTurns` only.
 * Every row is frozen with a fresh (but reference-stable per input) message
 * handle: change detection on `chat.turns` is reference-based, so the writer
 * below compares rows and skips equal writes.
 */
export const buildTurns = (
    transcript: ChatTranscript,
    collapsedTurns: readonly number[],
    editingIndex: number | null
): readonly ChatTurn[] => {
    const turns: ChatTurn[] = [];
    arrayEach([...transcript], ({ index, value }) => {
        const role: ChatRole = value.role;
        turns.push(
            Object.freeze({
                index,
                message: value,
                role,
                collapsed: collapsedTurns.includes(index),
                editing: editingIndex === index,
                // Storage-only per-message attribution; '' when the record (or an
                // older row) never carried a producing model.
                model: value.model ?? ''
            })
        );
    });
    return Object.freeze(turns);
};

/** Two derived turn lists are equal when every row agrees field-by-field. */
const sameTurns = (previous: readonly ChatTurn[], next: readonly ChatTurn[]): boolean => {
    if (previous === next) return true;
    if (previous.length !== next.length) return false;
    for (let index = 0; index < next.length; index += 1) {
        const left = previous[index];
        const right = next[index];
        if (left === right) continue;
        if (
            left.index !== right.index ||
            left.message !== right.message ||
            left.role !== right.role ||
            left.collapsed !== right.collapsed ||
            left.editing !== right.editing ||
            left.model !== right.model
        ) {
            return false;
        }
    }
    return true;
};

/**
 * The refcounted busy tracker behind `chat.status` (CHAT_ACTIVITY_SERVICE).
 *
 * WHY A REFCOUNT AND NOT A PLAIN WRITE: `chat.status` is ONE cell with the four
 * documented labels, while the pre-rebuild UI tracked six booleans
 * (`loading`, `deleting`, `savingEdit`, `savingTitle`, `savingSystemPrompt`,
 * `activeSend` — components/ChatAssistantApp.tsx:2577-2605). With one label and no
 * count, a session listing and a send race each other's write: the surface either
 * shows a spinner after the last flow finished or drops it while one still runs.
 * The tracker publishes the STRONGEST active phase ('sending' > 'saving' >
 * 'loading', because a stream is what the composer's stop control keys off) and
 * returns to 'idle' only when the last flow in every phase has left. Writes are
 * idempotent, so a re-publish of the same label is a SameValueZero no-op and never
 * notifies subscribers.
 */
export const createChatActivity = (status: DashboardState<ChatStatus>): ChatActivity => {
    // Strongest first: the publish below takes the first phase with a live count.
    const phases: readonly ChatPhase[] = Object.freeze(['sending', 'saving', 'loading']);
    const counts: Record<ChatPhase, number> = { sending: 0, saving: 0, loading: 0 };

    const publish = (): void => {
        for (const phase of phases) {
            if (counts[phase] > 0) {
                status.set(phase);
                return;
            }
        }
        status.set('idle');
    };

    return {
        begin: (phase: ChatPhase): void => {
            counts[phase] += 1;
            publish();
        },
        end: (phase: ChatPhase): void => {
            // Clamped: an unbalanced end() can never make a count negative and
            // strand the label at a phase nothing is in.
            counts[phase] = Math.max(0, counts[phase] - 1);
            publish();
        },
        current: (): ChatStatus => status.get(),
        isBusy: (phase: ChatPhase): boolean => counts[phase] > 0,
        // A mode switch owns this: every transient busy flag belongs to the previous
        // namespace, and a detached operation's stale finally must neither clear nor
        // re-take it here (switchMode's reset, :3405-3412).
        reset: (): void => {
            counts.sending = 0;
            counts.saving = 0;
            counts.loading = 0;
            publish();
        }
    };
};

// ——— The epoch guard (R7) ———————————————————————————————————————————————————————
// The `ChatGuard` / `ChatEpoch` shapes live in ../contract (they are part of the
// shared vocabulary: any plugin that runs a long flow needs the same pair), and
// this file is the only implementation of them.
import type { ChatActivity, ChatEpoch, ChatGuard, ChatPhase } from '../contract';

/**
 * Reads the settings namespace without ever throwing: the persisted shape is
 * user-editable, and `loadAssistantSettings` already degrades corrupt/legacy
 * JSON to the online default (api/offline.ts:133-146).
 */
const readSettings = (): { mode: ChatMode; providerBase: string } => {
    const settings = loadAssistantSettings();
    return { mode: settings.mode, providerBase: settings.providerBase };
};

/**
 * The agent whose block prefixes NEW chats, resolved from the id in `chat.agent`
 * against the `chat.agents` registry (components/ChatAssistantApp.tsx:3935,
 * :4367). Null = "None": the chat opens with its own system prompt instead.
 */
export const resolveAgentPrefix = (
    agents: readonly AgentDefinition[],
    agentId: string
): AgentDefinition | null => {
    if (!agentId) return null;
    return agents.find((agent) => agent.id === agentId) ?? null;
};

/** True while a transcript holds no conversational turn (agent blocks attach then). */
export const isUnstartedTranscript = (transcript: ChatTranscript): boolean =>
    // A blank/excluded placeholder row is NOT a started conversation: it carries
    // no model context, so an agent prefix must still attach when the transcript
    // is only [system?, blank added turn].
    transcript.every((message) => message.role === 'system' || isExcludedChatMessage(message));

/**
 * True while an in-place regeneration (W3) owns the ACTIVE conversation's record.
 *
 * WHY EVERY TRANSCRIPT-MUTATING COMMAND MUST READ IT: a regeneration snapshots
 * the transcript, streams for an unbounded time, then writes its replacement
 * back by index. A concurrent delete/edit/role/add/system-prompt save would be
 * silently reverted by that write (the reviewer's lost-update race), so those
 * commands gate on this helper while the live target is set. The core clears
 * `regeneratingIndex` on a session switch, which is exactly the intended scope:
 * commands on the newly opened surface are never blocked by a generation that
 * keeps persisting into the conversation it was started on.
 */
export const isRegenerating = (cells: ChatCells): boolean =>
    cells.regeneratingIndex.get() !== null;

// ——— The plugin ————————————————————————————————————————————————————————————————

export function createCorePlugin(options: ChatPluginOptions = {}): DashboardPlugin {
    // Options are captured in the closure (deployment configuration, fixed for
    // the instance): the conversations/provider facades the source plugin
    // publishes rebuild themselves from these plus the live mode/base cells.
    const config = describeChatOptions(options);

    return {
        id: PLUGIN_IDS.chatCore,
        setup(api) {
            const settings = readSettings();

            // ——— every `chat.*` cell, in the contract's declaration order ——————
            // Values follow the frozen shape table in the T3 brief exactly; the
            // other workers code against these references.
            const mode: DashboardState<ChatMode> = api.state<ChatMode>(
                CHAT_MODE_STATE,
                settings.mode === 'offline' ? 'offline' : 'online'
            );
            const providerBase: DashboardState<string> = api.state<string>(
                CHAT_PROVIDER_BASE_STATE,
                settings.providerBase
            );
            // The ONLINE CHAT SERVER root the settings surface edits. The saved
            // chat-owned override wins; with none, the pinned effective root is shown
            // (the LAN chat listener on 5182 in production, the page origin on the
            // dev server / chat listener).
            const harnessBase: DashboardState<string> = api.state<string>(
                CHAT_HARNESS_BASE_STATE,
                harnessApiRootSetting() || harnessApiRoot()
            );
            const sessions: DashboardState<readonly ChatSession[]> = api.state<
                readonly ChatSession[]
            >(CHAT_SESSIONS_STATE, Object.freeze([]));
            const activeSessionId: DashboardState<string | null> = api.state<string | null>(
                CHAT_ACTIVE_SESSION_STATE,
                null
            );
            const transcript: DashboardState<ChatTranscript> = api.state<ChatTranscript>(
                CHAT_TRANSCRIPT_STATE,
                Object.freeze([])
            );
            // Derived-only: never written by a component (see the header note).
            const turns: DashboardState<readonly ChatTurn[]> = api.state<readonly ChatTurn[]>(
                CHAT_TURNS_STATE,
                Object.freeze([])
            );
            // The cell accepts the full contract vocabulary, but only the four
            // documented labels are ever written by these plugins: 'idle',
            // 'loading' (a session read), 'sending' (a stream) and 'saving' (a
            // storage write). Streaming progress is `chat.streaming`, and a
            // failure is `chat.error` — the status chip stays a coarse label.
            const status: DashboardState<ChatStatus> = api.state<ChatStatus>(
                CHAT_STATUS_STATE,
                'idle'
            );
            const error: DashboardState<string> = api.state<string>(CHAT_ERROR_STATE, '');
            const draft: DashboardState<string> = api.state<string>(CHAT_DRAFT_STATE, '');
            // R4: composer attachment drafts. Empty until a paste/drop; cleared by
            // a successful send (plugins/source.ts) and by a namespace switch below.
            const attachments: DashboardState<readonly ChatDraftAttachment[]> = api.state<
                readonly ChatDraftAttachment[]
            >(CHAT_ATTACHMENTS_STATE, Object.freeze([]));
            const model: DashboardState<string> = api.state<string>(
                CHAT_MODEL_STATE,
                readStoredModel()
            );
            const models: DashboardState<readonly string[]> = api.state<readonly string[]>(
                CHAT_MODELS_STATE,
                Object.freeze([])
            );
            // The agent applied to NEW chats (id, '' = none). Distinct from
            // `chat.activeAgentId`, which is the agent OPEN in the agent surface.
            const agent: DashboardState<string> = api.state<string>(CHAT_AGENT_STATE, '');
            const agents: DashboardState<readonly AgentDefinition[]> = api.state<
                readonly AgentDefinition[]
            >(CHAT_AGENTS_STATE, Object.freeze(readStoredAgents()));
            const activeAgentId: DashboardState<string | null> = api.state<string | null>(
                CHAT_ACTIVE_AGENT_STATE,
                null
            );
            // The tool store facade is registered by the agents/tools plugin,
            // which may be ordered AFTER this one, so the initial list is built
            // from the factory directly here (a plain object + localStorage, no
            // dashboard dependency). Every later edit rewrites the cell through
            // that plugin's own commands.
            const toolStore = createToolStore();
            const tools: DashboardState<readonly ToolDefinition[]> = api.state<
                readonly ToolDefinition[]
            >(CHAT_TOOLS_STATE, Object.freeze(toolStore.list()));
            const activeToolId: DashboardState<string | null> = api.state<string | null>(
                CHAT_ACTIVE_TOOL_STATE,
                null
            );
            const usage: DashboardState<ChatUsage | null> = api.state<ChatUsage | null>(
                CHAT_USAGE_STATE,
                null
            );
            const pending: DashboardState<ChatPendingTurn | null> = api.state<
                ChatPendingTurn | null
            >(CHAT_PENDING_STATE, null);
            const streaming: DashboardState<string> = api.state<string>(CHAT_STREAMING_STATE, '');
            const systemDraft: DashboardState<string> = api.state<string>(
                CHAT_SYSTEM_DRAFT_STATE,
                ''
            );
            const editingSystem: DashboardState<boolean> = api.state<boolean>(
                CHAT_EDITING_SYSTEM_STATE,
                false
            );
            const editingIndex: DashboardState<number | null> = api.state<number | null>(
                CHAT_EDITING_INDEX_STATE,
                null
            );
            // The in-place regeneration target (W3): `chat.streaming` carries the
            // accumulated replacement text while this names the persisted turn it
            // replaces. Null whenever no regeneration runs; the source plugin's
            // `releaseBuffers` and the two resets below clear it.
            const regeneratingIndex: DashboardState<number | null> = api.state<number | null>(
                CHAT_REGENERATING_INDEX_STATE,
                null
            );
            const collapsedTurns: DashboardState<readonly number[]> = api.state<
                readonly number[]
            >(CHAT_COLLAPSED_TURNS_STATE, Object.freeze([]));
            const autoscroll: DashboardState<boolean> = api.state<boolean>(
                CHAT_AUTOSCROLL_STATE,
                true
            );
            const listening: DashboardState<boolean> = api.state<boolean>(
                CHAT_LISTENING_STATE,
                false
            );
            const sidebarTab: DashboardState<SidebarTab> = api.state<SidebarTab>(
                CHAT_SIDEBAR_TAB_STATE,
                'chat'
            );
            const drawerOpen: DashboardState<boolean> = api.state<boolean>(
                CHAT_DRAWER_OPEN_STATE,
                false
            );
            // The phone inspector's open flag. Default false like the rail's: both
            // drawers start shut so the transcript owns the whole viewport.
            const asideOpen: DashboardState<boolean> = api.state<boolean>(
                CHAT_ASIDE_OPEN_STATE,
                false
            );

            // The single handle object every sibling chat plugin resolves. Field
            // order matches the contract's id list so a missing cell is visible
            // in one read (the acceptance rule: every `chat.*` id registered).
            const cells: ChatCells = Object.freeze({
                mode,
                providerBase,
                harnessBase,
                sessions,
                activeSessionId,
                transcript,
                turns,
                status,
                error,
                draft,
                attachments,
                model,
                models,
                agent,
                agents,
                activeAgentId,
                tools,
                activeToolId,
                usage,
                pending,
                streaming,
                systemDraft,
                editingSystem,
                editingIndex,
                regeneratingIndex,
                collapsedTurns,
                autoscroll,
                listening,
                sidebarTab,
                drawerOpen,
                asideOpen
            });

            // ——— the conversation-keyed runtime (R3) ——————————————————————————————
            // The cells above are the ACTIVE surface's projection. The keyed store
            // is authoritative for every other conversation: pending/streaming/
            // regenerating overlays, drafts, attachments, system-prompt drafts,
            // errors, status phases and runs all live under
            //     `<mode>\u0000<session:<id>|new:<n>>`
            // (src/dashboard/runtime.ts documents the two axes and the migration
            // rule). The initial surface is freshly minted, never the singleton
            // `new` the old graph implicitly had.
            const runtime: ChatRuntime = createChatRuntime({
                releasePreview: releaseAttachmentPreview
            });
            runtime.activate(
                settings.mode === 'offline' ? 'offline' : 'online',
                runtime.mintSurface()
            );
            api.service<ChatRuntime>(CHAT_RUNTIME_SERVICE, runtime);

            // True while the runtime is being projected into the cells, so the
            // mirror subscriptions below do not write the value straight back.
            let projecting = false;

            /**
             * Project the ACTIVE entry into the `chat.*` cells. Everything that
             * used to be a single global buffer is now restored from the key, which
             * is what makes "switch away and back" lossless. The transcript is
             * deliberately NOT here: the record stays the canonical history and the
             * sessions plugin re-reads it on selection.
             */
            const applyRuntime = (): void => {
                const snapshot = runtime.snapshot();
                projecting = true;
                try {
                    draft.set(snapshot.draft);
                    attachments.set(snapshot.attachments);
                    systemDraft.set(snapshot.systemDraft);
                    editingSystem.set(snapshot.editingSystem);
                    pending.set(snapshot.pending);
                    streaming.set(snapshot.streaming);
                    regeneratingIndex.set(snapshot.regeneratingIndex);
                    error.set(snapshot.error);
                    // The status label is the ACTIVE key's phases only. A run in a
                    // background conversation keeps its own count in its own entry;
                    // it never makes the visible surface look busy.
                    status.set(snapshot.status);
                } finally {
                    projecting = false;
                }
            };

            // The projection seam: one subscriber, one direction. A background key's
            // write is ignored here; nothing else in the graph writes these cells
            // for a non-active conversation.
            const stopRuntime = runtime.subscribe((key) => {
                if (projecting) return;
                if (key !== runtime.activeKey()) return;
                applyRuntime();
            });

            // ——— compatibility mirror (cells -> the active key) ——————————————————
            // The cells remain the compatibility projection, and several existing
            // writers still write them directly (a test seeding a draft, an add-on
            // moving the system-prompt draft through the cells, a view committing
            // an editor). Mirroring those writes into the ACTIVE entry keeps the
            // keyed store authoritative without forcing every writer through a new
            // command in this change. Guarded by `projecting` so a projection never
            // echoes back into the store.
            const mirrorDraft = draft.subscribe(() => {
                if (!projecting) runtime.setDraft(runtime.activeKey(), draft.get());
            });
            const mirrorAttachments = attachments.subscribe(() => {
                if (!projecting) {
                    runtime.setAttachments(runtime.activeKey(), attachments.get());
                }
            });
            const mirrorSystemDraft = systemDraft.subscribe(() => {
                if (!projecting) runtime.setSystemDraft(runtime.activeKey(), systemDraft.get());
            });
            const mirrorEditingSystem = editingSystem.subscribe(() => {
                if (!projecting) {
                    runtime.setEditingSystem(runtime.activeKey(), editingSystem.get());
                }
            });
            const mirrorPending = pending.subscribe(() => {
                if (!projecting) runtime.patch(runtime.activeKey(), { pending: pending.get() });
            });
            const mirrorStreaming = streaming.subscribe(() => {
                if (!projecting) runtime.patch(runtime.activeKey(), { streaming: streaming.get() });
            });
            const mirrorRegenerating = regeneratingIndex.subscribe(() => {
                if (!projecting) {
                    runtime.patch(runtime.activeKey(), {
                        regeneratingIndex: regeneratingIndex.get()
                    });
                }
            });
            // The error banner still has GLOBAL writers (settings persistence, the
            // sidebar listing, the add-on registries, a preload refusal). They write
            // `chat.error` directly, and the projection would then erase their
            // sentence on the next keyed notify (a preload's own `endPhase` in
            // `finally` is exactly such a notify: plugins/preload.ts fail -> settle).
            // Mirroring the cell into the ACTIVE entry keeps the banner authoritative
            // while the keyed store stays the source for a switch-away/back.
            const mirrorError = error.subscribe(() => {
                if (!projecting) runtime.setError(runtime.activeKey(), error.get());
            });

            // ——— the epoch guard ————————————————————————————————————————————————
            // Two counters, bumped by cell subscriptions (state is truth: whoever
            // writes the cell — a command, a view, an add-on plugin — detaches the
            // flows that snapshotted the older value).
            let namespaceEpoch = 0;
            let surfaceEpoch = 0;
            const epoch: ChatEpoch = {
                capture: (): ChatGuard => ({
                    namespace: namespaceEpoch,
                    surface: surfaceEpoch
                }),
                namespaceCurrent: (guard: ChatGuard): boolean => guard.namespace === namespaceEpoch,
                surfaceCurrent: (guard: ChatGuard): boolean =>
                    guard.namespace === namespaceEpoch && guard.surface === surfaceEpoch
            };

            // The busy tracker behind `chat.status` (see createChatActivity above):
            // created here because the mode-switch reset below owns its counters, and
            // every other chat plugin reaches it through the published service.
            // R3 adds the per-key phases in `runtime`; this tracker stays as a
            // manual/compatibility channel (settings probes and old callers).
            const activity = createChatActivity(status);

            // A mode switch moves BOTH namespaces (storage records AND the
            // provider base) — components/ChatAssistantApp.tsx:3387-3419 bumped
            // `modeEpoch` first, before any reset, which is the order that keeps a
            // detached stream from re-applying itself after an away-and-back
            // bounce (the same mode string, a NEW epoch).
            //
            // The reset that follows is the ported `switchMode` body: the session
            // list, the open record and every in-flight surface flag belong to ONE
            // storage namespace, so a stale selection from the other mode must not
            // render while the new namespace's effects reload it. The composer
            // draft/attachments are MOVED to the new namespace's fresh surface (the
            // oracle kept them, :3385-3386), while every run's key and the keyed
            // buffers stay in the namespace that owns them.
            const resetNamespace = (): void => {
                sessions.set(Object.freeze([]));
                transcript.set(Object.freeze([]));
                usage.set(null);
                models.set(Object.freeze([]));
                collapsedTurns.set(Object.freeze([]));
                editingIndex.set(null);
                // The busy flags belong to the namespace being left (switchMode's
                // transient-flag reset, :3405-3412), so the tracker drops every
                // count instead of writing one label.
                activity.reset();
            };
            const onModeChange = mode.subscribe(() => {
                namespaceEpoch += 1;
                surfaceEpoch += 1;
                const previousKey = runtime.activeKey();
                const previousEntry = runtime.snapshot(previousKey);
                const carryingComposer =
                    previousEntry.draft.length > 0 || previousEntry.attachments.length > 0;
                resetNamespace();
                const nextNamespace = mode.get() === 'offline' ? 'offline' : 'online';
                // A FRESH surface in the new namespace: entering a mode never
                // resurrects the other namespace's selection or buffers. Only the
                // composer text and staged attachments travel, exactly as before.
                //
                // B1 EXCEPTION: if this switch carries no composer state, a
                // recoverable new-chat surface already parked in the TARGET
                // namespace (a first send whose record creation failed after the
                // operator left it) takes the place of the blank mint. Its draft,
                // attachments and keyed error stay on that surface, so switching
                // back makes the lost input reachable instead of silently creating
                // a fresh empty gesture. If this switch DOES carry text, it wins the
                // visible composer; the target recovery remains parked for the next
                // explicit New chat.
                const recovery = carryingComposer
                    ? null
                    : runtime.recoverySurface(nextNamespace);
                const nextKey = runtime.activate(
                    nextNamespace,
                    recovery ?? runtime.mintSurface()
                );
                if (recovery === null) {
                    runtime.transferComposer(previousKey, nextKey);
                    runtime.patch(nextKey, {
                        error: '',
                        systemDraft: '',
                        editingSystem: false
                    });
                } else {
                    // The recovery surface owns its draft/attachments/error. The
                    // namespace being left still clears the transient composer
                    // state the old switch used to reset (it had no text, or a
                    // fresh surface would have been minted above).
                    runtime.patch(previousKey, {
                        draft: '',
                        attachments: Object.freeze([]),
                        error: '',
                        systemDraft: '',
                        editingSystem: false
                    });
                    runtime.patch(nextKey, { systemDraft: '', editingSystem: false });
                }
                // LAST: clearing the id is itself a surface switch, and everything
                // above has already been written.
                activeSessionId.set(null);
                // Every settings edit persists IMMEDIATELY, so a reload restores
                // the same configuration (`applySettings`, :3363-3365). A
                // locked-down storage keeps the session working and only loses the
                // restore (api/offline.ts:153-160 re-throws; the surface stays up).
                try {
                    saveAssistantSettings({
                        mode: mode.get() === 'offline' ? 'offline' : 'online',
                        providerBase: providerBase.get()
                    });
                } catch {
                    // Best-effort, by contract.
                }
            });

            // A provider-base edit re-persists the settings object too (the single
            // base is the whole offline configuration), but resets NOTHING: the
            // oracle's `updateProviderBase` only re-ran the catalog effect
            // (:3421-3427), and the source plugin owns that. Each run pins its own
            // client/base, so a live run keeps its transport; the settings plugin
            // decides whether to stop the active one.
            const onProviderBaseChange = providerBase.subscribe(() => {
                try {
                    saveAssistantSettings({
                        mode: mode.get() === 'offline' ? 'offline' : 'online',
                        providerBase: providerBase.get()
                    });
                } catch {
                    // Best-effort, by contract.
                }
            });

            // A session switch invalidates the SURFACE and re-projects the target
            // conversation's keyed entry. This is the R3 replacement for the old
            // `pending/streaming/regeneratingIndex` clears:
            //   - switching AWAY restores nothing (the new key's entry is empty);
            //   - switching BACK restores its live overlays, draft, attachments,
            //     system-prompt draft, error and status;
            //   - no clear ever runs, so a background run's buffers stay reachable.
            //
            // MIGRATION IS NOT AUTOMATIC. A create/send flow that mints a record
            // calls `runtime.adoptSession(id)` at the moment the id becomes known
            // (plugins/source.ts / sessions.ts / system-prompt.ts); selecting an
            // EXISTING row from a new-chat surface must NOT merge that surface's
            // draft/pending into the selected conversation.
            const onSessionChange = activeSessionId.subscribe(() => {
                surfaceEpoch += 1;
                const id = activeSessionId.get();
                if (id === null) {
                    // Leaving a conversation returns to a new-chat gesture. A
                    // migrated surface is never resurrected, but a `new:<n>` entry
                    // that still holds an unsent draft IS the recovery destination
                    // for a first send whose record creation failed after the
                    // operator navigated away (B1). Use the newest such surface;
                    // otherwise mint a genuinely fresh gesture.
                    if (!isNewSurface(runtime.surface())) {
                        const recovery = runtime.recoverySurface(runtime.namespace());
                        runtime.activate(
                            runtime.namespace(),
                            recovery ?? runtime.mintSurface()
                        );
                    }
                } else {
                    runtime.activate(runtime.namespace(), runtime.sessionSurface(id));
                }
                applyRuntime();
            });

            // Seed the initial projection: a fresh dashboard has an empty new-chat
            // entry, and a view that mounts later must read the same values.
            applyRuntime();

            // ——— the derived `chat.turns` writer ————————————————————————————————
            // Recompute ONLY on the three inputs the view model joins, and skip an
            // equal write so the snapshot reference stays stable for
            // useSyncExternalStore while unrelated cells churn.
            const writeTurns = (): void => {
                const next = buildTurns(transcript.get(), collapsedTurns.get(), editingIndex.get());
                turns.set((previous) => (sameTurns(previous, next) ? previous : next));
            };
            const onTranscriptChange = transcript.subscribe(writeTurns);
            const onCollapsedChange = collapsedTurns.subscribe(writeTurns);
            const onEditingChange = editingIndex.subscribe(writeTurns);

            // Seed the derived cell once: a fresh dashboard already has a
            // (possibly empty) transcript, and a view that mounts later must read
            // a correct snapshot rather than derive it (events are live-only).
            writeTurns();

            // The handle object is a service, not a state cell: it is created once
            // and never replaced, so consumers may keep it for the instance's life.
            api.service<ChatCells>(CHAT_CELLS_SERVICE, cells);
            api.service<ChatEpoch>(CHAT_EPOCH_SERVICE, epoch);
            api.service<ChatActivity>(CHAT_ACTIVITY_SERVICE, activity);

            // ——— region content: contributed by plugins/surfaces.ts ——————————————
            // The core used to register a component placeholder per channel
            // (orders 10/20/30) while the real surfaces were still being built. T6
            // replaced them with the real owners (ChatSidebar / ChatStageSlot /
            // ChatInspector) at orders 40/50/60 in `chat.surfaces`, so this plugin is
            // headless again: it owns the state graph, the three handle services and
            // the epoch/activity guards, and renders nothing.
            //
            // Teardown: drop every subscription this plugin opened. The cells
            // themselves are detached by the framework, so only the handles are
            // the plugin's responsibility.
            return () => {
                onModeChange();
                // The provider-base subscription re-persists the settings object; its
                // handle was captured at :570 and belongs to this plugin, so teardown
                // drops it with every other one (an undisposed subscription outliving a
                // disposed dashboard is what made the state registry throw 'disposed'
                // in a late write).
                onProviderBaseChange();
                onSessionChange();
                onTranscriptChange();
                onCollapsedChange();
                onEditingChange();
                // R3: drop the keyed projection/mirror edges first, then release any
                // object URL a background conversation's staged draft still owns.
                stopRuntime();
                mirrorDraft();
                mirrorAttachments();
                mirrorSystemDraft();
                mirrorEditingSystem();
                mirrorPending();
                mirrorStreaming();
                mirrorRegenerating();
                mirrorError();
                runtime.dispose();
            };
        }
    };
}

/** The default-configured core plugin (deployment defaults; see ./chat.ts). */
export const corePlugin: DashboardPlugin = createCorePlugin();
