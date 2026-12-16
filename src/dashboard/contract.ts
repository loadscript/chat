// Vendored workstation contract — every id and every view-local type the rebuilt
// chat-assistant UI shares.
//
// Adapted from packages/rightless/dashboards/example/src/app/contract.ts (the
// example is a DEV-only surface of that package: `files: ["dist","src"]` keeps it
// out of the tarball and its resolution tests forbid importing it across package
// boundaries, so the skin is VENDORED here instead of imported by path).
//
// ONE module, no imports from plugins or components:
//   - plugins import the ids and register against them;
//   - components import the same ids to read state/services and run commands;
//   - tests import the same ids to assert exact values.
// That keeps plugin<->component imports acyclic and makes a rename one line that
// every consumer typechecks.
//
// The core vocabulary itself (`dashboard()`, Dashboard, DashboardPlugin,
// DashboardState, DashboardContribution) comes from '@rightless/dashboards' and is
// imported where used; this file adds only this package's own names.
//
// ---------------------------------------------------------------------------
// DATA-TESTID GRAMMAR — downstream workers use these strings VERBATIM.
// The shell owns exactly three of them (station-root, station-bar, and the
// per-region `region-{id}` attributes listed below the grammar); every other id
// is emitted by the plugin/component that owns that surface.
//
//   station-root              the `.station` element (WorkstationShell)
//   station-bar               the header strip inside station-root
//   sidebar                   the sidebar surface (sessions plugin)
//   sidebar-tab-{tab}         one sidebar tab button, {tab} in
//                             chat | agent | tool | settings
//   session-entry-{id}        one conversation row in the sidebar, {id} = the
//                             session id exactly as stored (conversationId)
//   transcript                the transcript list container
//   add-message               the transcript's trailing add-turn control (+)
//   message-turn-{index}      one rendered turn, {index} = ChatTurn.index as a
//                             decimal, 0-based, no padding
//   turn-controls-{index}     the control row of that same turn
//   streaming-loading         the live "reply in flight" affordance
//   composer                  the composer form container
//   composer-input            the composer text input/textarea
//   model-select              the model <select>
//   agent-select              the agent <select>
//   send-button               the send / stop control of the composer
//   voice-button              the voice-to-text toggle
//   error-banner              the non-modal error strip
//   notice-strip              the transient notice strip
//   aside-panel               the aside surface (details/settings)
//
// Shell-owned extras (NOT part of the downstream grammar, do not reuse):
//   region-sidebar | region-stage | region-aside   the three grid columns
//   station-title                                  the bar's ONE build-stamped title
//                                                  (`layout.brand.compact`, i.e.
//                                                  "Chat <MM.DD.HHMMSS>", at every
//                                                  width)
//   settings-button                                the bar's icon-only configuration
//                                                  control (aria-haspopup="dialog")
//   settings-dialog | -backdrop | -close | -title  the configuration popup's parts
//                                                  (components/SettingsDialog.tsx —
//                                                  it is the package's ONLY place
//                                                  where `chat.mode`, `chat.harnessBase`
//                                                  and `chat.providerBase` are edited)
// The bar's chip row is the STATUS_SLOT contributions and renders only when a plugin
// contributes one; the build identity moved out of a chip and into the title.
//
// INSPECTOR EXTRAS (feature-owned, components/ChatInspector.tsx + ConversationInspector.tsx):
//   inspector-idle                 the quiet panel the Settings tab renders
//   inspector-chat                 the Chat tab's conversation readout (the panel
//                                  inside `aside-panel`, i.e. the default view)
//   inspector-activity             its head line: the live `chat.status` phase, as a
//                                  WORD plus a colour, never colour alone
//   inspector-live                 the work-in-flight block (`chat.status` /
//   inspector-pending              `chat.pending` / `chat.streaming`)
//   inspector-streaming            the partial reply's length
//   inspector-error                the surfaced `chat.error` line
//   inspector-row-{key}            one readout row, {key} in session | id | messages |
//                                  model | agent | tools | mode | prompt-tokens |
//                                  reply-tokens | total-tokens | follow | voice
//                                  (`id` renders only while a conversation is open)
//
// MOBILE DRAWER EXTRAS (feature-owned, below the 900px seam; see viewport.ts):
//   sidebar-toggle | sidebar-scrim   the rail's control + dismiss target
//   token-usage    | aside-scrim     the inspector's control + dismiss target. Its
//                                    control is the composer's `<count> Tokens`
//                                    element (components/ComposerDeck.tsx — the same
//                                    node prints the count, so no separate testid
//                                    names the toggle), NOT a glyph in the aside
//                                    column; the chevron that used to sit there
//                                    (`aside-toggle`) is gone. Above the seam the
//                                    element is `disabled`, i.e. a plain readout.
// The rail's toggle is fixed to the phone bar's top-left corner (styles/base.css owns
// the one-line bar, sessions.css and base.css own the drawers), so it never nests
// inside a transformed drawer — a `position: fixed` child of a translated panel rides
// the panel and would slide off-screen with it. The inspector's control needs no such
// treatment: it sits in the stage's footer in normal flow, and the aside's scrim (z 10,
// under the open panel's z 20) covers it, which is what shuts the drawer again.
// ---------------------------------------------------------------------------
import type { ComponentType, ReactNode } from 'react';
// Type-only import of the core's cell handle: erased at build time, and it is
// what lets `ChatCells` (below) name the exact type of every registered cell
// without any plugin having to re-declare it.
import type { DashboardState } from '@rightless/dashboards';
// Type-only imports: erased at build time, so pulling the wire/registry types in
// costs the dashboard bundle nothing and keeps the view model in step with the
// server format (full parity with the pre-rebuild UI).
import type { AssistantMode, ChatAttachment, ChatMessage, ConversationRecord, ConversationSummary } from '../api';
import type { AgentDefinition, ToolDefinition } from '../agents';

// ——— Slot names ——————————————————————————————————————————————————————————————
// The shell renders three region channels plus the chip strip. Slot names are
// open (the first contribution creates the channel) but the shell only reads
// these four, so a feature plugin that wants to be seen contributes here.

/** Sidebar rail: session list / agent + tool registry / settings tabs. */
export const SIDEBAR_SLOT = 'layout.sidebar';

/** Centre stage: transcript + composer (one owner per region, see the shell). */
export const STAGE_SLOT = 'layout.stage';

/** Inspector aside: the agent and tool editors (configuration is the header's dialog). */
export const ASIDE_SLOT = 'layout.aside';

/** Small live chips rendered in the station bar. */
export const STATUS_SLOT = 'layout.status';

/** Shape of one slot contribution as returned by `instance.slot<T>(name)`. */
export type Contribution<T> = { id: string; order: number; value: T };

// ——— Regions (layout vocabulary) ——————————————————————————————————————————————

/** The three viewport columns. Their CSS owns width; plugins own content. */
export type RegionId = 'sidebar' | 'stage' | 'aside';

/**
 * Region metadata published by the layout plugin (`layout.regions` service).
 * `slot` is the channel the shell reads for that column.
 */
export type RegionSpec = {
    id: RegionId;
    /** Accessible name put on the region's `aria-label`. */
    label: string;
    /** Visual order left-to-right on wide viewports. */
    order: number;
    slot: string;
};

/** Brand metadata published by the layout plugin (`layout.brand` service). */
export type BrandSpec = {
    /** Station bar heading. Not rendered by the shipped bar (see `compact`). */
    name: string;
    /** Secondary line under the heading. Not rendered by the shipped bar. */
    tagline: string;
    /** Accent-bordered chip in the bar's chip group. Not rendered by the shipped bar. */
    chip: string;
    /** Footer note under the grid. Not rendered by the shipped bar. */
    notice: string;
    /**
     * THE TITLE the bar renders, at every width: "Chat <MM.DD.HHMMSS>". The build
     * identity moved out of `chip` and into the heading, so the header says it
     * once and needs no chip row of its own (styles/base.css truncates this box
     * rather than hiding it, which is what keeps the phone bar to one line).
     */
    compact: string;
};

/**
 * Value registered in a region slot.
 *
 * Two shapes, discriminated by the presence of `component`:
 *   - `{ title, hint?, body }` — the shell renders the panel chrome (head with
 *     title + hint) and puts `body` in the body slot;
 *   - `{ component }` — the shell renders the component with NO props, inside no
 *     chrome, so the feature owns its whole surface (this is what the chat
 *     plugins use).
 * A value may carry both: `component` wins (the shell checks it first).
 */
export type PanelDescriptor = { title: string; hint?: string; body?: ReactNode };
export type PanelComponent = { component: ComponentType };
export type PanelValue = PanelDescriptor | PanelComponent;

/** Narrowing helper the shell (and any other slot reader) uses. */
export const isPanelComponent = (value: PanelValue): value is PanelComponent =>
    typeof (value as PanelComponent).component === 'function';

/** Value registered in STATUS_SLOT: one live chip in the station bar. */
export type StatusValue = { label: string; component: ComponentType };

// ——— Skin vocabulary ——————————————————————————————————————————————————————————
// Token names are shared with the vendored skin (see styles/tokens.css): the
// attribute values below are what `.station[data-*]` selectors match.

/** 'ink' is the dark workstation skin (default), 'slate' the light variant. */
export type DashboardTheme = 'ink' | 'slate';
export type DashboardDensity = 'comfortable' | 'compact';
export type DashboardMotion = 'full' | 'reduced';

// ——— Domain model (mirrors the server wire format, see ../api) —————————————————

/** The only roles the storage API accepts. */
export type ChatRole = ChatMessage['role'];

/** 'online' = the storage server + private provider relay, 'offline' = browser-local. */
export type ChatMode = AssistantMode;

/** One conversation row of the sidebar (`chat.sessions`). */
export type ChatSession = ConversationSummary;

/** The active session's message list (`chat.transcript`). */
export type ChatTranscript = readonly ChatMessage[];

/** Provider token counters as reported on the wire (`chat.usage`). */
export type ChatUsage = NonNullable<ConversationRecord['usage']>;

/**
 * Activity label for the bar chip (`chat.status`). T1 fixes the vocabulary so
 * the chip, the composer and the tests describe one state the same way; the
 * domain plugin owns which command moves it where.
 */
export type ChatStatus = 'idle' | 'loading' | 'sending' | 'streaming' | 'saving' | 'error';

/**
 * View model of one rendered turn (`chat.turns`).
 *
 * Derived from `chat.transcript` + `chat.collapsedTurns` + the editing flag: the
 * transcript is the wire truth, turns are what the list paints, so a component
 * never joins those three cells itself (a fresh array per render would break
 * `useSyncExternalStore` — see state-hooks.ts).
 */
export type ChatTurn = {
    /** 0-based position in the transcript; also the testid suffix. */
    index: number;
    message: ChatMessage;
    role: ChatRole;
    /** True when this turn's body is collapsed to its first line. */
    collapsed: boolean;
    /** True while this turn's bubble is the inline contentEditable editor. */
    editing: boolean;
    /** Producing model, '' when unknown (user/system turns, older records). */
    model: string;
};

/** Which registry the sidebar is showing (`chat.sidebarTab`). */
export type SidebarTab = 'chat' | 'agent' | 'tool' | 'settings';

/**
 * Every `chat.*` state cell, as one frozen handle object (`chat.cells` service).
 * Field order mirrors the state-id block below, so "the plugin registered every
 * cell" is one readable list; the cell TYPE is exactly what the id's comment says
 * (the same shapes the T3 brief freezes and the other workers code against).
 */
export type ChatCells = {
    mode: DashboardState<ChatMode>;
    providerBase: DashboardState<string>;
    /** string — the ONLINE harness API root this page dials. */
    harnessBase: DashboardState<string>;
    sessions: DashboardState<readonly ChatSession[]>;
    activeSessionId: DashboardState<string | null>;
    transcript: DashboardState<ChatTranscript>;
    turns: DashboardState<readonly ChatTurn[]>;
    status: DashboardState<ChatStatus>;
    error: DashboardState<string>;
    draft: DashboardState<string>;
    /** readonly ChatDraftAttachment[] — composer attachment drafts (R4). */
    attachments: DashboardState<readonly ChatDraftAttachment[]>;
    model: DashboardState<string>;
    models: DashboardState<readonly string[]>;
    agent: DashboardState<string>;
    agents: DashboardState<readonly AgentDefinition[]>;
    activeAgentId: DashboardState<string | null>;
    tools: DashboardState<readonly ToolDefinition[]>;
    activeToolId: DashboardState<string | null>;
    usage: DashboardState<ChatUsage | null>;
    pending: DashboardState<ChatPendingTurn | null>;
    streaming: DashboardState<string>;
    systemDraft: DashboardState<string>;
    editingSystem: DashboardState<boolean>;
    /** number | null — the transcript index whose bubble is the inline editor. */
    editingIndex: DashboardState<number | null>;
    /**
     * number | null — the assistant transcript index currently being REGENERATED
     * in place, null = no regeneration. Added by W3: the live replacement must
     * paint at the target's own list position (not the tail), so the list needs
     * the target index as state. One value = one regeneration at a time.
     */
    regeneratingIndex: DashboardState<number | null>;
    collapsedTurns: DashboardState<readonly number[]>;
    autoscroll: DashboardState<boolean>;
    listening: DashboardState<boolean>;
    sidebarTab: DashboardState<SidebarTab>;
    drawerOpen: DashboardState<boolean>;
    /** Phone-only: the inspector's right-hand drawer (see ChatInspector.tsx). */
    asideOpen: DashboardState<boolean>;
};

/**
 * One snapshotted staleness pair, taken BEFORE the first await of any chat flow
 * (see CHAT_EPOCH_SERVICE). `namespace` invalidates when the storage/provider
 * namespace changes (a mode switch); `surface` additionally invalidates when the
 * OPENED session changes. A flow picks the check its settle actually writes for:
 * a sidebar row belongs to the namespace, a transcript/editor/banner batch belongs
 * to the surface. Ported from the oracle's single `modeEpoch` counter
 * (components/ChatAssistantApp.tsx:2612-2624) plus the surface identity it tracked
 * separately through `activeSend.conversationId` (:3903, :4066-4067).
 */
export type ChatGuard = { namespace: number; surface: number };

/** The epoch guard published as `chat.cells.epoch` by plugins/core.ts. */
export type ChatEpoch = {
    /** Snapshot both counters as of now. Call before the first await. */
    capture(): ChatGuard;
    /** True while the mode/namespace has not changed since `guard`. */
    namespaceCurrent(guard: ChatGuard): boolean;
    /** True while neither the mode NOR the opened session has changed. */
    surfaceCurrent(guard: ChatGuard): boolean;
};

/**
 * The three phases a chat flow can be in, i.e. the four-value `chat.status`
 * vocabulary minus 'idle'. 'sending' is a stream, 'loading' a session read,
 * 'saving' any storage write.
 */
export type ChatPhase = Extract<ChatStatus, 'loading' | 'sending' | 'saving'>;

/** The refcounted busy tracker published as `chat.cells.activity`. */
export type ChatActivity = {
    /** Enter a phase; the cell shows the strongest active phase. */
    begin(phase: ChatPhase): void;
    /** Leave a phase; 'idle' returns only when the LAST flow has left. */
    end(phase: ChatPhase): void;
    /** The label every flow publishes, idempotently ('idle' when nothing runs). */
    current(): ChatStatus;
    /** True while ANY flow is in `phase` — the guard the oracle's booleans gave it. */
    isBusy(phase: ChatPhase): boolean;
    /**
     * Drop every count at once. The core plugin calls it on a mode switch: the
     * transient busy flags belong to the previous namespace, and a detached
     * operation's stale finally must neither clear nor re-take them there
     * (components/ChatAssistantApp.tsx:3405-3412).
     */
    reset(): void;
};

/** Coarse viewport class the shell derives from matchMedia. */
export type ViewportMode = 'desktop' | 'mobile';

// ——— Shared composite command inputs —————————————————————————————————————————
// Commands whose input is more than one primitive are named here so the caller
// and the handler cannot drift apart.

export type SessionRenameInput = { sessionId: string; title: string };
export type MessageRoleInput = { index: number; role: ChatRole };
export type MessageUpdateInput = { index: number; content: string };

/**
 * `chat.preload.set` input: bind ONE source conversation to ONE target
 * conversation. `targetId` must be the OPEN conversation (a stale id is refused),
 * and `sourceId` must name a conversation that exists in the ACTIVE transport
 * namespace and is not the target itself.
 */
export type ChatPreloadSetInput = { targetId: string; sourceId: string };

/**
 * `chat.preload.clear` input: drop whatever source `targetId` is bound to. The
 * source is never read, so a clear still works after the source was deleted.
 */
export type ChatPreloadClearInput = { targetId: string };

/**
 * One attachment in the COMPOSER draft (`chat.attachments`). Additive R4 type:
 * it carries the seven wire fields plus the two UI-only members the composer
 * needs while a file is being read or previewed.
 *
 * `data === undefined` is the READ-OR-PENDING state: the chip is on screen with a
 * `reading` affordance and the send action stays disabled until every entry has
 * its canonical base64. `previewUrl` is a short-lived object URL for a safe raster
 * image; it is NEVER sent, and must be released on remove/success/mode reset.
 *
 * Outbound code must project this through the attachment module's
 * `chatAttachmentRecordOf`, never spread it: a `previewUrl` on the wire would be
 * rejected by the harness validator and could leak a blob URL into history.
 */
export type ChatDraftAttachment = {
    /** Stable per composing session; unique within one turn. */
    id: string;
    kind: ChatAttachment['kind'];
    marker: string;
    name: string;
    mime: string;
    /** DECODED byte length the File reported before the read. */
    size: number;
    /** Canonical raw base64 once read; `undefined` while the read is pending. */
    data?: string;
    /** UI-only object URL for a safe raster thumbnail; revoked on removal. */
    previewUrl?: string;
};

/**
 * The in-flight user bubble (`chat.pending`), null when nothing is generating.
 * Added by T3: the oracle held this in two surface-agnostic strings
 * (`pendingUser`/`streaming`) and gated the bubbles at RENDER time on a private
 * `activeSend` snapshot. As a state value the turn carries its own timestamp, so
 * the view has an exact "since when is this pending" for the loading affordance
 * and the stale-buffer rule (`at` is a wall-clock `Date.now()`).
 *
 * R4 adds the user's attachment records, so the pending bubble renders the same
 * chips the recorded turn will render. The field is omitted for text-only sends,
 * which keeps their pending object byte-identical to T3's.
 */
export type ChatPendingTurn = {
    text: string;
    at: number;
    attachments?: readonly ChatAttachment[];
};

// ——— State ids ————————————————————————————————————————————————————————————————
// Global id space: a duplicate id anywhere is rejected (`duplicate-state`), and
// the cell's type is only ever what the registering plugin says it is.
//
// T1 registers ONLY the `ui.*` cells (see plugins/theme.ts). Every `chat.*` cell
// is registered by the chat domain plugin; until then `instance.state('chat.*')`
// throws `unknown-state`, which is why the shell reads nothing below `ui.*`.

/** ChatMode — the online/offline switch (persisted, see ../api/offline.ts). */
export const CHAT_MODE_STATE = 'chat.mode';
/** string — offline provider base (settings), '' = the deployment default. */
export const CHAT_PROVIDER_BASE_STATE = 'chat.providerBase';
/**
 * string — the ONLINE harness API root (the chat server), persisted through the
 * harness client's own setting. The value the page is *currently* dialing until a
 * reload applies a saved edit; '' = no override, so the compiled default applies.
 */
export const CHAT_HARNESS_BASE_STATE = 'chat.harnessBase';
/** readonly ChatSession[] — the sidebar history list. */
export const CHAT_SESSIONS_STATE = 'chat.sessions';
/** string — the open session id, null = the new-chat surface. */
export const CHAT_ACTIVE_SESSION_STATE = 'chat.activeSessionId';
/** ChatTranscript — message list of the open session (wire truth). */
export const CHAT_TRANSCRIPT_STATE = 'chat.transcript';
/**
 * ChatStatus — activity label for the bar chip. R3: this is the ACTIVE
 * conversation key's phase (runtime.ts), so a background run never makes the
 * visible chat look busy.
 */
export const CHAT_STATUS_STATE = 'chat.status';
/** string — last failure's message, '' = none (error-banner). */
export const CHAT_ERROR_STATE = 'chat.error';
/** string — composer draft text. */
export const CHAT_DRAFT_STATE = 'chat.draft';
/**
 * readonly ChatDraftAttachment[] — files staged in the composer before a send.
 * Added by R4: drafts carry the marker already inserted in the text plus their
 * pending/ready payload, so the chips, the send gate and the outbound records all
 * read ONE truth. Cleared on a successful send, and restored with the draft only
 * when a failed/cancelled turn finds the composer untouched. A mode switch keeps
 * them (offline send rejects explicitly instead of silently discarding bytes).
 */
export const CHAT_ATTACHMENTS_STATE = 'chat.attachments';
/** string — the selected provider model id. */
export const CHAT_MODEL_STATE = 'chat.model';
/** Agent id applied to NEW chats (see chat.agent.set; '' = none). */
export const CHAT_AGENT_STATE = 'chat.agent';
/** readonly string[] — the provider model catalog. */
export const CHAT_MODELS_STATE = 'chat.models';
/** string — draft system prompt while the agent editor is open. */
export const CHAT_SYSTEM_DRAFT_STATE = 'chat.systemDraft';
/** boolean — the system prompt editor is open. */
export const CHAT_EDITING_SYSTEM_STATE = 'chat.editingSystem';
/** readonly number[] — indices of collapsed turns (immutable sets). */
export const CHAT_COLLAPSED_TURNS_STATE = 'chat.collapsedTurns';
/**
 * The in-flight assistant reply's bookkeeping index inside
 * `chat.collapsedTurns`. It is a SENTINEL, like the system-prompt draft's -1:
 * the streaming row is not a transcript turn yet, but collapse is a view flag
 * the operator may set at any time — including while tokens are arriving:
 * generation never disables it. `chat.turn.toggle(-2)` records it, and the send
 * flow folds the SETTLED assistant turn it produced before clearing the
 * sentinel, so a reply collapsed mid-stream stays collapsed when it lands.
 */
export const CHAT_STREAMING_TURN_SENTINEL = -2;
/** readonly AgentDefinition[] — the agent registry. */
export const CHAT_AGENTS_STATE = 'chat.agents';
/** readonly ToolDefinition[] — the tool registry. */
export const CHAT_TOOLS_STATE = 'chat.tools';
/** string — selected agent id, '' = none. */
export const CHAT_ACTIVE_AGENT_STATE = 'chat.activeAgentId';
/** string — selected tool id, '' = none. */
export const CHAT_ACTIVE_TOOL_STATE = 'chat.activeToolId';
/** ChatUsage | null — token counters of the open session. */
export const CHAT_USAGE_STATE = 'chat.usage';
/**
 * ChatPendingTurn | null — user text whose reply is in flight, null = none.
 * R3: the ACTIVE conversation's keyed overlay; switching conversations projects
 * that conversation's own pending turn (or null) and never discards it.
 */
export const CHAT_PENDING_STATE = 'chat.pending';
/**
 * string — partial assistant text, '' = not streaming. R3: keyed with the run
 * that produced it; a background stream keeps writing its own entry.
 */
export const CHAT_STREAMING_STATE = 'chat.streaming';
/** boolean — the speech recognizer is listening. */
export const CHAT_LISTENING_STATE = 'chat.listening';
/** boolean — keep the transcript pinned to the bottom. */
export const CHAT_AUTOSCROLL_STATE = 'chat.autoscroll';
/** SidebarTab — which registry the sidebar shows. */
export const CHAT_SIDEBAR_TAB_STATE = 'chat.sidebarTab';
/** boolean — mobile sidebar drawer. */
export const CHAT_DRAWER_OPEN_STATE = 'chat.drawerOpen';
/**
 * boolean — mobile inspector drawer (the right-hand twin of `chat.drawerOpen`).
 * Added by the phone shell redesign: below the 900px seam the aside column is a
 * second off-canvas panel (styles/base.css), so its open flag lives in the core
 * like every other `chat.*` cell and retracts on the crossing back to desktop.
 * No command id is published for it — ChatInspector writes the cell directly,
 * exactly as ChatSidebar does for `chat.drawerOpen`.
 */
export const CHAT_ASIDE_OPEN_STATE = 'chat.asideOpen';
/** readonly ChatTurn[] — derived view model (see ChatTurn). */
export const CHAT_TURNS_STATE = 'chat.turns';
/**
 * number | null — transcript index whose bubble IS the inline contentEditable
 * editor, null = none. Added by T3: `ChatTurn.editing` has to be derived from
 * state (a component-local editor index could not feed `chat.turns`, which is
 * the single derived view-model cell the list paints). The system-prompt DRAFT
 * turn is not addressed here — it is `chat.editingSystem` plus the `-1`
 * sentinel inside `chat.collapsedTurns` (see plugins/system-prompt.ts).
 */
export const CHAT_EDITING_INDEX_STATE = 'chat.editingIndex';
/**
 * number | null — the assistant transcript index whose reply is being
 * regenerated in place, null = none. Added by W3 (replace-only regeneration):
 * `chat.streaming` carries the accumulated replacement text, and this cell tells
 * TranscriptStream WHICH persisted turn that text replaces, so the live row
 * paints at the target's position and every later turn stays mounted. Cleared by
 * the source plugin's `releaseBuffers` (success, cancel, failure and a
 * superseding settle) and by the core on a mode/session switch, exactly like the
 * other in-flight buffers.
 */
export const CHAT_REGENERATING_INDEX_STATE = 'chat.regeneratingIndex';

/** DashboardTheme — projected onto `.station[data-theme]`. */
export const UI_THEME_STATE = 'ui.theme';
/** DashboardDensity — projected onto `.station[data-density]`. */
export const UI_DENSITY_STATE = 'ui.density';
/** DashboardMotion — projected onto `.station[data-motion]`. */
export const UI_MOTION_STATE = 'ui.motion';

// ——— Service ids ———————————————————————————————————————————————————————————————
// Facade shapes belong to the plugin that registers them (the consumer names the
// type at the call site); T1 pins only the id, plus the two layout services the
// shell needs.

/** BrandSpec — layout plugin, read by the station bar. */
export const LAYOUT_BRAND_SERVICE = 'layout.brand';
/** readonly RegionSpec[] — layout plugin, read by the station grid. */
export const LAYOUT_REGIONS_SERVICE = 'layout.regions';
/** Conversation storage facade (CRUD over ../api or the browser-local store). */
export const CHAT_CONVERSATIONS_SERVICE = 'chat.conversations';
/** Inference provider facade (model catalog + streamed completions). */
export const CHAT_PROVIDER_SERVICE = 'chat.provider';
/** Speech facade wrapping the Web Speech API (../api/speech.ts). */
export const CHAT_SPEECH_SERVICE = 'chat.speech';
/** Agent registry store facade (../agents/index.ts). */
export const CHAT_AGENT_STORE_SERVICE = 'chat.agentStore';
/** Tool registry store facade (../agents/index.ts). */
export const CHAT_TOOL_STORE_SERVICE = 'chat.toolStore';
/**
 * ChatCells — the handle object every `chat.*` state cell lives in, published by
 * the chat CORE plugin (plugins/core.ts). Added by T3 because the plugin API has
 * no state reader: `DashboardPluginAPI` exposes only `state()` (a REGISTER call,
 * and duplicate ids throw `duplicate-state`), so a sibling chat plugin could
 * otherwise not reach the transcript at all. The core plugin owns every
 * `chat.*` cell; the sessions/source/transcript/system-prompt plugins resolve
 * this service lazily inside their handlers (`api.getService(CHAT_CELLS_SERVICE)`)
 * and read/write the cells — they never call `api.state()` for a `chat.*` id.
 * Views keep reading cells through `useDashboardValue(id)`, i.e. by id, and do
 * not need this service.
 */
export const CHAT_CELLS_SERVICE = 'chat.cells';
/**
 * ChatRuntime — the R3 conversation-keyed runtime published by the chat core
 * plugin (src/dashboard/runtime.ts). The `chat.*` cells above are the ACTIVE
 * surface's projection of this store; the store itself is authoritative for
 * every conversation that is not in front of the operator.
 *
 * Why a service rather than more cells: every `chat.*` STATE id belongs to the
 * core, and the keyed value is a MAP (one entry per `namespace/surface`), not a
 * single cell value. Components and plugins use it for three jobs:
 *   - capture the surface key of an async gesture (a file read, a send) so the
 *     completion lands in the conversation that started it;
 *   - take one run/phase lock for a specific conversation instead of the global
 *     `chat.status` gate;
 *   - guarantee the latest-select-wins rule through `beginSelection` /
 *     `selectionCurrent` tokens.
 * The shape is `ChatRuntime` in ../runtime (imported as a type by consumers).
 */
export const CHAT_RUNTIME_SERVICE = 'chat.runtime';
/**
 * ChatEpoch — the R7 staleness guard published by the chat core plugin
 * (plugins/core.ts): `{ capture, namespaceCurrent, surfaceCurrent }`. Every
 * long-running chat flow snapshots the pair before its first await and drops the
 * whole settle when the pair no longer matches, which is how an online->offline
 * switch (or a session switch) mid-flight detaches a stale response from the
 * surface it no longer owns while its storage write still lands in the namespace
 * it started in.
 */
export const CHAT_EPOCH_SERVICE = 'chat.cells.epoch';
/**
 * ChatActivity — the refcounted busy tracker behind `chat.status`, published by
 * the chat core plugin (plugins/core.ts). Added by T3 because `chat.status` is ONE
 * cell while the pre-rebuild UI tracked SIX independent booleans (`loading`,
 * `deleting`, `savingEdit`, `savingTitle`, `savingSystemPrompt`, `activeSend`,
 * components/ChatAssistantApp.tsx:2577-2605): with one label and no refcount, two
 * overlapping flows (a session listing and a send) race each other's writes and the
 * surface either shows a stale spinner or drops a live one. The tracker publishes
 * the strongest ACTIVE phase and returns to 'idle' only when the last flow in that
 * phase finishes. Shape:
 * `{ begin(phase), end(phase), current(), isBusy(phase) }`.
 */
export const CHAT_ACTIVITY_SERVICE = 'chat.cells.activity';
/**
 * ChatNoticeFeed — the transient notice strip's observable feed, published by
 * `chat.notices` (plugins/notices.ts, added by T5). A SERVICE rather than a state
 * cell because every `chat.*` STATE id belongs to the chat core; the handle is
 * state-shaped (`DashboardState<readonly ChatNotice[]>`), so a view subscribes with
 * `useDashboardState(instance.service(CHAT_NOTICES_SERVICE))` and never polls.
 * Rows arrive from `chat.notice` events, leave through `chat.notice.dismiss`, and
 * are dropped when the storage namespace changes (a mode switch). Errors do NOT
 * live here: they stay in `chat.error`, whose strip is the stage's (testid
 * `error-banner`, ChatStage.tsx:320-324).
 */
export const CHAT_NOTICES_SERVICE = 'chat.notices';
/**
 * ChatPreloadFeed — the hidden per-conversation preload bindings, published by
 * `chat.preload` (plugins/preload.ts). Added by T2:
 *
 *   - a conversation's "System block" control arms the target and the sidebar
 *     picks ANOTHER conversation as its source;
 *   - the source's LEADING system prompt plus its included, nonblank visible
 *     history are injected as a hidden prefix into the target's next OFFLINE
 *     request (online the server resolves the stored source id live);
 *   - neither transcript is modified, the source's own binding is never
 *     expanded (one level), and the target can never name itself.
 *
 * A SERVICE rather than a state cell for the same reason as `chat.notices`: every
 * `chat.*` STATE id belongs to the chat core. The handle is state-shaped
 * (`ChatPreloadFeed`), so a view binds to it with `useDashboardState` unchanged.
 * `plugins/source.ts` does NOT depend on this service for its offline injection:
 * the binding lives in local storage (`chat-assistant:preload-sources`) and a
 * pure helper reads it, so a standalone source-plugin composition still works.
 */
export const CHAT_PRELOAD_SERVICE = 'chat.preloads';

// ——— Command ids ———————————————————————————————————————————————————————————————
// Signature convention (documented per command so handler and caller agree):
//
//   chat.session.create      void              -> string              new session id
//   chat.session.select      string            -> void
//   chat.session.delete      string            -> void
//   chat.session.rename      SessionRenameInput-> void
//   chat.session.clear       void              -> void                DESELECT the open
//                                                 conversation: a client-only reset to
//                                                 the null/new-chat surface (issue 0003).
//                                                 Non-destructive (no store request, the
//                                                 sidebar list and the tracked ids are
//                                                 untouched) and silent (no
//                                                 `chat.session.selected`, whose payload
//                                                 requires a real `sessionId` string —
//                                                 the cells are authoritative). No-op on
//                                                 the null surface and REFUSED while a
//                                                 save or a reply is in flight (the
//                                                 open record still owns the surface).
//   chat.message.send        void              -> Promise<void>       sends chat.draft
//   chat.message.cancel      void              -> boolean             false = nothing in flight
//   chat.message.regenerate  number            -> Promise<void>       replace ONE assistant
//                                                 turn in place; the preceding
//                                                 transcript is the model context
//                                                 and later turns are untouched
//   chat.message.copy        number            -> Promise<boolean>   true = copied (R3)
//                                                 -1 = system-prompt draft
//   chat.message.fork        number            -> Promise<string>     new session id
//   chat.message.role        MessageRoleInput  -> void
//   chat.message.delete      number            -> void
//   chat.message.update      MessageUpdateInput-> void                auto-save on blur
//   chat.message.add         void              -> Promise<void>       append a blank turn
//                                                 (role alternates from the last turn;
//                                                 the turn is editable, focused and
//                                                 excluded from model context until typed)
//   chat.turn.toggle         number            -> void                collapse expand
//   chat.system.begin        void              -> void
//   chat.system.save         void              -> Promise<boolean>    true = persisted
//                                                 for the surface that committed it;
//                                                 the view pulses the system turn green
//                                                 on true (no notice row)
//   chat.system.cancel       void              -> void
//   chat.draft.set           string            -> void                ACTIVE key
//   chat.attachments.set     readonly ChatDraftAttachment[] -> void    ACTIVE key (R3)
//   chat.system.draft.set    string            -> void                ACTIVE key (R3)
//   chat.model.set           string            -> void
//   chat.agent.set           string            -> void                '' clears
//   chat.agent.create        void              -> string
//   chat.agent.save          AgentDefinition   -> void
//   chat.agent.delete        string            -> void
//   chat.tool.create         void              -> string
//   chat.tool.save           ToolDefinition    -> void
//   chat.tool.delete         string            -> void
//   chat.voice.start         void              -> void
//   chat.voice.stop          void              -> void
//   chat.mode.set            ChatMode          -> void
//   chat.providerBase.set    string            -> void
//   chat.harnessBase.set     string            -> string            normalized saved root
//                                                 ('' = cleared; a reload is needed
//                                                 only when the resolved root changes)
//   chat.notice.dismiss      number|void       -> number            rows left in the strip
// Added by T5 (voice): the two voice handlers are ASYNC at the seam —
// chat.voice.start hands back a Promise<void> (the Web Speech pre-check resolves
// through `chat.speech.start()`) and chat.voice.stop reports whether a session was
// torn down (boolean). Both stay `-> void` above because no caller reads them:
// VoiceButton.tsx:41 fires and forgets, which is exactly the oracle's toggle
// contract (components/ChatAssistantApp.tsx:4174-4270).
//   chat.autoscroll.toggle   void              -> boolean             new value
//   chat.composer.focus      void              -> void
//
// Skin commands (T1's theme plugin owns these; `ui.*` ids match `ui.*` state):
//
//   ui.theme.set             DashboardTheme    -> DashboardTheme      validated
//   ui.theme.toggle          void              -> DashboardTheme
//   ui.density.set           DashboardDensity  -> DashboardDensity    validated
//   ui.motion.set            DashboardMotion   -> DashboardMotion     validated

export const CHAT_SESSION_CREATE_COMMAND = 'chat.session.create';
export const CHAT_SESSION_SELECT_COMMAND = 'chat.session.select';
export const CHAT_SESSION_DELETE_COMMAND = 'chat.session.delete';
export const CHAT_SESSION_RENAME_COMMAND = 'chat.session.rename';
/**
 * Deselect the open conversation and return to the null/new-chat surface without
 * destroying the record (issue 0003). The handler reuses the SAME reset the
 * delete-active path proves (`adoptRecord(cells, null, [], null)`, plugins/sessions.ts),
 * so the transcript, collapse set, usage, system draft, both editor flags, autoscroll,
 * drawer and banner all return to their empty values while the sidebar row survives.
 * CLIENT-ONLY: no read/POST/PUT/DELETE, and the tracked-id cache is untouched. No
 * `chat.session.selected` is emitted (its payload is `{ sessionId: string }`); every
 * surface reads the cells, which are authoritative. It is a NO-OP on the null surface
 * (re-adopting would wipe that surface's prompt draft) and REFUSED while a save or a
 * reply is in flight (the open record still owns the surface); the sidebar's
 * already-selected row dispatches it, and the command is the real authority on
 * both refusals.
 */
export const CHAT_SESSION_CLEAR_COMMAND = 'chat.session.clear';

export const CHAT_MESSAGE_SEND_COMMAND = 'chat.message.send';
export const CHAT_MESSAGE_CANCEL_COMMAND = 'chat.message.cancel';
/**
 * Replace ONE assistant turn in place (input = its transcript index). The model
 * context is EXACTLY the messages before that index; the target row is rewritten
 * and every later row is preserved byte-for-byte.
 *
 * ONLINE the server owns the write: the command resolves the conversation's host
 * thread, calls the regenerate route (which derives the preceding context from
 * the raw transcript itself), streams into `chat.streaming` while
 * `chat.regeneratingIndex` names the target, then adopts the canonical re-read.
 * The client never PUTs the history online.
 *
 * OFFLINE the local store has no server route, so the command sends
 * `chat.transcript.slice(0, index)` to the configured provider and persists the
 * full array through `ConversationStore.replace` with only the target changed.
 *
 * One generation at a time: the command is refused while a send/regeneration is
 * in flight or a storage save owns the record (the send flow's guards). Cancelling
 * it is `chat.message.cancel` (the composer's stop control), which leaves every
 * message unchanged. The composer draft/attachments are never touched.
 */
export const CHAT_MESSAGE_REGENERATE_COMMAND = 'chat.message.regenerate';
export const CHAT_MESSAGE_COPY_COMMAND = 'chat.message.copy';
export const CHAT_MESSAGE_FORK_COMMAND = 'chat.message.fork';
export const CHAT_MESSAGE_ROLE_COMMAND = 'chat.message.role';
export const CHAT_MESSAGE_DELETE_COMMAND = 'chat.message.delete';
export const CHAT_MESSAGE_UPDATE_COMMAND = 'chat.message.update';
/**
 * Append one blank user/assistant turn to the open conversation, without the
 * composer. The role alternates from the previous conversational row (see
 * `nextChatRole` in ../../api/conversation.ts), the row persists immediately
 * with `included: false` so it never reaches the model until typed into, and the
 * transcript plugin focuses its inline editor. No active session = no-op.
 */
export const CHAT_MESSAGE_ADD_COMMAND = 'chat.message.add';

export const CHAT_TURN_TOGGLE_COMMAND = 'chat.turn.toggle';

export const CHAT_SYSTEM_BEGIN_COMMAND = 'chat.system.begin';
export const CHAT_SYSTEM_SAVE_COMMAND = 'chat.system.save';
export const CHAT_SYSTEM_CANCEL_COMMAND = 'chat.system.cancel';

export const CHAT_DRAFT_SET_COMMAND = 'chat.draft.set';
/**
 * `readonly ChatDraftAttachment[] -> void` — replace the ACTIVE surface's staged
 * attachment list (R3). The old graph wrote `chat.attachments` directly from the
 * component, which made a FileReader completion for conversation A overwrite
 * whatever B had staged after a switch. The command routes through the keyed
 * runtime; the component's read completion uses the keyed runtime API directly
 * when it must target the surface captured at paste time.
 */
export const CHAT_ATTACHMENTS_SET_COMMAND = 'chat.attachments.set';
/**
 * `string -> void` — replace the ACTIVE surface's system-prompt draft text. The
 * system-prompt plugin owns it (the draft text is conversation-keyed under R3);
 * TranscriptStream commits the DOM editor through this command before
 * `chat.system.save`.
 */
export const CHAT_SYSTEM_DRAFT_SET_COMMAND = 'chat.system.draft.set';
export const CHAT_MODEL_SET_COMMAND = 'chat.model.set';

export const CHAT_AGENT_SET_COMMAND = 'chat.agent.set';
export const CHAT_AGENT_CREATE_COMMAND = 'chat.agent.create';
export const CHAT_AGENT_SAVE_COMMAND = 'chat.agent.save';
export const CHAT_AGENT_DELETE_COMMAND = 'chat.agent.delete';

export const CHAT_TOOL_CREATE_COMMAND = 'chat.tool.create';
export const CHAT_TOOL_SAVE_COMMAND = 'chat.tool.save';
export const CHAT_TOOL_DELETE_COMMAND = 'chat.tool.delete';

export const CHAT_VOICE_START_COMMAND = 'chat.voice.start';
export const CHAT_VOICE_STOP_COMMAND = 'chat.voice.stop';

export const CHAT_MODE_SET_COMMAND = 'chat.mode.set';
export const CHAT_PROVIDER_BASE_SET_COMMAND = 'chat.providerBase.set';
export const CHAT_HARNESS_BASE_SET_COMMAND = 'chat.harnessBase.set';
export const CHAT_AUTOSCROLL_TOGGLE_COMMAND = 'chat.autoscroll.toggle';
export const CHAT_COMPOSER_FOCUS_COMMAND = 'chat.composer.focus';
/**
 * Removes one notice row (input = the row id) or the whole strip (no input), and
 * dismisses the surfaced `chat.error` alongside it. Registered by `chat.notices`
 * (plugins/notices.ts, added by T5); returns the rows still on screen.
 */
export const CHAT_NOTICE_DISMISS_COMMAND = 'chat.notice.dismiss';

// ——— Preload source (T2) ————————————————————————————————————————————————————
// Signatures (handler/caller contract):
//
//   chat.preload.arm     void               -> boolean        true = armed for the
//                                        open conversation. No-ops (false) on the
//                                        null surface; refuses while another
//                                        preload mutation runs, and refuses while
//                                        the ONLINE plugin is known unsupported
//                                        (the error banner carries the reason).
//   chat.preload.cancel  void               -> void           disarms; the binding
//                                        is untouched (that is what clear is for).
//                                        While a set/clear is still READING its
//                                        source it also ABORTS that attempt (no
//                                        durable write starts). While the durable
//                                        server write is APPLYING it is a no-op:
//                                        the control shows the applying state
//                                        instead of pretending to cancel it.
//   chat.preload.set     ChatPreloadSetInput -> Promise<boolean>
//                                        true = the binding is authoritative in the
//                                        active namespace. Refuses (false + banner)
//                                        a self binding, an empty source, a source
//                                        that does not exist in the ACTIVE
//                                        namespace, a target that is no longer
//                                        open (or a mode that moved mid-read), a
//                                        reply still in flight, and another preload
//                                        mutation still running. ONLINE it writes
//                                        `source_id` through the session plugin
//                                        route BEFORE publishing state, and never
//                                        navigates; OFFLINE it persists locally.
//   chat.preload.clear   ChatPreloadClearInput -> Promise<boolean>
//                                        true = the binding is gone. Works even
//                                        when the source was deleted (it never
//                                        reads the source); ONLINE the reset PATCH
//                                        is `{ source_id: null }`.
//
// Neither mutation changes `chat.activeSessionId`, the transcript, the draft or
// the attachments.
export const CHAT_PRELOAD_ARM_COMMAND = 'chat.preload.arm';
export const CHAT_PRELOAD_CANCEL_COMMAND = 'chat.preload.cancel';
export const CHAT_PRELOAD_SET_COMMAND = 'chat.preload.set';
export const CHAT_PRELOAD_CLEAR_COMMAND = 'chat.preload.clear';

export const UI_THEME_SET_COMMAND = 'ui.theme.set';
export const UI_THEME_TOGGLE_COMMAND = 'ui.theme.toggle';
export const UI_DENSITY_SET_COMMAND = 'ui.density.set';
export const UI_MOTION_SET_COMMAND = 'ui.motion.set';

// ——— Event ids ————————————————————————————————————————————————————————————————
// Events are LIVE ONLY: nothing is queued or replayed, so a view that mounts
// later must read state(id).get() for the truth. Payloads pass by reference —
// never mutate a payload you did not create.

/** { sessionId, title } */
export const CHAT_SESSION_CREATED_EVENT = 'chat.session.created';
/** { sessionId } */
export const CHAT_SESSION_SELECTED_EVENT = 'chat.session.selected';
/** { message } */
export const CHAT_ERROR_EVENT = 'chat.error';
/** { message } */
export const CHAT_NOTICE_EVENT = 'chat.notice';
/** { sessionId, requestId } */
export const CHAT_STREAM_STARTED_EVENT = 'chat.stream.started';
/** { sessionId, requestId, text } */
export const CHAT_STREAM_DELTA_EVENT = 'chat.stream.delta';
/** { sessionId, requestId, text } */
export const CHAT_STREAM_COMPLETED_EVENT = 'chat.stream.completed';
/** { sessionId, requestId, text } */
export const CHAT_STREAM_CANCELLED_EVENT = 'chat.stream.cancelled';/** { sessionId, turnCount } */
export const CHAT_TRANSCRIPT_UPDATED_EVENT = 'chat.transcript.updated';
/** DashboardTheme — emitted by ui.theme.set / ui.theme.toggle for repaint hosts. */
export const UI_THEME_CHANGED_EVENT = 'ui.theme.changed';

// ——— Event payload types ————————————————————————————————————————————————————————

export type SessionCreatedEvent = { sessionId: string; title: string };
export type SessionSelectedEvent = { sessionId: string };
/**
 * One banner announcement. `key` (R3) names the conversation the failure belongs
 * to when the emitter scopes it: the notices mirror writes `chat.error` only for
 * the ACTIVE key, so a background run's failure can never paint the chat the
 * operator is reading. Omitted = a genuinely global failure (catalog, settings,
 * a sidebar listing), which is always surfaced.
 */
export type NoticeEvent = { message: string; key?: string };
/**
 * One row of the transient notice strip (`chat.notices` service), added by T5.
 * NOT a state cell: every `chat.*` state id belongs to the chat core, so the
 * strip's feed is published as a SERVICE (CHAT_NOTICES_SERVICE) whose value is a
 * state-shaped handle — `useDashboardState` consumes it unchanged.
 */
export type ChatNoticeTone = 'info' | 'success' | 'warn';
export type ChatNotice = {
    /** Monotonic row id: the React key AND the `chat.notice.dismiss` input. */
    id: number;
    message: string;
    tone: ChatNoticeTone;
    /** Wall-clock emission instant (`Date.now()`), for ordering and stale rows. */
    at: number;
};
/** Observable feed of the strip's rows (immutable writes, SameValueZero no-ops). */
export type ChatNoticeFeed = DashboardState<readonly ChatNotice[]>;

/**
 * One hidden preload binding as the UI reads it: the id of the conversation whose
 * leading system prompt and visible history are injected into the target's NEXT
 * model request. Nothing is ever appended to either transcript.
 */
export type ChatPreloadBinding = { sourceId: string };

/**
 * Availability of the ONLINE `chat-preload` server plugin.
 *
 *   'unknown'     — not established yet (an online hydration is in flight, or the
 *                   surface has never been selected online). Arming is allowed;
 *                   the first set reports the truth.
 *   'supported'   — the server answered a session-plugin read/write, so the id is
 *                   stored server-side and resolved live at send time.
 *   'unsupported' — the server does not ship the plugin (older deployment). The
 *                   UI should disable the control and explain; `chat.preload.set`
 *                   refuses with a clear message instead of a raw 404 sentence.
 * Offline mode is always 'supported' (the binding is local storage).
 */
export type ChatPreloadSupport = 'unknown' | 'supported' | 'unsupported';

/**
 * Phase of the ONE in-flight preload set/clear (`ChatPreloadState.applyingPhase`).
 *
 *   'idle'     — nothing is running; `chat.preload.cancel` is always available.
 *   'reading'  — the source is being resolved/validated. NO durable write has
 *                started, so `chat.preload.cancel` ABORTS the attempt and leaves
 *                the previous binding untouched.
 *   'applying' — a session-plugin PATCH is in flight and CANNOT be aborted. The
 *                controls show a non-cancellable applying state, sending and
 *                competing mutations are paused (the 'saving' activity phase), and
 *                the completed write reconciles the state truthfully instead of
 *                pretending it was canceled.
 */
export type ChatPreloadApplyPhase = 'idle' | 'reading' | 'applying';

/**
 * Every value the `chat.preload` plugin publishes (`CHAT_PRELOAD_SERVICE`).
 *
 * A SERVICE whose value is a state-shaped handle (`ChatPreloadFeed`), never a
 * `chat.*` state cell: every cell id belongs to the chat core (plugins/core.ts),
 * so a sibling plugin cannot claim one. Views subscribe to the service exactly
 * like a cell (`useDashboardState`).
 *
 * `bindings` is the ACTIVE transport's map (offline = the durable local document,
 * online = the IN-MEMORY server-authoritative map; localStorage is only its
 * best-effort cache). It is a RECORD keyed by TARGET conversation id: the target
 * uses the source it names, one level deep. The source's own bindings are never
 * merged into the injection.
 */
export type ChatPreloadState = {
    bindings: Readonly<Record<string, ChatPreloadBinding>>;
    /**
     * The target whose "choose a preload source" gesture is armed, null = none.
     * Arming is client-only state: it selects the sidebar picker's target and is
     * disarmed by `chat.preload.cancel`, by a set/clear, and IMMEDIATELY (published,
     * not deferred) by a conversation or mode change. Cancel does NOT clear a
     * binding.
     */
    armedTargetId: string | null;
    support: ChatPreloadSupport;
    /**
     * The online target whose server-side source id is being read right now, null
     * = no hydration in flight. The sidebar may use it for a quiet skeleton; a
     * stale hydration never overwrites a newer selection (see plugins/preload.ts).
     */
    hydratingTargetId: string | null;
    /**
     * The target whose set/clear is in flight ON THIS SURFACE, null = no mutation
     * published here. A durable PATCH that outlives a conversation/mode move keeps
     * running scoped to its original namespace (and keeps the 'saving' slot), but
     * it is deliberately not painted as the new surface's state.
     */
    applyingTargetId: string | null;
    /** Phase of that mutation; 'idle' exactly when `applyingTargetId` is null. */
    applyingPhase: ChatPreloadApplyPhase;
};
/** Observable feed of the preload bindings (one published snapshot per change). */
export type ChatPreloadFeed = DashboardState<ChatPreloadState>;


export type StreamStartedEvent = { sessionId: string; requestId: string };
export type StreamDeltaEvent = { sessionId: string; requestId: string; text: string };
export type StreamCompletedEvent = { sessionId: string; requestId: string; text: string };
/**
 * `text` is whatever arrived before the abort (possibly ''), the same snapshot the
 * completed event carries — the provider facade resolves an aborted stream rather
 * than rejecting it (services/provider.ts:189-194), so the partial reply survives
 * to the surface that is still rendering it.
 */
export type StreamCancelledEvent = { sessionId: string; requestId: string; text: string };
export type TranscriptUpdatedEvent = { sessionId: string; turnCount: number };

// ——— Contribution ids ———————————————————————————————————————————————————————————
// Unique PER SLOT, so the same suffix may appear in two channels; a duplicate
// inside one channel throws `duplicate-contribution`.
//
// FINAL CONTRIBUTION GRAPH (what the shell renders, one winner per channel):
//
//   layout.sidebar  layout.sidebar.placeholder  0   descriptor fallback (layout.ts)
//                   chat.sidebar               40   ChatSidebar                (surfaces.ts)
//   layout.stage    layout.stage.placeholder   0   descriptor fallback (layout.ts)
//                   chat.stage                50   ChatStageSlot              (surfaces.ts)
//   layout.aside    layout.aside.placeholder   0   descriptor fallback (layout.ts)
//                   chat.inspector            60   ChatInspector              (surfaces.ts)
//   layout.status   (nothing registered — the bar shows the brand chip; an add-on
//                    that wants a live chip takes any order, the channel is open)
//
// THE BANDS: 0 is the layout fallback, 40/50/60 are the real surfaces. T3's
// component placeholders at 10/20/30 are retired (the `chat.*.placeholder` ids are
// gone from the graph and components/Placeholder*.tsx is deleted), so a new
// contribution that wants to REPLACE a column takes that column's band + 10 and one
// that wants to sit BELOW it takes a lower number. Never tie inside one channel:
// the shell renders the last contribution of the sorted list, and ties resolve to
// the plugin that registered later (see WorkstationShell.tsx:62-81).
//
// Plugin ids of the add-ons are declared by their own modules, not here, because
// PLUGIN_IDS below was frozen before they existed: `chat.agents`
// (plugins/agents.ts:51), `chat.tools` (plugins/tools.ts:46), `chat.inputs`
// (plugins/inputs.ts:46) and `chat.surfaces` (plugins/surfaces.ts:53).

/** Plugin-owned contribution ids (also the React key of the rendered region). */
export const PLUGIN_IDS = {
    layout: 'layout',
    theme: 'theme',
    // T3 (chat core) plugin ids. `requires` is the only reordering mechanism, so
    // the graph is: layout -> theme -> chat.core -> chat.preload -> chat.source ->
    // chat.sessions -> chat.transcript -> chat.system-prompt -> add-ons. (Before
    // T2 the source/sessions order in this comment was reversed relative to
    // plugins/chat.ts; the array there is the authority.)
    chatCore: 'chat.core',
    // T2: the hidden preload source. Declared between the core and the transport so
    // the graph reads `chat.core -> chat.preload -> chat.source`; the source
    // plugin does NOT require it (its offline injection reads local storage
    // through a pure helper), which keeps a standalone source composition legal.
    chatPreload: 'chat.preload',
    chatSessions: 'chat.sessions',
    chatSource: 'chat.source',
    chatTranscript: 'chat.transcript',
    chatSystemPrompt: 'chat.system-prompt',
    // T5 add-on ids (settings / voice / notices). All three run AFTER the chat set
    // (they read `chat.cells`, `chat.cells.epoch`, `chat.cells.activity` and the
    // `chat.message.send` / `chat.message.cancel` commands), so composition.ts or
    // plugins/extras.ts must append them in this order:
    //   chat.settings -> chat.voice -> chat.notices
    // `chat.notices` last because it subscribes to the `chat.error` / `chat.notice`
    // events every earlier plugin emits, and `chat.voice` before
    // `chat.notices` only matters for readability of the strip's ordering. The
    // remaining add-ons (`chat.agents`, `chat.tools`, `chat.inputs`,
    // `chat.surfaces`) sit between the chat set and these three, or after them, as
    // plugins/extras.ts documents.
    chatSettings: 'chat.settings',
    chatVoice: 'chat.voice',
    chatNotices: 'chat.notices'
} as const;

/**
 * T1's placeholder contributions, one per region. They are the order-0 fallback:
 * a channel with no owner still renders the shell's panel chrome instead of an
 * empty column, and any real contribution replaces them (the shell renders only
 * the highest-ordered contribution per region — see WorkstationShell.tsx).
 */
export const LAYOUT_SIDEBAR_PLACEHOLDER = 'layout.sidebar.placeholder';
export const LAYOUT_STAGE_PLACEHOLDER = 'layout.stage.placeholder';
export const LAYOUT_ASIDE_PLACEHOLDER = 'layout.aside.placeholder';
