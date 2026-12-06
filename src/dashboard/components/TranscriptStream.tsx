// TranscriptStream — the transcript list: persisted turns, the system-prompt
// draft turn, the in-flight user bubble and the live assistant reply.
//
// BEHAVIOR ORACLE (read-only): src/components/ChatAssistantApp.tsx
//   - the system-prompt draft turn            4900-5022 (placeholder 'no prompt',
//                                             click-to-edit, sticky index -1)
//   - the pending user bubble                 5027-5043
//   - the streaming assistant turn            5044-5066 (three-dot loading state)
//   - the empty state                         5069-5072
//   - `streaming() === '' ? dots : text`      2552-2561 (the reported "blank box")
//
// THE LIST IS THE SCROLL CONTAINER. `ChatStage` owns its ref (one writer per
// scroll surface) and hands the per-section jump callback back down, so the
// chevrons, the follow effect and the sticky gates all measure the same element.
//
// LIVE REGION: `role="log"` + `aria-live` are declared AT MOUNT and never
// toggled — flipping aria-live when a run starts makes the browser treat the whole
// list as newly-live and re-announce existing entries (the review finding carried
// over from the example's TranscriptStream, packages/rightless/dashboards/example/
// src/components/TranscriptStream.tsx:79-88). `aria-atomic="false"` +
// `aria-relevant="additions text"` announce only what arrived.
//
// NO MARKDOWN: every body is one text node; the streaming text is the provider's
// accumulated snapshot rendered the same way.
import { useCallback, useRef, useState } from 'react';
import type { MouseEvent, RefObject } from 'react';
import type { ChatTurn } from '../contract';
import {
    CHAT_ACTIVE_SESSION_STATE,
    CHAT_COLLAPSED_TURNS_STATE,
    CHAT_EDITING_INDEX_STATE,
    CHAT_EDITING_SYSTEM_STATE,
    CHAT_MODEL_STATE,
    CHAT_MESSAGE_ADD_COMMAND,
    CHAT_MESSAGE_COPY_COMMAND,
    CHAT_PENDING_STATE,
    CHAT_STATUS_STATE,
    CHAT_STREAMING_STATE,
    CHAT_STREAMING_TURN_SENTINEL,
    CHAT_SYSTEM_BEGIN_COMMAND,
    CHAT_SYSTEM_CANCEL_COMMAND,
    CHAT_SYSTEM_DRAFT_STATE,
    CHAT_SYSTEM_SAVE_COMMAND,
    CHAT_TURN_TOGGLE_COMMAND,
    CHAT_TURNS_STATE,
    type ChatPendingTurn,
    type ChatStatus
} from '../contract';
import { nextChatRole } from '../../api/conversation';
import { useDashboardValue } from '../state-hooks';
import { useWorkbench } from '../workbench';
import { ChatAttachmentChips } from './ChatAttachmentChips';
import { MessageTurn, useStickyStrip } from './MessageTurn';
import { InlineEdit } from './InlineEdit';
import { useModelLabels } from './ModelPicker';
import { CheckIcon, CopyIcon, PlusIcon } from '../../icons';
import { useCopyFeedback } from './useCopyFeedback';

// Stable empty list: `useSyncExternalStore` compares snapshots by reference.
const NO_TURNS: readonly ChatTurn[] = [];
/** Same, for the fold set the live streaming row reads its own sentinel from. */
const NO_COLLAPSED_TURNS: readonly number[] = [];

export type TranscriptStreamProps = {
    /** The stage's ref to the `[data-testid="transcript"]` scroll container. */
    listRef?: RefObject<HTMLOListElement>;
    /** Section-local edge jump (see ChatStage.jumpTurnEdge). */
    onJumpTurnEdge?: (testId: string, toTop: boolean) => void;
    /**
     * Overrides the status-derived rule. False hides every turn's mutation
     * controls (a delete or a prompt-persist owns the record). Omitted = read
     * `chat.status`, which is what the standalone surface does.
     */
    showControls?: boolean;
};

export function TranscriptStream({ listRef, onJumpTurnEdge, showControls }: TranscriptStreamProps) {
    const instance = useWorkbench();
    const turns = useDashboardValue<readonly ChatTurn[]>(CHAT_TURNS_STATE) ?? NO_TURNS;
    const pending = useDashboardValue<ChatPendingTurn | null>(CHAT_PENDING_STATE);
    const streaming = useDashboardValue<string>(CHAT_STREAMING_STATE);
    const status = useDashboardValue<ChatStatus>(CHAT_STATUS_STATE);
    const activeSessionId = useDashboardValue<string | null>(CHAT_ACTIVE_SESSION_STATE);
    const systemDraft = useDashboardValue<string>(CHAT_SYSTEM_DRAFT_STATE);
    const editingSystem = useDashboardValue<boolean>(CHAT_EDITING_SYSTEM_STATE);
    const model = useDashboardValue<string>(CHAT_MODEL_STATE);
    // The live assistant row is not a transcript turn (its index does not exist
    // until the send settles), so its fold flag rides the same cell under the
    // streaming sentinel — see contract.ts `CHAT_STREAMING_TURN_SENTINEL`.
    const collapsedTurns =
        useDashboardValue<readonly number[]>(CHAT_COLLAPSED_TURNS_STATE) ?? NO_COLLAPSED_TURNS;
    const streamingCollapsed = collapsedTurns.includes(CHAT_STREAMING_TURN_SENTINEL);
    const { labelFor } = useModelLabels();
    // R3: the draft prompt's copy button shares the message strip's tick contract.
    // The clipboard work runs through `chat.message.copy` at the -1 sentinel, so
    // failures keep the plugin's existing error-banner reporting and the tick is
    // shown only for a `true` result.
    const systemCopy = useCopyFeedback();

    const pendingText = pending === null ? '' : pending.text;
    // A reply is in flight while the user's text is un-answered, while any partial
    // text exists, or while the domain plugin says it is generating. Any one of
    // those alone is enough: a send sets pending before the first delta, a resume
    // can stream without a local pending, and `status` covers the waiting phase.
    const inFlight = pendingText !== '' || streaming !== '' || status === 'sending' || status === 'streaming';

    // ——— the store-owned editor ———————————————————————————————————————————
    // `chat.editingIndex` (number | null) is the transcript's inline-editor cell,
    // added to contract.ts by the chat core plugin precisely because "a
    // component-local editor index could not feed `chat.turns`" (contract.ts
    // 312-320). There is no begin/cancel COMMAND for it, so the view writes the
    // cell — the same precedent the core plugin itself follows for `chat.turns`,
    // and the one this task follows for `chat.sidebarTab` / `chat.drawerOpen`.
    // One editor for the whole surface, enforced by the cell holding one index.
    const editingIndex = useDashboardValue<number | null>(CHAT_EDITING_INDEX_STATE);
    // The click POINT offset captured on the opening click, consumed by the
    // remounted editor (null = caret at the text end, the jsdom fallback). This
    // one value stays component-local: it is pure view geometry, not state.
    const [caretOffset, setCaretOffset] = useState<number | null>(null);

    const beginEdit = useCallback(
        (index: number, offset: number | null) => {
            setCaretOffset(offset);
            instance.state<number | null>(CHAT_EDITING_INDEX_STATE).set(index);
        },
        [instance]
    );
    const endEdit = useCallback(() => {
        setCaretOffset(null);
        instance.state<number | null>(CHAT_EDITING_INDEX_STATE).set(null);
    }, [instance]);

    // Collapse is never restricted by the run: the live reply folds/unfolds
    // through the same command a persisted turn uses, on its sentinel index.
    const toggleStreaming = () => instance.execute<number>(CHAT_TURN_TOGGLE_COMMAND, CHAT_STREAMING_TURN_SENTINEL);
    // Blank header space is the toggle too (same rule as MessageTurn): a click on
    // a control keeps that control's action and never toggles twice.
    const toggleStreamingFromHeader = (event: MouseEvent<HTMLDivElement>) => {
        const target = event.target;
        if (target instanceof Element && target.closest('button') !== null) return;
        toggleStreaming();
    };

    const anyEditing = editingIndex !== null || editingSystem || turns.some((turn) => turn.editing);

    // ——— the add-turn control ——————————————————————————————————————————————
    // One `+` at the end of the list appends a blank turn; the ROLE alternates
    // from the last conversational row (`nextChatRole`), so no second button is
    // needed. It exists only on an open, idle conversation: while a save owns
    // the record, while a reply is in flight, while any inline editor is open,
    // or on the new-chat surface there is no coherent row to append.
    const addRole = nextChatRole(turns.map((turn) => turn.message));
    const addVisible =
        activeSessionId !== null && status === 'idle' && !inFlight && !anyEditing;
    const addMessage = () => {
        void instance.execute<void, Promise<void>>(CHAT_MESSAGE_ADD_COMMAND);
    };

    // ——— the system-prompt draft turn (sticky sentinel index -1) ——————————————
    // It leads the chat even when EMPTY, showing the literal placeholder
    // "no prompt"; the copy action only exists once there is real text to copy
    // (oracle 4384-4391). It yields to a persisted leading system turn, which the
    // domain plugin represents by simply not exposing a draft (empty cell) and
    // rendering turn 0 as the system row.
    const draftRef = useRef<HTMLLIElement | null>(null);
    const draftControlsRef = useRef<HTMLDivElement | null>(null);
    const draftFloating = useStickyStrip(draftRef, draftControlsRef, `${editingSystem}:${systemDraft.length}`);
    const systemEmpty = systemDraft.trim() === '';
    // Mutation chrome visibility: an explicit prop wins, otherwise the status
    // rule — a history-rewriting save owns the record, provider waiting and
    // streaming deliberately do NOT (the dashboard must not look frozen).
    const controlsShown = showControls ?? status !== 'saving';

    const saveSystemDraft = (text: string) => {
        // `chat.system.save` takes void, so the committed DOM text is published to
        // its cell first: contract.ts registers `chat.systemDraft` as state but
        // publishes no system-draft setter command (same gap as the sidebar tab /
        // drawer cells — see the ChatSidebar header note).
        instance.state<string>(CHAT_SYSTEM_DRAFT_STATE).set(text);
        void instance.execute<void, Promise<void>>(CHAT_SYSTEM_SAVE_COMMAND);
    };

    // The draft row's own editor opens through `chat.system.begin` (the system-prompt
    // plugin owns the seed + the `-1` collapse sentinel), and closes through
    // `chat.system.cancel`, which reverts the DOM by unmounting the editor.
    const beginSystemEdit = () => instance.execute<void>(CHAT_SYSTEM_BEGIN_COMMAND);
    const cancelSystemEdit = () => instance.execute<void>(CHAT_SYSTEM_CANCEL_COMMAND);

    return (
        <ol
            className="stream__list"
            ref={listRef}
            data-testid="transcript"
            aria-label="Transcript"
            role="log"
            aria-live="polite"
            aria-atomic="false"
            aria-relevant="additions text"
        >
            {/* ——— system prompt: draft turn ———————————————————————————————— */}
            {/* The draft row leads the chat exactly while the record has NO
                persisted leading system turn — `hasPersistedSystemPrompt`'s
                inverse in the oracle (4363-4365), where the same row renders even
                when the draft is EMPTY (placeholder "no prompt"). */}
            {turns.length === 0 || turns[0]?.role !== 'system' ? (
                <li
                    ref={draftRef}
                    className="msg msg--system"
                    data-editing={editingSystem ? 'true' : 'false'}
                    data-phase="draft"
                    data-testid="system-prompt-turn"
                >
                    {/* First child = the header row the sticky gate measures
                        against (same shape as every persisted turn). */}
                    <div className="msg__head">
                        <div className="msg__lead" data-align="left">
                            {/* Nothing to fold on a draft row, so the label is a
                                plain span (oracle 4900-4913). */}
                            <span className="msg__role" data-testid="system-prompt-label">
                                system
                            </span>
                        </div>
                    </div>

                    {/* Keyed view/edit remount: abandoning the edit reverts the DOM,
                        which React reconciliation cannot do to a mutated
                        contentEditable node. */}
                    {editingSystem ? (
                        <InlineEdit
                            key="edit"
                            element="div"
                            className="msg__text msg__text--edit"
                            value={systemDraft}
                            caretOffset={systemDraft.length}
                            testId="system-prompt-value"
                            ariaLabel="Edit system prompt"
                            onCommit={saveSystemDraft}
                            onCancel={() => instance.execute<void>(CHAT_SYSTEM_CANCEL_COMMAND)}
                        />
                    ) : (
                        <div
                            key="view"
                            className="msg__text"
                            role="button"
                            tabIndex={0}
                            title="Click to edit"
                            data-empty={systemEmpty}
                            data-testid="system-prompt-value"
                            onClick={() => instance.execute<void>(CHAT_SYSTEM_BEGIN_COMMAND)}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault();
                                    instance.execute<void>(CHAT_SYSTEM_BEGIN_COMMAND);
                                }
                            }}
                        >
                            {systemEmpty ? 'no prompt' : systemDraft}
                        </div>
                    )}

                    {/* The draft row's strip: copy only (a draft has no fork/role/
                        delete), and it STAYS RENDERED while its own editor is
                        open, greyed + disabled — the producing-chrome-never-
                        disappears rule (oracle 4975-4981). */}
                    {!systemEmpty && controlsShown ? (
                        <div
                            ref={draftControlsRef}
                            className={draftFloating ? 'msg__controls is-floating' : 'msg__controls'}
                            data-floating={draftFloating ? 'true' : 'false'}
                            data-testid="system-prompt-controls"
                        >
                            <span className="msg__jump" aria-hidden="true" />
                            <span className="msg__actions" role="group" aria-label="System prompt actions">
                                <button
                                    type="button"
                                    className="msg__ghost"
                                    disabled={editingSystem}
                                    aria-label={systemCopy.copied ? 'Copied' : 'Copy system prompt'}
                                    title={systemCopy.copied ? 'Copied' : 'Copy system prompt'}
                                    data-copied={systemCopy.copied ? 'true' : 'false'}
                                    data-testid="copy-system-prompt"
                                    // Copying is a PURE CLIENT-SIDE action in the
                                    // oracle (3659-3680): the raw text goes to the
                                    // clipboard and storage is never touched. The
                                    // message copy command already resolves the draft
                                    // at its -1 sentinel, so the draft reuses that
                                    // clipboard seam (alias fallback, failure banner)
                                    // instead of calling navigator.clipboard directly.
                                    // `useCopyFeedback` shows the tick only when the
                                    // command resolves true, for 1000 ms.
                                    onClick={() =>
                                        systemCopy.run(() =>
                                            instance.execute<number, Promise<boolean>>(
                                                CHAT_MESSAGE_COPY_COMMAND,
                                                -1
                                            )
                                        )
                                    }
                                >
                                    {systemCopy.copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                                </button>
                            </span>
                        </div>
                    ) : null}
                </li>
            ) : null}

            {/* ——— persisted turns ————————————————————————————————————————— */}
            {turns.map((turn) => (
                <MessageTurn
                    key={`${turn.role}-${turn.index}`}
                    turn={turn}
                    labelFor={labelFor}
                    // The store's flag OR the list-local index — see the lifted
                    // editor above (a row never owns the one-editor rule alone).
                    editing={turn.editing || editingIndex === turn.index}
                    caretOffset={editingIndex === turn.index ? caretOffset : null}
                    anyEditing={anyEditing}
                    showControls={controlsShown}
                    onJump={onJumpTurnEdge}
                    onEditStart={beginEdit}
                    onEditEnd={endEdit}
                />
            ))}

            {/* ——— the in-flight user bubble ——————————————————————————————— */}
            {/* In-flight turns carry the SAME top-left attribution label as
                persisted ones, so the turn chrome does not jump on completion;
                they carry NO controls panel, hence no section chevrons either
                (oracle 5027-5043). The pending USER row is a plain label; the
                streaming ASSISTANT row is a real collapse handle — hiding a
                growing reply must never be restricted by the run. */}
            {pendingText !== '' ? (
                <li className="msg msg--user" data-phase="pending" data-testid="pending-user-turn">
                    <div className="msg__head">
                        <div className="msg__lead" data-align="right">
                            <span className="msg__role" data-testid="pending-user-label">
                                user
                            </span>
                        </div>
                    </div>
                    <div className="msg__text" data-testid="pending-user-message">
                        {pendingText}
                    </div>
                    {/* R4: the in-flight bubble shows the sent chips read-only, so
                        the UI does not regress to marker-only text between send and
                        settle. No remove control: the turn is already on its way. */}
                    <ChatAttachmentChips
                        attachments={pending?.attachments ?? []}
                        testId="pending-attachments"
                        label="Pending attachments"
                        variant="pending"
                    />
                </li>
            ) : null}

            {/* ——— the streaming assistant turn ———————————————————————————— */}
            {inFlight ? (
                <li
                    className="msg msg--assistant"
                    data-phase="streaming"
                    data-collapsed={streamingCollapsed ? 'true' : 'false'}
                    data-testid="streaming-turn"
                >
                    <div className="msg__head" onClick={toggleStreamingFromHeader}>
                        <div className="msg__lead" data-align="left">
                            {/* The in-flight row is marked with the model PRODUCING
                                it — the send's model. The contract exposes only the
                                selected `chat.model`, which is the same value while
                                the send owns the surface (oracle 5044-5051). The
                                label is the collapse toggle, exactly as on a settled
                                row, so the reply can be folded at any moment. */}
                            <button
                                type="button"
                                className="msg__label"
                                aria-expanded={!streamingCollapsed}
                                aria-label={streamingCollapsed ? 'Expand message' : 'Collapse message'}
                                title={streamingCollapsed ? 'Expand message' : 'Collapse message'}
                                data-testid="collapse-streaming-message"
                                onClick={toggleStreaming}
                            >
                                <span className="msg__role" data-testid="streaming-message-model">
                                    {labelFor(model)}
                                </span>
                            </button>
                            {streamingCollapsed && streaming !== '' ? (
                                // Collapsed live row: the first line so far, on the
                                // label's line, exactly like a settled folded turn.
                                <button
                                    type="button"
                                    className="msg__preview"
                                    data-align="left"
                                    title="Expand message"
                                    data-testid="streaming-message-preview"
                                    onClick={toggleStreaming}
                                >
                                    {streaming.split('\n')[0]}
                                </button>
                            ) : null}
                        </div>
                    </div>
                    {/* A collapsed reply paints no bubble — that is the point of
                        folding it while it streams. LOADING STATE: before the
                        provider delivers its first token `chat.streaming` is ''
                        and the bubble would render as a featureless blank box. The
                        three-dot pulse fills that phase, and the FIRST token swaps
                        it for the live text — the two states never render together
                        (oracle 2552-2561). */}
                    {streamingCollapsed ? null : streaming === '' ? (
                        <div className="msg__loading" role="status" data-testid="streaming-loading">
                            {/* Three dots; the stagger is CSS (`.msg__dot:nth-child`),
                                not an inline animation-delay, so the reduced-motion
                                token in tokens.css zeroes it like every other
                                animation in the skin. */}
                            <span className="msg__dot" />
                            <span className="msg__dot" />
                            <span className="msg__dot" />
                        </div>
                    ) : (
                        <div className="msg__text" data-testid="streaming-message">
                            {streaming}
                        </div>
                    )}
                </li>
            ) : null}

            {/* ——— empty state ———————————————————————————————————————————— */}
            {turns.length === 0 && pendingText === '' && streaming === '' ? (
                <li className="stream__empty" data-testid="empty-chat-state">
                    <strong>Start a conversation</strong>
                    <span>Ask the assistant anything to create your first chat.</span>
                </li>
            ) : null}

            {/* ——— add turn —————————————————————————————————————————————— */}
            {/* The ONE trailing `+`: it appends a blank row of the ROLE the
                conversation alternates to (`nextChatRole`), persists it, and the
                domain plugin focuses its inline editor. Hidden whenever the record
                is being rewritten, a reply is in flight, an editor is open, or no
                conversation is selected. The margin-top:auto on `.stream__add`
                docks a short transcript's control at the bottom of the free stage
                area, exactly like the agent editor's end-of-list "+". */}
            {addVisible ? (
                <li className="stream__add">
                    <button
                        type="button"
                        className="stream__add-button"
                        aria-label={`Add ${addRole} message`}
                        title={`Add ${addRole} message`}
                        data-testid="add-message"
                        onClick={addMessage}
                    >
                        <PlusIcon size={14} />
                    </button>
                </li>
            ) : null}
        </ol>
    );
}
