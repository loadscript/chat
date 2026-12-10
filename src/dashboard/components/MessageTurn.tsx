// MessageTurn — one rendered turn: header row, bubble, trailing controls.
//
// BEHAVIOR ORACLE (read-only): src/components/ChatAssistantApp.tsx
//   `renderMessages` 2007-2310 is the source of every rule reproduced here:
//   - the attribution label in the row ABOVE the bubble IS the collapse toggle
//     ("no chevron glyph ever renders"), and the rest of that header row is the
//     same target: a click on the blank space between the label and the delete
//     cross folds the turn, while a click on any control keeps its own action;
//     and for an assistant turn its text NAMES THE
//     MODEL that produced the reply — the recorded producing model, falling back to the
//     model the surface is set to when the record carries none — rather than the generic
//     "assistant" the role alone would give. Only a user/system row (or an assistant row
//     with no model at all) shows the literal speaker;
//   - a collapsed turn shows the label plus a one-line FIRST-LINE preview; the
//     oracle stacked it BELOW the label, this surface folds it onto the SAME line
//     (label pair left, preview filling the rest and truncating) — see the
//     `.msg[data-collapsed='true'] .msg__lead` rule in styles/transcript.css;
//     user stacks stay right-aligned;
//   - the delete cross sits on the right of the header row and never renders for
//     a system turn (the system prompt cannot be removed by message delete);
//   - the copy/fork strip under the bubble exists only while the turn is
//     expanded, and greys out + natively disables while an inline edit owns the
//     record — it never disappears during streaming;
//   - `controlsShouldFloat` (2401-2402) gates the bottom-sticky strip so the
//     floating row can never travel above its natural slot and cover the turn's
//     own header (its delete "x").
//
// USER AND SYSTEM TEXT IS PLAIN TEXT; AN ASSISTANT REPLY IS MARKDOWN. A user row and
// the system prompt render as one text node with
// `white-space: pre-wrap; overflow-wrap: anywhere` (transcript.css) — their
// characters are exactly what was sent. An assistant reply is Markdown, so its body
// goes through `markdownHtml` from @loadscript/harness (marked GFM → DOMPurify →
// highlight.js, the client's own hardened renderer) and lands in a `.msg__markdown`
// child of the SAME bubble; the typography and syntax colours live in
// styles/markdown.css. Either way the EDITOR and the controls carry the raw text: the
// contentEditable edit always opens on the source, which is what keeps the round-trip
// lossless when a reply contains markup.
//
// T2 CODE COPY (R2/R3): after `markdownHtml`, `decorateCodeBlocks` wraps each
// sanitized fence in `.msg__code` and appends a trusted copy button (the sanitizer
// still runs first; see components/markdown-code.ts). Clicks and their keyboard
// parity are delegated from `.msg__markdown` and consumed before they can reach
// this bubble's click-to-edit affordance. The message strip and the injected
// buttons share `useCopyFeedback`/`COPY_FEEDBACK_MS`: only a truthful copy result
// paints the check, held for one second.
//
// T2b ACCESSIBILITY: the view bubble is a labelled, focusable `role="group"`, NOT
// `role="button"`. An ARIA button makes all its descendants presentational, which
// hid the injected Copy code buttons — and any Markdown link or GFM task checkbox —
// from assistive technology. The body keeps its click-to-edit and its Enter/Space
// shortcut while `canEdit`; keys pressed on an interactive DESCENDANT are ignored
// here so the link/button keeps its own native activation. Copy buttons carry
// explicit `aria-label`s, and their Enter/Space activation is delegated from the
// Markdown wrapper (markdown-code.ts: `handleCodeCopyKey`).
//
// EDIT STATE IS LIFTED, exactly like the oracle's `MessageListOptions`
// (1806-1856): the parent (TranscriptStream) owns `editingIndex`, because "one
// editor at a time" is a property of the LIST, not of a row. `chat.turns[].editing`
// is the store's half of the same flag — contract.ts publishes no
// `chat.message.edit.begin/cancel` command, so a click opens the editor locally
// and a store-driven edit (from the aside, say) force-opens it through the cell.
// The commit itself is the contract's auto-save-on-blur command, `chat.message.update`.
//
// STICKY GATE: the measurement lives HERE because the strip is this component's
// own DOM. It reads the nearest `[data-testid="transcript"]` scroller (the
// stage's single scroll container) on scroll/resize and flips `floating`. Only a
// class changes — `position: sticky; bottom: 0` in transcript.css IS the pin —
// so the float needs no inline style object.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
// The harness client's own Markdown renderer: marked (GFM) → DOMPurify → highlight.js,
// with link hardening and an inert task-list checkbox. Model output is untrusted, so
// the sanitize step is not optional and re-using the client's boundary keeps exactly
// one of them in the product (styles/markdown.css documents the vocabulary it emits).
import { markdownHtml, plainPreview } from '@loadscript/harness';
import type { ChatMode, ChatRole, ChatTurn } from '../contract';
import {
    CHAT_MESSAGE_COPY_COMMAND,
    CHAT_MESSAGE_DELETE_COMMAND,
    CHAT_MESSAGE_FORK_COMMAND,
    CHAT_MESSAGE_REGENERATE_COMMAND,
    CHAT_MESSAGE_ROLE_COMMAND,
    CHAT_MESSAGE_UPDATE_COMMAND,
    CHAT_MODE_STATE,
    CHAT_MODEL_STATE,
    CHAT_TURN_TOGGLE_COMMAND
} from '../contract';
import { useDashboardValue } from '../state-hooks';
import { useWorkbench } from '../workbench';
import { InlineEdit, caretOffsetFromPoint } from './InlineEdit';
import { ChatAttachmentChips } from './ChatAttachmentChips';
import { PreloadControl } from './PreloadControl';
import { ChevronDownIcon, ChevronUpIcon, CheckIcon, CloseIcon, CopyIcon, ForkIcon, RefreshIcon, SwitchIcon } from '../../icons';
import {
    decorateCodeBlocks,
    clearCodeCopyFeedback,
    handleCodeCopyClick,
    handleCodeCopyKey,
    registerCodeSources,
    releaseCodeSources
} from './markdown-code';
import { useCopyFeedback } from './useCopyFeedback';

/**
 * Half-pixel tolerance for sub-pixel scroll geometry (browser zoom,
 * devicePixelRatio): boundary equality must not flicker the floating mode on and
 * off across a 0.5px line. Oracle 2368-2371.
 */
export const CONTROLS_FLOAT_EPSILON = 0.5;

/**
 * Pure sticky-gate predicate — the anti-"dark line across the x" rule. The strip
 * may FLOAT (pin to the list's visible bottom edge) only while BOTH hold:
 *   1. its turn's END is not in view — the natural strip slot, flush with the
 *      turn's bottom, lies strictly below the pin line; and
 *   2. the PINNED position would not collide with the turn's own header row —
 *      pin top (= pin line - strip height) stays at or below the header's bottom.
 * Without clause 2 raw CSS sticky also engages while the whole turn is BELOW the
 * fold, and the containing-block clamp drags the strip onto the turn's top edge,
 * covering the delete "x" (oracle 2390-2399, geometry measured in real Chrome).
 * Verbatim port of oracle 2401-2402.
 */
export const controlsShouldFloat = (
    turnBottom: number,
    headerBottom: number,
    pinBottom: number,
    stripHeight: number
): boolean =>
    turnBottom - pinBottom > CONTROLS_FLOAT_EPSILON &&
    pinBottom - stripHeight >= headerBottom - CONTROLS_FLOAT_EPSILON;

/** The only roles the switch affordance flips between (system is immutable). */
export const nextRole = (role: ChatRole): ChatRole => (role === 'user' ? 'assistant' : 'user');

/**
 * The measured bottom-sticky gate for ONE trailing-controls strip.
 *
 * Shared by `MessageTurn` and the system-prompt draft row in TranscriptStream
 * (the oracle treats that row as turn index -1 for exactly this purpose, see
 * ChatAssistantApp.tsx:2991 and 4982-5020). Returns the live `floating` verdict
 * and keeps it fresh across scroll, resize and any geometry-shifting commit.
 *
 * The verdict never reads the STRIP's own live position — only its height —
 * because while floating, the strip's rect IS the pinned rect and would
 * oscillate the gate. Sticky positioning preserves the strip's flow space, so
 * flipping the mode changes none of the inputs: no feedback loop (oracle
 * 2960-2978). Environments with no measurable geometry (jsdom: every rect is 0)
 * land on "anchored" deterministically.
 */
export function useStickyStrip(
    turnRef: { current: HTMLElement | null },
    stripRef: { current: HTMLElement | null },
    revision: unknown = null
): boolean {
    const [floating, setFloating] = useState(false);

    const sync = useCallback(() => {
        const turnNode = turnRef.current;
        const stripNode = stripRef.current;
        // The stage owns the one scroll container; measure against whatever
        // scrollable ancestor that turned out to be (null in isolation).
        const list = turnNode?.closest<HTMLElement>('[data-testid="transcript"]') ?? null;
        if (turnNode === null || stripNode === null || list === null) return;
        // The header row (attribution label + delete "x") is always the turn's
        // FIRST rendered child, so it needs no testid of its own (oracle 2993).
        const header = turnNode.firstElementChild;
        if (header === null) return;
        const listRect = list.getBoundingClientRect();
        // Sticky offsets resolve against the scrollport's PADDING box, so the pin
        // line is the list's bottom PADDING edge (oracle 2966-2989).
        const pinBottom = listRect.bottom - (Number.parseFloat(window.getComputedStyle(list).paddingBottom) || 0);
        const floats = controlsShouldFloat(
            turnNode.getBoundingClientRect().bottom,
            header.getBoundingClientRect().bottom,
            pinBottom,
            stripNode.getBoundingClientRect().height
        );
        // Guarded write: this runs from a scroll listener, and an unguarded
        // setState would re-render the row on every scroll event.
        setFloating((previous) => (previous === floats ? previous : floats));
        // `revision` re-measures after commits that move geometry without a
        // scroll event (collapse, a record swap, a streamed token).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [revision]);

    // Scroll + resize drive the gate; the effect re-attaches whenever the strip
    // mounts/unmounts, and measures once per commit.
    useEffect(() => {
        const list = turnRef.current?.closest<HTMLElement>('[data-testid="transcript"]') ?? null;
        list?.addEventListener('scroll', sync, { passive: true });
        window.addEventListener('resize', sync);
        sync();
        return () => {
            list?.removeEventListener('scroll', sync);
            window.removeEventListener('resize', sync);
        };
    }, [sync]);

    return floating;
}

export type MessageTurnProps = {
    turn: ChatTurn;
    /** "base (provider)" label for a producing model id; '' resolves to ''. */
    labelFor: (modelId: string) => string;
    /**
     * This row is the open editor. `TranscriptStream` resolves it as
     * `turn.editing || editingIndex === turn.index`, i.e. the store's half
     * (`chat.editingIndex` feeds `ChatTurn.editing`, contract.ts:312-320) OR the
     * cell write this surface just made, which is the same truth read back after
     * the store has derived its view model. A row never owns the one-editor rule
     * by itself, so the flag arrives here rather than living in local state.
     */
    editing?: boolean;
    /** Character offset captured from the opening click; null = caret at end. */
    caretOffset?: number | null;
    /**
     * True while ANY inline edit owns the record: every turn's mutation controls
     * stay rendered but greyed + natively disabled (one edit at a time).
     */
    anyEditing?: boolean;
    /**
     * False while a history-rewriting flow owns the record (`chat.status ===
     * 'saving'`): the copy/fork strip and the delete cross disappear, exactly
     * like the oracle's `showControls === false` during deletion/persistence.
     * Waiting/streaming never clears this — generation must not make the UI look
     * frozen (oracle 2013-2019, 4397-4405).
     */
    showControls?: boolean;
    /**
     * Section-local scroll: true docks this turn's TOP edge on the list's top
     * padding line, false lands its BOTTOM edge on the bottom padding line.
     * Owned by ChatStage (it owns the scroll container); omit = no chevrons.
     */
    onJump?: (testId: string, toTop: boolean) => void;
    /** Click on an expanded bubble's words: the parent opens this row's editor. */
    onEditStart?: (index: number, caretOffset: number | null) => void;
    /** Escape (or a completed commit): the parent drops its editing index. */
    onEditEnd?: () => void;
};

export function MessageTurn({
    turn,
    labelFor,
    editing: edited = false,
    caretOffset = null,
    anyEditing = false,
    showControls = true,
    onJump,
    onEditStart,
    onEditEnd
}: MessageTurnProps) {
    const instance = useWorkbench();
    // The mode decides whether fork EXISTS rather than whether it is enabled:
    // online the harness cannot seed a new conversation from an existing history,
    // so the control is not rendered at all (see the fork button below).
    const mode = useDashboardValue<ChatMode>(CHAT_MODE_STATE);
    // The model the surface is set to. It is the attribution FALLBACK for an assistant
    // turn whose record carries no producing model — see `attributionId` below.
    const selectedModel = useDashboardValue<string>(CHAT_MODEL_STATE);
    const { index, message, role, collapsed, model } = turn;
    // The host's flag OR the store's flag: either half opens the editor, so a
    // store-driven edit (from the aside) and a click in this list behave alike.
    const editing = edited || turn.editing;

    // "Controls grey while an edit runs" — the edited row plus every other row.
    const locked = anyEditing;
    // While THIS row is the editor its collapse toggle is inert (folding would
    // unmount the live editor) — oracle 2138-2141.
    const toggleDisabled = editing;
    const greyed = locked || !showControls;

    const expanded = !collapsed;
    const controlsVisible = expanded && showControls;

    // ——— rendered body ————————————————————————————————————————————————————
    // Only the assistant's reply is Markdown: a user message and the system prompt are
    // verbatim records of what was sent, and re-formatting them would misstate them.
    // The parse is memoised because the sticky gate re-renders this row on a scroll
    // tick and a streamed reply re-renders it per token — `markdownHtml`
    // (marked → DOMPurify → highlight.js) should run when the TEXT changed, not when
    // the controls strip floated.
    const formatted = role === 'assistant';
    // R3: the message strip and the injected fenced-block buttons share this hook's
    // truthfulness rules (tick only on a `true` copy result, hold 1000 ms, cancel on
    // repeat/unmount). The hook is called for every turn, but a user/system row never
    // mounts code controls, so its timer is paid only when its copy button is used.
    const messageCopy = useCopyFeedback();
    const body = useMemo(
        // marked ends every block it emits with a newline, so the sanitized string
        // carries a trailing whitespace text node. Trimming is the only edit made to
        // the HTML: it lands OUTSIDE every tag (blocks, never inline runs), and it
        // keeps the bubble's text exactly the reply's text — no phantom line for a
        // selection, a screen reader or a text assertion to trip over.
        //
        // T2 adds a SECOND, POST-SANITIZE step: `decorateCodeBlocks` wraps every
        // sanitized <pre class="code-block"> in `.msg__code` and appends the trusted
        // copy button. The sanitizer is not bypassed or weakened — it still runs on
        // the model text first, and the decorator only inserts markup this package
        // owns (see components/markdown-code.ts).
        //
        // T2b passes the RAW Markdown alongside the sanitized HTML: the rendered
        // <code> is capped at 40k highlighted chars, so the decorator re-tokenizes
        // the source to recover each fence's full payload for the copy button. The
        // result is `{ html, sources }`; the sources are registered against the live
        // Markdown node in the effect below (no module state is written in render).
        () =>
            formatted && expanded && !editing
                ? decorateCodeBlocks({
                      html: markdownHtml(message.content).trim(),
                      markdown: message.content,
                      turnIndex: index
                  })
                : null,
        [formatted, expanded, editing, message.content, index]
    );

    // The injected code-copy buttons are not React children. This effect binds the
    // CURRENT body's full-source table to the live Markdown node (T2b) and clears
    // the 1000 ms holds when that body is replaced or the turn unmounts (R3: no
    // timer touches a dead row). Registration happens post-commit, so a discarded
    // concurrent render can never swap the payload under the committed DOM.
    const markdownRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        const node = markdownRef.current;
        if (node === null || body === null) return;
        registerCodeSources(node, body.sources);
        return () => {
            clearCodeCopyFeedback(node);
            releaseCodeSources(node);
        };
    }, [body]);
    // A collapsed row previews the content's first line. In a Markdown reply the
    // markers of that line (`**`, backticks, table pipes) are noise in a one-line
    // label, so they come off; the raw text is what the editor and the copy control
    // still carry.
    const previewText = formatted
        ? plainPreview(message.content.split('\n')[0])
        : message.content.split('\n')[0];

    // ——— measured sticky gate —————————————————————————————————————————————
    const turnRef = useRef<HTMLLIElement | null>(null);
    const stripRef = useRef<HTMLDivElement | null>(null);
    // Re-measure whenever geometry could have moved without a scroll event.
    const floating = useStickyStrip(turnRef, stripRef, `${collapsed}:${message.content.length}:${editing}`);

    // ——— actions ——————————————————————————————————————————————————————————
    const toggle = () => instance.execute<number>(CHAT_TURN_TOGGLE_COMMAND, index);

    // The header row is one click target, not just the label: the blank space
    // between the attribution and the delete cross folds/unfolds the turn. A
    // click that lands on a control is that control's (the label and preview
    // toggle themselves, the switch swaps the role, the cross deletes), so it is
    // ignored here and can never fire twice through bubbling.
    const toggleFromHeader = (event: MouseEvent<HTMLDivElement>) => {
        if (toggleDisabled) return;
        const target = event.target;
        if (target instanceof Element && target.closest('button') !== null) return;
        toggle();
    };

    const openEditor = (event: MouseEvent<HTMLElement>) => {
        if (!canEdit) return;
        // Clicks on interactive Markdown content belong to that control: a link
        // (mouse click or the click a browser synthesizes from Enter) must open its
        // target, not remount the bubble into an editor; the injected Copy code
        // button and any GFM task checkbox have their own activation as well. The
        // copy click handler stops propagation first, but this guard also covers
        // the link/checkbox cases it never sees.
        const target = event.target;
        if (
            target instanceof Element &&
            target.closest('a[href], button, input, select, textarea, summary') !== null
        ) {
            return;
        }
        // The click POINT becomes a character offset BEFORE the remount: the
        // bubble only turns contentEditable after the click, so the browser never
        // places the caret natively (oracle 2087-2098).
        const offset = caretOffsetFromPoint(event.clientX, event.clientY, event.currentTarget);
        onEditStart?.(index, offset);
    };

    // R2: fenced-code copy controls are INJECTED DOM inside this bubble, so they are
    // handled by delegation on the Markdown wrapper. The helper consumes its own
    // click (preventDefault + stopPropagation) before any clipboard work, which is
    // what keeps `openEditor` above from ever receiving it.
    const clickMarkdown = (event: MouseEvent<HTMLDivElement>) => {
        handleCodeCopyClick(event);
    };

    // Keyboard activation is delegated for the same reason clicks are: the injected
    // button is serialized into `dangerouslySetInnerHTML`, so node-level listeners do
    // not survive. Enter/Space are consumed here (preventDefault suppresses the
    // browser's synthetic click; stopPropagation keeps them away from the editor).
    const keyMarkdown = (event: KeyboardEvent<HTMLDivElement>) => {
        handleCodeCopyKey(event);
    };

    const commit = (text: string) => {
        // Blank/unchanged commits write nothing: the oracle's `commitEdit`
        // restores the original instead of issuing a history rewrite.
        if (text !== message.content) {
            instance.execute(CHAT_MESSAGE_UPDATE_COMMAND, { index, content: text });
        }
        onEditEnd?.();
    };

    // Attribution: the producing model's display label for an assistant turn (oracle
    // 2109-2118), so the row answers "which model said this" instead of restating the
    // role. A record that carries no producing model — a local/offline reply, or an older
    // row whose wire message has no `model` field — is still a MODEL's answer, so it takes
    // the model the surface is set to, `chat.model`: the same value the in-flight row
    // already prints for the reply it is streaming (./TranscriptStream.tsx's
    // `streaming-message-model`), for the same reason — the send owns that cell for the
    // turn it produced. Only a row with NEITHER (a user/system turn, or an assistant turn
    // while no model is selected) falls back to the literal role, and no row ever renders
    // '' as a label.
    const attributionId = role === 'assistant' ? (model !== '' ? model : selectedModel) : '';
    const attributed = attributionId !== '';
    const speakerLabel = attributed ? labelFor(attributionId) : role;
    const alignRight = role === 'user';
    // The bubble is only a click target while an edit could start (the affordance
    // and the cursor hint must agree — oracle 2090-2102).
    const canEdit = expanded && showControls && !locked && onEditStart !== undefined;
    // Issue 0002: an EMPTY, editable body used to be a zero-height, invisible box
    // (its only child is the '' text node or an empty `.msg__markdown`), so the
    // `+`-added row could not be reopened with the pointer after its auto-opened
    // editor closed. The marker drives the `min-height`/rail CSS, and the
    // placeholder gives the row visible words. ONLY the editable case gets the
    // placeholder: an empty read-only row (saving, a locked edit elsewhere, no
    // edit seam) must render exactly as before.
    const emptyBody = message.content === '';
    const emptyEditable = emptyBody && canEdit;

    return (
        <li
            ref={turnRef}
            className={`msg msg--${role}`}
            data-collapsed={collapsed ? 'true' : 'false'}
            data-editing={editing ? 'true' : 'false'}
            data-testid={`message-turn-${index}`}
        >
            {/* Header row: ALWAYS rendered (even while edited), and always the
                turn's FIRST child — the sticky gate measures its bottom edge.
                Clicking its empty space is the collapse toggle (see
                `toggleFromHeader`). */}
            <div className="msg__head" onClick={toggleFromHeader}>
                <div className="msg__lead" data-align={alignRight ? 'right' : 'left'}>
                    <button
                        type="button"
                        className="msg__label"
                        disabled={toggleDisabled}
                        aria-expanded={expanded}
                        aria-label={collapsed ? 'Expand message' : 'Collapse message'}
                        title={collapsed ? 'Expand message' : 'Collapse message'}
                        data-testid={`collapse-message-${index}`}
                        onClick={toggle}
                    >
                        {/* `message-model-N` marks the producing-model attribution;
                            every other row is `message-label-N` (oracle 2148-2157). */}
                        <span
                            className="msg__role"
                            data-testid={attributed ? `message-model-${index}` : `message-label-${index}`}
                        >
                            {speakerLabel}
                        </span>
                    </button>
                    {/* The role switch survives collapsing: the label is the
                        visible handle in that state (oracle 2070-2086). System
                        prompts are intentionally immutable through it, and a
                        history-rewriting save withdraws it with the rest of the
                        chrome (`showControls === false`). */}
                    {role !== 'system' && showControls ? (
                        <button
                            type="button"
                            className="msg__ghost"
                            disabled={greyed}
                            aria-label={`Switch ${role} message to ${nextRole(role)}`}
                            title={`Switch ${role} message to ${nextRole(role)}`}
                            data-testid={`switch-message-${index}`}
                            onClick={() => instance.execute(CHAT_MESSAGE_ROLE_COMMAND, { index, role: nextRole(role) })}
                        >
                            <SwitchIcon size={14} />
                        </button>
                    ) : null}
                    {collapsed ? (
                        // The collapsed "message": the content's first line, on the
                        // label's OWN line — it fills the rest of the header row and
                        // ellipsizes (rules: `.msg[data-collapsed='true'] .msg__lead`
                        // and `.msg__preview` in styles/transcript.css). Clicking it
                        // expands the turn (there is no chevron to click).
                        <button
                            type="button"
                            className="msg__preview"
                            data-align={alignRight ? 'right' : 'left'}
                            title="Expand message"
                            data-testid={`message-preview-${index}`}
                            onClick={toggle}
                        >
                            {previewText}
                        </button>
                    ) : null}
                </div>
                {/* T3: the persisted System block gets the SAME preload toggle on
                    the right of its header. Only the LEADING system turn is the
                    conversation's System block (the draft row above is its other
                    shape); later system rows are ordinary history and do not own
                    this action. The header is always rendered, so an empty folded
                    row keeps the control, and `toggleFromHeader` ignores button
                    clicks so it can never fold as a side effect. */}
                {role === 'system' && index === 0 ? <PreloadControl /> : null}
                {/* Delete cross: hidden while the turn is COLLAPSED, exactly like the
                    copy/fork strip — "collapsed turns hide the bubble AND its
                    copy/delete controls" (oracle 1997-1999, 2020-2023) — and it never
                    renders for a system turn: the chat's prompt cannot be deleted. */}
                {controlsVisible && role !== 'system' ? (
                    <button
                        type="button"
                        className="msg__ghost msg__ghost--danger"
                        disabled={greyed}
                        aria-label="Delete message"
                        title="Delete message"
                        data-testid={`delete-message-${index}`}
                        onClick={() => instance.execute<number>(CHAT_MESSAGE_DELETE_COMMAND, index)}
                    >
                        <CloseIcon size={14} />
                    </button>
                ) : null}
            </div>

            {/* Body: one text node, plain text. The key flips between 'view' and
                'edit' so abandoning an edit REMOUNTS the bubble — React never
                rewrites untouched contentEditable DOM, and only a remount
                reliably restores the original text (oracle 2178-2185). */}
            {expanded ? (
                editing ? (
                    <InlineEdit
                        key="edit"
                        element="div"
                        className="msg__text msg__text--edit"
                        value={message.content}
                        caretOffset={caretOffset}
                        testId={`message-content-${index}`}
                        ariaLabel="Edit message"
                        onCommit={commit}
                        onCancel={onEditEnd ?? (() => {})}
                    />
                ) : (
                    // GROUP, not BUTTON: a button role would flatten every
                    // descendant to presentational in the accessibility tree,
                    // hiding the injected code-copy controls and Markdown links
                    // (and task checkboxes). The group is named, and while it
                    // can edit it is focusable and advertises its keys.
                    <div
                        key="view"
                        className="msg__text"
                        role="group"
                        aria-label="Message body"
                        aria-keyshortcuts={canEdit ? 'Enter Space' : undefined}
                        tabIndex={canEdit ? 0 : undefined}
                        title={canEdit ? 'Click to edit' : undefined}
                        data-editable={canEdit ? 'true' : 'false'}
                        // Issue 0002: the CSS keys the empty-row hit area on this
                        // marker; it is set for EVERY empty body (the rule itself is
                        // scoped to `[data-editable='true']`).
                        data-empty={emptyBody ? 'true' : 'false'}
                        data-testid={`message-content-${index}`}
                        onClick={openEditor}
                        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                            // Keyboard parity for the click-to-edit affordance.
                            // ONLY the body itself is the edit target: Enter on a
                            // focused link, Copy code button or any other interactive
                            // descendant must keep its native meaning (and must not be
                            // preventDefault-ed into the editor).
                            if (event.target !== event.currentTarget || !canEdit) return;
                            if (event.key !== 'Enter' && event.key !== ' ') return;
                            event.preventDefault();
                            onEditStart?.(index, null);
                        }}
                    >
                        {/* The sanitized HTML goes in a child of the SAME bubble, so the
                            click-to-edit affordance, the testid and the role rail all stay
                            exactly where the suite and the skin expect them. The wrapper is
                            the hook styles/markdown.css hangs every typographic rule on,
                            and it is also what turns the bubble's `pre-wrap` back off —
                            markup between tags must not paint as blank lines. */}
                        {formatted ? (
                            <div
                                ref={markdownRef}
                                className="msg__markdown"
                                onClick={clickMarkdown}
                                onKeyDown={keyMarkdown}
                                dangerouslySetInnerHTML={{ __html: body?.html ?? '' }}
                            />
                        ) : (
                            message.content
                        )}
                        {/* Issue 0002: the VIEW-ONLY placeholder for an empty editable
                            body. It is a child of this bubble only — never of
                            `InlineEdit` — so the editor still seeds from
                            `message.content` ('' here) and a blur/Escape commit
                            writes nothing (`commit` compares against the same '').
                            The same node serves both branches: an assistant row
                            keeps its empty `.msg__markdown` wrapper above it. */}
                        {emptyEditable ? (
                            <span className="msg__placeholder">Empty message — click to edit</span>
                        ) : null}
                    </div>
                )
            ) : null}

            {/* R4: recorded USER attachments render as read-only chips under the
                bubble. The marker text stays in place (it is the model-facing
                prompt and what the copy control carries); the chips add the
                filename/thumbnail the marker alone cannot show. They contain no
                button, and the strip stops its own clicks, so a chip can never
                start this row's click-to-edit. */}
            {expanded && role === 'user' ? (
                <ChatAttachmentChips
                    attachments={message.attachments ?? []}
                    testId={`message-attachments-${index}`}
                    label="Message attachments"
                    variant="message"
                />
            ) : null}

            {/* Trailing controls: the section chevrons (left edge), regenerate
                (centered), and copy/fork (glued right). The strip is the turn's
                LAST child, so its natural slot is flush with the turn's bottom
                edge — the invariant `controlsShouldFloat` measures against. */}
            {controlsVisible ? (
                <div
                    ref={stripRef}
                    className={floating ? 'msg__controls is-floating' : 'msg__controls'}
                    data-floating={floating ? 'true' : 'false'}
                    data-testid={`turn-controls-${index}`}
                >
                    <span className="msg__jump" role="group" aria-label="Scroll this section">
                        {onJump ? (
                            <>
                                <button
                                    type="button"
                                    className="msg__ghost"
                                    disabled={greyed}
                                    aria-label="Scroll to section top"
                                    title="Scroll to section top"
                                    data-testid={`turn-jump-top-${index}`}
                                    onClick={() => onJump(`message-turn-${index}`, true)}
                                >
                                    <ChevronUpIcon size={14} />
                                </button>
                                <button
                                    type="button"
                                    className="msg__ghost"
                                    disabled={greyed}
                                    aria-label="Scroll to section bottom"
                                    title="Scroll to section bottom"
                                    data-testid={`turn-jump-bottom-${index}`}
                                    onClick={() => onJump(`message-turn-${index}`, false)}
                                >
                                    <ChevronDownIcon size={14} />
                                </button>
                            </>
                        ) : null}
                    </span>
                    {/* W3: replace-only regeneration — assistant replies only.
                        The target must exist and be an assistant row, so the
                        control simply is not rendered for user/system turns;
                        `chat.message.regenerate` re-checks programmatically. It
                        sits in the strip's own middle slot (centered between the
                        section chevrons and copy/fork), greys out under the same
                        one-edit/save rules, and its command is refused while any
                        generation is in flight. */}
                    {role === 'assistant' ? (
                        <span className="msg__mid">
                            <button
                                type="button"
                                className="msg__ghost"
                                disabled={greyed}
                                aria-label="Regenerate message"
                                title="Regenerate message"
                                data-testid={`regenerate-message-${index}`}
                                onClick={() =>
                                    instance.execute<number, Promise<void>>(
                                        CHAT_MESSAGE_REGENERATE_COMMAND,
                                        index
                                    )
                                }
                            >
                                <RefreshIcon size={14} />
                            </button>
                        </span>
                    ) : null}
                    <span className="msg__actions" role="group" aria-label="Message actions">
                        <button
                            type="button"
                            className="msg__ghost"
                            disabled={greyed}
                            aria-label={messageCopy.copied ? 'Copied' : 'Copy message'}
                            title={messageCopy.copied ? 'Copied' : 'Copy message'}
                            data-copied={messageCopy.copied ? 'true' : 'false'}
                            data-testid={`copy-message-${index}`}
                            onClick={() =>
                                messageCopy.run(() =>
                                    instance.execute<number, Promise<boolean>>(CHAT_MESSAGE_COPY_COMMAND, index)
                                )
                            }
                        >
                            {messageCopy.copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                        </button>
                        {/* Forking spans the persisted interval from this message;
                            a system prompt has no interval to fork.
                            ONLINE hides it too: the harness server cannot seed a new
                            conversation from an existing history (no fork, no
                            transcript seeding — parity issue 0005), so the control
                            would only open an empty chat. `chat.message.fork` refuses
                            the call for any other caller as well. */}
                        {role !== 'system' && mode !== 'online' ? (
                            <button
                                type="button"
                                className="msg__ghost"
                                disabled={greyed}
                                aria-label="Fork conversation from this message"
                                title="Fork conversation from this message"
                                data-testid={`fork-message-${index}`}
                                onClick={() => instance.execute<number, Promise<string>>(CHAT_MESSAGE_FORK_COMMAND, index)}
                            >
                                <ForkIcon size={14} />
                            </button>
                        ) : null}
                    </span>
                </div>
            ) : null}
        </li>
    );
}
