// ComposerDeck — the composer column: ONE metadata line ([Agents][Model] pickers
// on the left, the `<count> Tokens` counter flush right), the auto-growing textarea
// with the docked voice mic and focus-gated send arrow, and nothing else.
//
// THE METADATA LINE: the token counter used to be its own row under the pickers,
// labelled `Total tokens: N`. It is now the tail of the picker line — the label was
// redundant (the word "Tokens" travels with the number) and the second row cost the
// composer height it does not have on a phone. `.composer__meta` is the flex track
// that puts it there (styles/composer.css).
//
// THE COUNTER DOUBLES AS THE INSPECTOR'S PHONE TOGGLE. Below the 900px seam the aside
// column is an off-canvas drawer (./ChatInspector.tsx), and the corner chevron that
// gated it is gone by request — so the count is the element that opens it, which costs
// the phone no chrome at all. It is a real <button> at every width for that reason, and
// above the seam it is `disabled` with its disclosure attributes off, i.e. a readout.
// The scrim the aside renders is the dismiss target.
//
// NO HELP LINE: the `Enter sends, Shift+Enter adds a newline` hint is gone by
// request, and with it the "Generating —" copy that shared the element; the stop
// control already says what it does through its own `aria-label`/`title`.
//
// BEHAVIOR ORACLE (read-only): src/components/ChatAssistantApp.tsx
//   - `resizeMessageInput` border-box height math   2421-2439
//   - Enter-to-send / Shift+Enter-newline / IME gate  5179-5192
//   - focus-gated send arrow + focus-within rules    5081-5090, 5222-5241
//   - voice mic docked left, always visible          5205-5221
//   - the token counter (was its own `Total tokens: N` row) 5169-5171
//   - the picker row above the input                 5093-5168
//
// THE HEIGHT MATH (the part that is easy to get wrong): the field is
// `box-sizing: border-box` but `scrollHeight` EXCLUDES borders, so every
// measurement adds the 1px top + 1px bottom frame back. Without it a one-row box
// comes out 2px short, the line overflows the content area, and `overflowY: auto`
// delivers a jittery 2px scrollbar. `rows={1}` is what makes the transient
// `height: 'auto'` measurement a genuine ONE-row box instead of the browser's
// two-row textarea default — the pre-fix empty composer locked at two rows.
//
// KEYBOARD RULE (oracle 123-126, 5179-5192): DESKTOP (md+) Enter submits and the
// newline is suppressed; Shift+Enter keeps the newline; MOBILE (<md) Enter ALWAYS
// inserts a newline so the on-screen keyboard's return key only grows the draft —
// submission stays on the send button. `isComposing` is checked FIRST because
// confirming an IME candidate (e.g. Japanese input) also fires Enter.
//
// THE ONE INLINE STYLE: the textarea's pixel height is dynamic geometry the
// oracle genuinely measures per keystroke, which is exactly the case the skin
// allows inline styles for. Everything else is a class from composer.css.
//
// THE FOCUS COMMAND: `chat.composer.focus` is implemented by the chat core plugin
// as a direct focus of `[data-testid="composer-input"]` (see
// src/dashboard/plugins/transcript.ts), so this component's job is to put THAT id
// on the field — which it does — and to let the resulting focus event arm the
// send arrow through the form's onFocus below.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FocusEvent, FormEvent, KeyboardEvent } from 'react';
import {
    CHAT_ASIDE_OPEN_STATE,
    CHAT_DRAFT_SET_COMMAND,
    CHAT_DRAFT_STATE,
    CHAT_MESSAGE_CANCEL_COMMAND,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_STATUS_STATE,
    CHAT_USAGE_STATE,
    type ChatStatus,
    type ChatUsage
} from '../contract';
import { useDashboardValue } from '../state-hooks';
import { useWorkbench } from '../workbench';
import { ModelPicker } from './ModelPicker';
import { VoiceButton } from './VoiceButton';
// The md gate (900px) is owned by the chat core's viewport seam, so the composer's
// Enter-to-send rule, the rail's drawer and the inspector drawer below it cannot drift
// to different numbers. `useViewport` is the same seam the two drawers read.
import { isDesktopViewport, useViewport } from '../viewport';
import { ChevronRightIcon, CloseIcon } from '../../icons';

// Vertical border thickness of the field (1px top + 1px bottom, matching the
// authored `border: 1px solid` in composer.css). A CONSTANT, not a computed read:
// jsdom does not expand the `border` shorthand, so a computed read would give the
// tests different math than the browser.
const FIELD_VERTICAL_BORDER = 2;

// Growth cap in rows: eight rows of text, then the field scrolls internally.
const MAX_ROWS = 8;

// Fallback line box (px) when the environment reports no usable line-height
// (jsdom's empty computed style). 14px text at the skin's 1.5 line-height.
const FALLBACK_LINE_HEIGHT = 22.4;

/**
 * The field's inner scroll position, captured BEFORE the transient `height: 'auto'`
 * measurement. `resizeComposerField` clears the inline height to measure the content
 * honestly, but that removes the inner overflow for one style pass, so the browser
 * clamps `scrollTop` to 0; the final height write then leaves it there. Without this
 * capture every keystroke in the mobile-mode field (the 8-row cap is where it
 * scrolls) snapped a scrolled-up draft back to its first line.
 */
export type ComposerFieldScrollSnapshot = {
    /** Offset to restore, normalized to a non-negative number. */
    scrollTop: number;
    /**
     * True when the field was showing its bottom edge, matching the transcript's
     * 1px edge tolerance (ChatStage's LIST_EDGE_EPSILON): fractional geometry must
     * not make a pinned field look scrolled up. A pinned field follows the NEW
     * bottom; every other field keeps its exact prior offset.
     */
    atBottom: boolean;
};

/** Inner travel range, normalized for hosts that report no layout (jsdom). */
const composerFieldOverflow = (scrollHeight: number, clientHeight: number): number => {
    const overflow = scrollHeight - clientHeight;

    return Number.isFinite(overflow) && overflow > 0 ? overflow : 0;
};

/** Capture half of the scroll-preservation contract. Call BEFORE mutating height. */
export const composerFieldScrollCapture = (metrics: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
}): ComposerFieldScrollSnapshot => {
    const top = Number.isFinite(metrics.scrollTop) && metrics.scrollTop > 0 ? metrics.scrollTop : 0;
    const overflow = composerFieldOverflow(metrics.scrollHeight, metrics.clientHeight);

    return { scrollTop: top, atBottom: overflow - top <= 1 };
};

/**
 * Restore half: where `scrollTop` must land AFTER the final capped height is
 * written. A pinned field follows the new bottom; otherwise the prior offset is
 * restored exactly, clamped to the new travel range (a shrink may remove rows below
 * the reader). No overflow means 0 — there is no inner scrollbar to place.
 * Metrics are read from the FINAL box, not from the transient `auto` box.
 */
export const composerFieldScrollRestore = (
    snapshot: ComposerFieldScrollSnapshot,
    metrics: { scrollHeight: number; clientHeight: number }
): number => {
    const maxScroll = composerFieldOverflow(metrics.scrollHeight, metrics.clientHeight);

    if (maxScroll === 0) return 0;

    return snapshot.atBottom ? maxScroll : Math.min(snapshot.scrollTop, maxScroll);
};

/**
 * Resize the textarea from its content height, floor at one row, cap at eight.
 * Heights are OUTER (border-box): `scrollHeight + borders`, floored at the
 * one-row outer height. Port of the oracle's `resizeMessageInput`.
 *
 * The `auto` measurement is wrapped in the capture/restore pair above so the
 * reader's inner scroll position survives every call. It is called from BOTH the
 * change handler and the `[draft]` effect, so the restore is deliberately
 * idempotent: capturing the already-restored offset and writing the same value
 * back is a no-op in the browser.
 */
export const resizeComposerField = (element: HTMLTextAreaElement): void => {
    const scroll = composerFieldScrollCapture(element);

    element.style.height = 'auto';
    const computed = window.getComputedStyle(element);
    const lineHeight = Number.parseFloat(computed.lineHeight) || FALLBACK_LINE_HEIGHT;
    const verticalPadding =
        (Number.parseFloat(computed.paddingTop) || 0) + (Number.parseFloat(computed.paddingBottom) || 0);
    const oneRowHeight = lineHeight + verticalPadding + FIELD_VERTICAL_BORDER;
    const maxHeight = lineHeight * MAX_ROWS + verticalPadding + FIELD_VERTICAL_BORDER;
    const contentHeight = Math.max(element.scrollHeight + FIELD_VERTICAL_BORDER, oneRowHeight);
    element.style.height = `${Math.min(contentHeight, maxHeight)}px`;
    element.scrollTop = composerFieldScrollRestore(scroll, element);
};

export function ComposerDeck() {
    const instance = useWorkbench();
    const draft = useDashboardValue<string>(CHAT_DRAFT_STATE);
    const status = useDashboardValue<ChatStatus>(CHAT_STATUS_STATE);
    const usage = useDashboardValue<ChatUsage | null>(CHAT_USAGE_STATE);
    // The counter's second job (see the header note): the flag the inspector column
    // slides in and out on, read from the same cell that column's auto-close effect
    // clears above the seam (./ChatInspector.tsx).
    const asideOpen = useDashboardValue<boolean>(CHAT_ASIDE_OPEN_STATE);
    const viewport = useViewport();
    const mobile = viewport === 'mobile';

    const fieldRef = useRef<HTMLTextAreaElement | null>(null);
    // Focus-within emulation: the send arrow exists only while focus is inside
    // the composer (oracle 5081-5090). React has no :focus-within, so the form's
    // onFocus/onBlur pair owns it — blur only counts when focus LEAVES the form
    // entirely, because clicking the arrow blurs the input first and would
    // otherwise unmount the button before its click lands.
    const [focused, setFocused] = useState(false);

    const sending = status === 'sending';
    const canSend = draft.trim().length > 0;

    // ——— effects ——————————————————————————————————————————————————————————
    // Keep the editor in sync with programmatic writes (a send clears the draft,
    // a voice session fills it, chat switching restores it) — the change handler
    // already did the same math for typed text. Port of oracle 2905-2910.
    useEffect(() => {
        const field = fieldRef.current;
        if (field !== null) resizeComposerField(field);
    }, [draft]);

    // ——— mutations ——————————————————————————————————————————————————————————
    const send = useCallback(() => {
        instance.execute<void>(CHAT_MESSAGE_SEND_COMMAND);
    }, [instance]);

    /**
     * Opens or shuts the inspector drawer — the counter's second job below the 900px
     * seam. The cell is written DIRECTLY, exactly as the two drawer owners write their
     * flags: contract.ts registers `chat.asideOpen` as state but publishes no
     * `chat.aside.set` command id, and the core throws `unknown-command` for an
     * unregistered one (see ./ChatSidebar.tsx's `writeCell` for the same rule).
     */
    const toggleAside = () => {
        // The DOM `disabled` above the seam is what keeps the element out of the tab
        // order and its click out of the browser; this guard is the same rule stated in
        // JS, so a synthetic click (a test, an injected event) cannot open a drawer the
        // desktop layout does not have.
        if (!mobile) return;
        instance.state<boolean>(CHAT_ASIDE_OPEN_STATE).set(!asideOpen);
    };

    const submit = (event?: FormEvent<HTMLFormElement>) => {
        // The form is only a keyboard affordance: the page never navigates.
        event?.preventDefault();
        if (!canSend || sending) return;
        send();
    };

    const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
        const next = event.target.value;
        instance.execute<string>(CHAT_DRAFT_SET_COMMAND, next);
        // Grow immediately on the same keystroke, without waiting for the state
        // round-trip (oracle 5175-5178 does the same two things per change).
        resizeComposerField(event.currentTarget);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        // IME confirmation fires Enter too — never submit half-composed text.
        if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.shiftKey) return;
        // Below md the return key only grows the draft; the send button submits.
        if (!isDesktopViewport()) return;
        event.preventDefault();
        submit();
    };

    const handleBlur = (event: FocusEvent<HTMLFormElement>) => {
        // relatedTarget = the node focus is moving TO. Still inside the form
        // (input -> arrow -> select) keeps the arrow mounted.
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
    };

    return (
        <form
            className="composer"
            data-testid="composer"
            onSubmit={submit}
            onFocus={() => setFocused(true)}
            onBlur={handleBlur}
        >
            {/* ONE metadata line: ModelPicker keeps the left edge (agent, then
                model) and the counter is the last flex track, so `margin-left:
                auto` in composer.css parks it on the right edge of the composer.
                The count stays dynamic — `chat.usage` is null until a turn
                reports a usage frame, and 0 is what the operator sees then. */}
            <div className="composer__meta">
                <ModelPicker />

                {/* THE COUNTER — and, below the 900px seam, the inspector drawer's only
                    control. The column lost its corner chevron (./ChatInspector.tsx), so
                    the count now opens it: `aria-controls` names `aside-panel`, which the
                    aside renders in the OTHER region, and ids are document-global. Above
                    the seam the column is a static grid track and the element is the plain
                    readout it always was — `disabled` takes it out of the tab order, and
                    the three disclosure attributes are dropped rather than advertising a
                    control that cannot be used there. The accessible name stays the COUNT
                    (an `aria-label` would have replaced it and hidden the number). */}
                <button
                    type="button"
                    className="composer__usage"
                    data-testid="token-usage"
                    disabled={!mobile}
                    aria-expanded={mobile ? asideOpen : undefined}
                    aria-controls={mobile ? 'aside-panel' : undefined}
                    title={mobile ? 'Toggle inspector' : undefined}
                    onClick={toggleAside}
                >
                    {usage?.total_tokens ?? 0} Tokens
                </button>
            </div>

            <div className="composer__field">
                {/* Voice mic: always visible (unlike the focus-gated arrow),
                    docked at the input's LEFT edge — tapping the input first
                    would just summon the on-screen keyboard (oracle 147-158). */}
                <VoiceButton />

                <textarea
                    ref={fieldRef}
                    className="composer__input"
                    data-testid="composer-input"
                    // one row by default: the browser's two-row default would
                    // otherwise survive the 'auto' measurement and lock an empty
                    // composer at two rows (oracle 5199-5203)
                    rows={1}
                    value={draft}
                    placeholder="Message the assistant..."
                    aria-label="Message the assistant"
                    onChange={handleChange}
                    onKeyDown={handleKeyDown}
                />

                {/* While a reply is in flight the arrow becomes the stop control:
                    `chat.message.cancel` returns false when nothing is running, so
                    the button only exists in the state where it can do something. */}
                {sending ? (
                    <button
                        type="button"
                        className="composer__send composer__send--stop"
                        aria-label="Stop generating reply"
                        title="Stop generating reply"
                        data-testid="cancel-button"
                        onClick={() => instance.execute<void, boolean>(CHAT_MESSAGE_CANCEL_COMMAND)}
                    >
                        <CloseIcon size={16} />
                    </button>
                ) : (
                    focused && (
                        <button
                            type="submit"
                            className="composer__send"
                            aria-label="Send message"
                            title="Send message"
                            data-testid="send-button"
                            // Empty draft: the affordance stays put but cannot
                            // fire (submit()'s guard is the second line of
                            // defence, matching the oracle's own guard).
                            disabled={!canSend}
                        >
                            <ChevronRightIcon size={16} />
                        </button>
                    )
                )}
            </div>
        </form>
    );
}
