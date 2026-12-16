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
import { useCallback, useEffect, useRef, useState } from 'react';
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
    CHAT_REGENERATING_INDEX_STATE,
    CHAT_RUNTIME_SERVICE,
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
import { useDashboardValue, useOptionalDashboardService } from '../state-hooks';
import type { ChatRuntime } from '../runtime';
import { useWorkbench } from '../workbench';
import { ChatAttachmentChips } from './ChatAttachmentChips';
import { MessageTurn, useStickyStrip } from './MessageTurn';
import { StreamingTurn } from './StreamingTurn';
import { InlineEdit } from './InlineEdit';
import { PreloadControl } from './PreloadControl';
import { useModelLabels } from './ModelPicker';
import { CheckIcon, CopyIcon, PlusIcon } from '../../icons';
import { useCopyFeedback } from './useCopyFeedback';

// Stable empty list: `useSyncExternalStore` compares snapshots by reference.
const NO_TURNS: readonly ChatTurn[] = [];
/** Same, for the fold set the live streaming row reads its own sentinel from. */
const NO_COLLAPSED_TURNS: readonly number[] = [];
/**
 * The system-prompt DRAFT turn's identity inside `chat.collapsedTurns` — the
 * same `-1` sentinel the plugins document (plugins/system-prompt.ts:14-19,
 * contract.ts:483-492) and that `chat.turn.toggle` already accepts
 * (plugins/transcript.ts:509-522). The draft is NOT a transcript row (core.ts
 * `buildTurns` excludes it), so it cannot be folded through a `ChatTurn.index`;
 * this constant is the row's own handle. There is no exported contract
 * constant for it (only the streaming `-2` is exported), hence the local value.
 */
const SYSTEM_PROMPT_DRAFT_TURN = -1;

/**
 * How long a successful system-prompt save keeps the system turn's green pulse
 * (see `saveSystemDraft`). Exported so the component test can pin the timeout.
 */
export const SYSTEM_SAVE_FLASH_MS = 900;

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
    // Optional for component-only compositions; production always provides it.
    const runtime = useOptionalDashboardService<ChatRuntime>(CHAT_RUNTIME_SERVICE);
    const turns = useDashboardValue<readonly ChatTurn[]>(CHAT_TURNS_STATE) ?? NO_TURNS;
    const pending = useDashboardValue<ChatPendingTurn | null>(CHAT_PENDING_STATE);
    const streaming = useDashboardValue<string>(CHAT_STREAMING_STATE);
    // W3: the transcript index whose persisted row is being replaced by the live
    // buffer. Null = no regeneration. While set, the live row paints AT THAT
    // POSITION and the tail streaming row is suppressed (one generation only).
    const regeneratingIndex =
        useDashboardValue<number | null>(CHAT_REGENERATING_INDEX_STATE) ?? null;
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
    // The DRAFT row's fold flag rides the same cell under its own `-1` sentinel
    // (see SYSTEM_PROMPT_DRAFT_TURN above): the state layer was designed for this
    // fold, only the view was left unwired (issue 0001).
    const draftCollapsed = collapsedTurns.includes(SYSTEM_PROMPT_DRAFT_TURN);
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
    // A regeneration target IS a real transcript row, so its live row folds
    // through the same command at its own index: the fold therefore survives the
    // settle (the persisted turn shows the state the live row had).
    //
    // The DRAFT row folds the same way, at its own `-1` sentinel. Folding is NOT
    // disabled while the draft editor is open (unlike MessageTurn, whose live edit
    // would be lost with no save seam): the draft's blur already commits the typed
    // text through `saveSystemDraft` before this click's toggle runs, and unfolding
    // remounts the editor from `chat.systemDraft`.
    const toggleDraft = () => instance.execute<number>(CHAT_TURN_TOGGLE_COMMAND, SYSTEM_PROMPT_DRAFT_TURN);
    // Same one-target header rule as StreamingTurn/MessageTurn: the blank space in
    // the header row toggles, a click that lands on a button (the label itself, the
    // preview) is that button's own action and must not fire a second toggle by
    // bubbling into this handler.
    const toggleDraftFromHeader = (event: MouseEvent<HTMLDivElement>) => {
        const target = event.target;
        if (target instanceof Element && target.closest('button') !== null) return;
        toggleDraft();
    };

    const anyEditing = editingIndex !== null || editingSystem || turns.some((turn) => turn.editing);

    // ——— the add-turn control ——————————————————————————————————————————————
    // One `+` at the end of the list appends a blank turn; the ROLE alternates
    // from the last conversational row (`nextChatRole`), so no second button is
    // needed. It exists only on an open, idle conversation: while a save owns
    // the record, while a reply is in flight, while the system-prompt draft
    // editor is open, or on the new-chat surface there is no coherent row to
    // append. An open MESSAGE editor does NOT hide it: the freshly appended row
    // is editable immediately, and the operator must be able to append another
    // row without closing that editor first.
    const addRole = nextChatRole(turns.map((turn) => turn.message));
    const addVisible =
        activeSessionId !== null &&
        status === 'idle' &&
        !inFlight &&
        !editingSystem &&
        regeneratingIndex === null;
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
    // One-shot green pulse after a successful system-prompt save. The plugin
    // returns TRUE only when the prompt was persisted for this surface, so a
    // failed/refused save never flashes.
    const [systemSavedFlash, setSystemSavedFlash] = useState(false);
    const systemFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    // `draftCollapsed` is part of the revision because folding removes the strip
    // from the flow: the gate must re-measure when the row unfolds.
    const draftFloating = useStickyStrip(
        draftRef,
        draftControlsRef,
        `${editingSystem}:${systemDraft.length}:${draftCollapsed}`
    );
    const systemEmpty = systemDraft.trim() === '';
    // Folded preview rule (issue 0001 polish): the FIRST line that actually carries
    // text, not blindly line 0. `systemDraft.split('\n')[0]` rendered an empty label
    // button when a prompt opened with a blank line (or only whitespace); scanning
    // for the first non-blank line keeps the folded row readable, and an all-blank
    // draft falls back to the same literal as the empty body.
    const systemPreview = systemDraft.split('\n').find((line) => line.trim() !== '') ?? 'no prompt';
    // Mutation chrome visibility: an explicit prop wins, otherwise the status
    // rule — a history-rewriting save owns the record, provider waiting and
    // streaming deliberately do NOT (the dashboard must not look frozen).
    //
    // A LIVE REGENERATION is the exception: while it streams, its completion will
    // write the transcript snapshot it captured at the start, so any delete/edit/
    // role/add initiated from here would be silently reverted. Treat it exactly
    // like a non-editable record: no chrome, no click-to-edit, no `+`.
    //
    // The regeneration gate is OUTSIDE the explicit-prop override on purpose:
    // ChatStage passes `showControls={status !== 'saving'}`, which is `true` while
    // a regeneration streams (its status is 'sending'), and an explicit prop must
    // not be able to re-enable a rewrite the settle would erase.
    const controlsShown =
        regeneratingIndex === null && (showControls ?? status !== 'saving');

    // The pulse outlives the command's settle by `SYSTEM_SAVE_FLASH_MS`; an
    // unmount clears it so no timer touches a dead component.
    useEffect(
        () => () => {
            if (systemFlashTimer.current !== null) {
                clearTimeout(systemFlashTimer.current);
                systemFlashTimer.current = null;
            }
        },
        []
    );
    const flashSystemSaved = useCallback(() => {
        if (systemFlashTimer.current !== null) clearTimeout(systemFlashTimer.current);
        setSystemSavedFlash(true);
        systemFlashTimer.current = setTimeout(() => {
            systemFlashTimer.current = null;
            setSystemSavedFlash(false);
        }, SYSTEM_SAVE_FLASH_MS);
    }, []);

    const saveSystemDraft = (text: string) => {
        // The committed DOM text is published through the keyed store first (R3):
        // a switch between this blur and the save must not carry the text into the
        // conversation now on screen. A component-only composition falls back to
        // the single cell.
        if (runtime === null) instance.state<string>(CHAT_SYSTEM_DRAFT_STATE).set(text);
        else runtime.setSystemDraft(runtime.activeKey(), text);
        // The command's boolean says the save LANDED. Only that truthful result
        // starts the green pulse — a refused/failed save never flashes.
        void instance.execute<void, Promise<boolean>>(CHAT_SYSTEM_SAVE_COMMAND).then((saved) => {
            if (saved) flashSystemSaved();
        });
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
            data-saved={systemSavedFlash ? 'true' : 'false'}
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
                    // The draft's fold flag lives under the `-1` sentinel; the
                    // attribute lets the `.msg[data-collapsed='true']` skin rules
                    // (compact row, one-line lead) apply exactly as on a persisted row.
                    data-collapsed={draftCollapsed ? 'true' : 'false'}
                    data-testid="system-prompt-turn"
                >
                    {/* First child = the header row the sticky gate measures
                        against (same shape as every persisted turn). The whole
                        header is one fold target (see `toggleDraftFromHeader`). */}
                    <div className="msg__head" onClick={toggleDraftFromHeader}>
                        <div className="msg__lead" data-align="left">
                            {/* The draft DOES fold: `-1` is its identity inside
                                `chat.collapsedTurns` (plugins/system-prompt.ts:14-19,
                                contract.ts:483-492), so the label is the same
                                button-shaped toggle a settled row uses. The old
                                "nothing to fold on a draft row" comment predated
                                that sentinel and contradicted the plugins. */}
                            <button
                                type="button"
                                className="msg__label"
                                aria-expanded={!draftCollapsed}
                                aria-label={
                                    draftCollapsed ? 'Expand system prompt' : 'Collapse system prompt'
                                }
                                title={draftCollapsed ? 'Expand system prompt' : 'Collapse system prompt'}
                                data-testid="collapse-system-prompt-message"
                                onClick={toggleDraft}
                            >
                                <span className="msg__role" data-testid="system-prompt-label">
                                    system
                                </span>
                            </button>
                            {draftCollapsed ? (
                                // Folded: the content's first NON-BLANK line rides the
                                // label line, exactly like a settled folded turn. An
                                // EMPTY draft keeps the 'no prompt' literal so the row
                                // keeps height and a visible (clickable) preview.
                                <button
                                    type="button"
                                    className="msg__preview"
                                    data-align="left"
                                    title="Expand system prompt"
                                    data-testid="system-prompt-preview"
                                    onClick={toggleDraft}
                                >
                                    {systemPreview}
                                </button>
                            ) : null}
                        </div>
                        {/* T3: the preload-source toggle sits on the RIGHT of the
                            header, outside the body/copy gate above. An empty or
                            folded draft still paints it (R1), and the header's
                            `closest('button')` guard keeps its click from folding
                            the row. One shared control with the persisted system
                            row so both shapes read the same `chat.preloads` feed. */}
                        <PreloadControl />
                    </div>

                    {/* Keyed view/edit remount: abandoning the edit reverts the DOM,
                        which React reconciliation cannot do to a mutated
                        contentEditable node. A FOLDED draft paints neither branch:
                        the whole body (and its editor) is unreachable while folded,
                        and unfolding remounts the editor from `chat.systemDraft`
                        when `chat.editingSystem` is still true. */}
                    {draftCollapsed ? null : editingSystem ? (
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
                        disappears rule (oracle 4975-4981). A FOLDED row hides the
                        strip with its body, which is exactly what a settled folded
                        turn does (`controlsVisible = expanded && showControls`,
                        MessageTurn.tsx:272-273). The copy command resolves the
                        draft at `-1` (transcript.ts:218-226), so nothing else
                        changes when it is shown again on unfold. */}
                    {!systemEmpty && !draftCollapsed && controlsShown ? (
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
            {/* A regeneration target is swapped for the live assistant row AT ITS
                OWN INDEX: every later turn keeps its stable key and stays mounted,
                and the persisted target reappears (with the replacement text)
                when `chat.regeneratingIndex` is cleared. */}
            {turns.map((turn) =>
                turn.index === regeneratingIndex ? (
                    <StreamingTurn
                        key={`${turn.role}-${turn.index}`}
                        variant="regenerating"
                        index={turn.index}
                        text={streaming}
                        // The live reply is the SELECTED model's answer; a record
                        // with no selected label falls back to the target's model
                        // and finally to the bare role (never an empty label).
                        modelLabel={labelFor(model || turn.model) || 'assistant'}
                        collapsed={collapsedTurns.includes(turn.index)}
                        onToggle={() =>
                            instance.execute<number>(CHAT_TURN_TOGGLE_COMMAND, turn.index)
                        }
                    />
                ) : (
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
                )
            )}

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
            {/* The TAIL row belongs to a send ON THIS SURFACE only. A regeneration
                paints its live row at the target index above and must NOT also
                append a second tail row. The pending user bubble is the
                surface-local proof a send started here: it is set before the
                stream and cleared on a session switch, while the global `status`
                keeps saying 'sending' until a background generation settles.
                Without the `pending` check a switched-to chat painted a phantom
                three-dot row for a stream it never started. */}
            {inFlight && pending !== null && regeneratingIndex === null ? (
                <StreamingTurn
                    variant="streaming"
                    text={streaming}
                    modelLabel={labelFor(model)}
                    collapsed={streamingCollapsed}
                    onToggle={toggleStreaming}
                />
            ) : null}

            {/* ——— empty state ———————————————————————————————————————————— */}
            {turns.length === 0 && pendingText === '' && streaming === '' && regeneratingIndex === null ? (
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
                conversation is selected. It follows the last turn directly; it is
                not docked to the bottom of a short transcript. */}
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
