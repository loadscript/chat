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
import type {
    ChangeEvent,
    ClipboardEvent,
    DragEvent,
    FocusEvent,
    FormEvent,
    KeyboardEvent
} from 'react';
import {
    CHAT_ASIDE_OPEN_STATE,
    CHAT_ATTACHMENTS_SET_COMMAND,
    CHAT_ATTACHMENTS_STATE,
    CHAT_DRAFT_SET_COMMAND,
    CHAT_DRAFT_STATE,
    CHAT_MESSAGE_CANCEL_COMMAND,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_MODE_STATE,
    CHAT_RUNTIME_SERVICE,
    CHAT_STATUS_STATE,
    CHAT_USAGE_STATE,
    type ChatDraftAttachment,
    type ChatMode,
    type ChatStatus,
    type ChatUsage
} from '../contract';
import { useOptionalDashboardService, useDashboardValue } from '../state-hooks';
import { useWorkbench } from '../workbench';
import { ChatAttachmentChips } from './ChatAttachmentChips';
import {
    OFFLINE_ATTACHMENTS_MESSAGE,
    attachmentErrorMessage,
    clipboardFilesOf,
    createAttachmentCounters,
    draftAttachmentsForText,
    duplicateAttachmentMarkerMessage,
    finishDraftAttachmentRead,
    hasAttachmentReads,
    planDraftAttachmentBatch,
    readDraftAttachmentFile,
    releaseAttachmentPreview,
    releaseDraftAttachmentPreviews,
    removeDraftAttachment,
    removeDraftAttachmentMarker,
    type AttachmentCounters
} from '../attachments';
import type { ChatRuntime } from '../runtime';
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

/** Stable empty list: `useSyncExternalStore` compares snapshots by reference. */
const NO_ATTACHMENTS: readonly ChatDraftAttachment[] = Object.freeze([]);

/**
 * Where a file gesture inserts its markers. The live selection is used when the
 * field has one; a field that is NOT focused and reports `0/0` falls back to the
 * draft end (a drop onto the box must not silently prepend markers to text the
 * user was not editing). Any other value is the browser's own stored caret.
 */
export const composerAttachmentSelection = (
    field: HTMLTextAreaElement | null,
    draft: string
): { start: number; end: number } => {
    if (field === null) return { start: draft.length, end: draft.length };

    const rawStart = Number.isFinite(field.selectionStart) ? field.selectionStart : draft.length;
    const rawEnd = Number.isFinite(field.selectionEnd) ? field.selectionEnd : rawStart;
    const inactiveAtZero =
        rawStart === 0 &&
        rawEnd === 0 &&
        draft.length > 0 &&
        typeof document !== 'undefined' &&
        document.activeElement !== field;

    if (inactiveAtZero) return { start: draft.length, end: draft.length };

    const start = Math.min(Math.max(rawStart, 0), draft.length);
    const end = Math.min(Math.max(rawEnd, start), draft.length);

    return { start, end };
};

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
    // Optional: a component-only test harness renders this surface without the full
    // chat graph. Production always provides the keyed runtime; the fallback keeps
    // the pre-R3 single-cell behaviour for presentational compositions.
    const runtime = useOptionalDashboardService<ChatRuntime>(CHAT_RUNTIME_SERVICE);
    const draft = useDashboardValue<string>(CHAT_DRAFT_STATE);
    // R4: the staged files. `data === undefined` means the FileReader is still
    // encoding that entry, which gates Send (see `canSend`).
    const attachments =
        useDashboardValue<readonly ChatDraftAttachment[]>(CHAT_ATTACHMENTS_STATE) ?? NO_ATTACHMENTS;
    const mode = useDashboardValue<ChatMode>(CHAT_MODE_STATE);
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
    // Composer-local attachment rejection/read-failure copy. Deliberately NOT the
    // global `chat.error` banner: a rejected file never leaves the composer, and an
    // inline `role="alert"` keeps the message beside the control that failed.
    const [attachmentError, setAttachmentError] = useState('');
    // The exact copy the LAST text edit installed for a duplicated marker. A later
    // edit clears ONLY that message (correcting the duplicate also clears it),
    // while a read failure another file reported in the meantime survives — the
    // error lifecycle must not depend on async completion order.
    const markerErrorRef = useRef('');
    // Marker counters/ids live for the composer's lifetime. They only increase, so
    // deleting `[Image 1]` never renumbers `[Image 2]`.
    const countersRef = useRef<AttachmentCounters>(createAttachmentCounters());
    const sequenceRef = useRef(0);
    // Caret to restore after a marker insertion; consumed by the `[draft]` effect.
    const caretRef = useRef<number | null>(null);
    // Object URLs this mounted composer OWNS: every preview it created, plus any
    // preview a restored/remounted draft already references (adopted below). A
    // URL absent from the live cell has been handed to the send snapshot, whose
    // owner releases it; unmount therefore never revokes it here.
    const ownedPreviewsRef = useRef<Set<string>>(new Set());
    // False once this component unmounts. It gates React state writes ONLY: the
    // FileReader completion still settles the global draft cell (finding 5), and
    // a write to a DETACHED dashboard is caught at the cell seam.
    const mountedRef = useRef(true);

    const sending = status === 'sending';
    const reading = hasAttachmentReads(attachments);
    // A duplicated marker is a local, correctable draft problem: the harness
    // transport maps marker -> bytes one-to-one, so NO send may leave while one
    // exists. The error below is set by the text edit that created it.
    const duplicateMarkers = draftAttachmentsForText(draft, attachments).duplicates.length > 0;
    // Marker insertion already makes an attachment-only draft non-empty, so the
    // text rule stays the same; a pending read or a duplicated marker additionally
    // blocks the send.
    const canSend = draft.trim().length > 0 && !reading && !duplicateMarkers;
    const sendLabel = reading ? 'Send message (attachments are still reading)' : 'Send message';

    // ——— effects ————————————————————————————————————————————————————————
    // Keep the editor in sync with programmatic writes (a send clears the draft,
    // a voice session fills it, chat switching restores it) — the change handler
    // already did the same math for typed text. Port of oracle 2905-2910.
    //
    // A marker insertion also parks a caret here: the controlled value updates on
    // the next render, so the selection is applied AFTER that render (and after
    // the resize) rather than being clobbered by the value write.
    useEffect(() => {
        const field = fieldRef.current;
        if (field === null) return;
        resizeComposerField(field);
        const caret = caretRef.current;
        if (caret !== null) {
            caretRef.current = null;
            try {
                field.setSelectionRange(caret, caret);
            } catch {
                // A host without selection support simply leaves the caret alone.
            }
        }
    }, [draft]);

    // Object URL lifetime (R3): THIS composer owns every preview it created, plus
    // any preview a restored draft already referenced. On unmount it asks the
    // KEYED runtime to strip each URL from every conversation that references it,
    // and revokes only the URLs it actually stripped:
    //   - a URL still staged in A's or B's draft is detached there (its chip falls
    //     back to the safe data URL), so no revoked URL remains in state;
    //   - a URL no longer referenced by any entry has already been handed to an
    //     in-flight send snapshot (plugins/source.ts owns it) and is NOT revoked.
    // This is the fix for the pre-R3 cleanup, which inspected the single active
    // cell and could revoke another conversation's URL (or leak it).
    useEffect(
        () => {
            mountedRef.current = true;
            return () => {
                mountedRef.current = false;
                // A FileReader completion still settles its CAPTURED key after
                // unmount (see finishAttachmentRead), so no entry stays 'reading'.
                const releasing = new Set(ownedPreviewsRef.current);
                ownedPreviewsRef.current.clear();
                if (runtime === null) {
                    // Presentational fallback: one cell, so the pre-R3 cleanup is
                    // exact. Strip the URLs this composer owns from the live draft,
                    // then revoke the ones that were actually referenced there.
                    let current: readonly ChatDraftAttachment[] | null = null;
                    try {
                        current = instance
                            .state<readonly ChatDraftAttachment[]>(CHAT_ATTACHMENTS_STATE)
                            .get();
                    } catch {
                        current = null;
                    }
                    if (current === null) {
                        for (const url of releasing) releaseAttachmentPreview(url);
                        return;
                    }
                    const referenced = new Set(
                        current.flatMap((attachment) =>
                            attachment.previewUrl === undefined ? [] : [attachment.previewUrl]
                        )
                    );
                    const next = current.map((attachment) => {
                        if (
                            attachment.previewUrl === undefined ||
                            !releasing.has(attachment.previewUrl)
                        ) {
                            return attachment;
                        }
                        const { previewUrl: _revokedPreview, ...rest } = attachment;
                        return rest;
                    });
                    let stripped = true;
                    if (next.some((entry, index) => entry !== current![index])) {
                        try {
                            writeAttachments(next);
                        } catch {
                            stripped = false;
                        }
                    }
                    for (const url of releasing) {
                        if (referenced.has(url) && stripped) releaseAttachmentPreview(url);
                    }
                    return;
                }
                for (const url of releasing) {
                    try {
                        if (runtime.detachPreview(url)) releaseAttachmentPreview(url);
                    } catch {
                        // Detached dashboard: the runtime is gone with it and its
                        // dispose already revoked whatever it still referenced.
                    }
                }
            };
        },
        [runtime]
    );

    // Adopt preview URLs the ACTIVE draft already references: a failed-send restore
    // re-stages records whose URLs this instance did not create, and a remounted
    // composer finds the previous instance's drafts. The owner that adopts them is
    // the one that can revoke them on remove/unmount.
    useEffect(() => {
        for (const attachment of attachments) {
            if (attachment.previewUrl !== undefined) {
                ownedPreviewsRef.current.add(attachment.previewUrl);
            }
        }
    }, [attachments]);

    // A switch to another conversation starts a fresh composer error lifecycle: the
    // inline reason described the draft that is no longer on screen.
    const activeKey = runtime?.activeKey() ?? '';
    useEffect(() => {
        markerErrorRef.current = '';
        setAttachmentError('');
    }, [activeKey]);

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

    /**
     * Replace one conversation's staged attachments. Ordinary gestures pass the
     * active key through the published command (so every keyed write has one
     * command seam); an async read completion passes the key captured at paste
     * time and writes the runtime directly, because the operator may have switched
     * away while the FileReader ran.
     */
    const writeAttachments = (next: readonly ChatDraftAttachment[], key = activeKey) => {
        if (runtime === null) {
            instance.state<readonly ChatDraftAttachment[]>(CHAT_ATTACHMENTS_STATE).set(
                Object.freeze([...next])
            );
            return;
        }
        if (key === runtime.activeKey()) {
            instance.execute<readonly ChatDraftAttachment[]>(CHAT_ATTACHMENTS_SET_COMMAND, next);
            return;
        }
        runtime.setAttachments(key, Object.freeze([...next]));
    };

    /** Release a draft's object URL and forget it from this component's owned set. */
    const releaseOwnedPreview = (draft: ChatDraftAttachment) => {
        if (draft.previewUrl !== undefined) ownedPreviewsRef.current.delete(draft.previewUrl);
        releaseDraftAttachmentPreviews([draft]);
    };

    /** The attachments of one key (active by default). */
    const liveAttachments = (key = activeKey): readonly ChatDraftAttachment[] =>
        runtime === null
            ? instance.state<readonly ChatDraftAttachment[]>(CHAT_ATTACHMENTS_STATE).get()
            : runtime.snapshot(key).attachments;

    /** The draft text of one key (active by default). */
    const liveDraft = (key = activeKey): string =>
        runtime === null ? instance.state<string>(CHAT_DRAFT_STATE).get() : runtime.snapshot(key).draft;

    /**
     * Finish one FileReader. The marker/chip were inserted synchronously at the
     * gesture, so this only merges the encoded record (or removes the failed
     * entry + its marker). A chip removed while reading is simply gone: the
     * completion is ignored, because the draft is the truth.
     */
    const finishAttachmentRead = (
        key: string,
        draft: ChatDraftAttachment,
        result: string | Error
    ) => {
        // NOT gated on mountedRef and NOT gated on the active key: the read was
        // accepted into the key captured at paste time, so it must settle in that
        // conversation even if the composer unmounted or the operator switched
        // away while it ran. Otherwise a return trip would inherit a
        // `data === undefined` entry forever and Send would stay disabled.
        let current: readonly ChatDraftAttachment[];
        try {
            current = liveAttachments(key);
        } catch {
            // Detached dashboard: the draft state is gone, but the object URL this
            // batch created is not. Release it before dropping the completion.
            releaseDraftAttachmentPreviews([draft]);
            return;
        }
        const entry = current.find((candidate) => candidate.id === draft.id);
        if (entry === undefined) return;

        /** Remove the failed entry + its first marker occurrence and report it. */
        const fail = (message: string) => {
            const { kept, removed } = removeDraftAttachment(current, entry.id);
            try {
                writeAttachments(kept, key);
            } catch {
                // Detached dashboard: no state survives; still reclaim the URL.
                releaseDraftAttachmentPreviews([entry]);
                return;
            }
            if (removed !== undefined) releaseOwnedPreview(removed);
            else releaseDraftAttachmentPreviews([entry]);
            try {
                const text = liveDraft(key);
                const nextText = removeDraftAttachmentMarker(text, entry.marker);
                if (nextText !== text) {
                    if (runtime === null) instance.execute<string>(CHAT_DRAFT_SET_COMMAND, nextText);
                    else runtime.setDraft(key, nextText);
                }
            } catch {
                // Detached dashboard: the marker/text state is gone with it.
            }
            if (mountedRef.current && (runtime === null || runtime.activeKey() === key)) {
                setAttachmentError(message);
            }
        };

        if (result instanceof Error) {
            fail(`Could not attach "${entry.name}": ${attachmentErrorMessage(result)}`);
            return;
        }

        // Validate/merge against the LIVE entry, never the gesture-time snapshot:
        // an unmount can have stripped its preview URL (or a newer write changed
        // the entry) while the FileReader ran. Re-spreading the captured draft
        // would resurrect a revoked URL and clobber newer state.
        const outcome = finishDraftAttachmentRead(entry, result);
        if (!outcome.ok) {
            fail(outcome.message);
            return;
        }

        try {
            writeAttachments(
                current.map((candidate) => (candidate.id === entry.id ? outcome.draft : candidate)),
                key
            );
        } catch {
            releaseDraftAttachmentPreviews([entry]);
            return;
        }
        // A successful read does NOT clear `attachmentError`: another file in the
        // same batch may have failed before it, and completion order must never
        // erase a still-true reason. A new batch/removal/user correction resets it.
    };

    /**
     * Paste/drop file batch. The budget and generic-file gates are ATOMIC and run
     * before any marker or read: one unsupported file rejects the whole batch with
     * a polite inline reason, and the draft is untouched. Accepted markers are
     * inserted SYNCHRONOUSLY at the captured selection, then each file is encoded
     * independently.
     */
    const addFiles = (files: readonly File[]) => {
        if (files.length === 0) return;
        // The surface key is captured at the GESTURE: every marker, chip and
        // FileReader completion below belongs to this conversation, even if the
        // operator switches away before the read finishes.
        const key = activeKey;
        // A new gesture is an intentional error reset: whatever the previous batch
        // (or a duplicated marker) reported is superseded by this attempt's result.
        markerErrorRef.current = '';
        if (mode === 'offline') {
            // No attachment transport exists offline. Reject at the gesture, with
            // a clear reason, instead of accepting a chip that can never be sent.
            setAttachmentError(OFFLINE_ATTACHMENTS_MESSAGE);
            return;
        }

        const existing = liveAttachments(key);
        const text = liveDraft(key);
        const batch = planDraftAttachmentBatch({
            files,
            existing,
            text,
            selection: composerAttachmentSelection(fieldRef.current, text),
            counters: countersRef.current,
            sequence: sequenceRef.current
        });

        if (!batch.ok) {
            setAttachmentError(batch.message);
            return;
        }

        sequenceRef.current = batch.nextSequence;
        for (const draft of batch.drafts) {
            if (draft.previewUrl !== undefined) ownedPreviewsRef.current.add(draft.previewUrl);
        }
        const nextAttachments = [...existing, ...batch.drafts];
        writeAttachments(Object.freeze(nextAttachments), key);
        caretRef.current = batch.caret;
        instance.execute<string>(CHAT_DRAFT_SET_COMMAND, batch.text);

        // A successful batch still does not fix a marker the user duplicated
        // earlier in the SAME text: keep that reason visible (and Send blocked)
        // until the duplicate is corrected.
        const stillDuplicated = draftAttachmentsForText(batch.text, nextAttachments).duplicates;
        if (stillDuplicated.length > 0) {
            const message = duplicateAttachmentMarkerMessage(stillDuplicated);
            markerErrorRef.current = message;
            setAttachmentError(message);
        } else {
            setAttachmentError('');
        }

        batch.drafts.forEach((draft, index) => {
            const file = files[index];
            if (file === undefined) return;
            void readDraftAttachmentFile(file).then(
                (data) => finishAttachmentRead(key, draft, data),
                (reason: unknown) =>
                    finishAttachmentRead(
                        key,
                        draft,
                        reason instanceof Error ? reason : new Error(attachmentErrorMessage(reason))
                    )
            );
        });
    };

    /**
     * Remove one staged attachment: its state entry, its FIRST marker occurrence,
     * and its object URL. While a read is in flight its completion is ignored
     * (the entry is no longer in the cell).
     */
    const removeAttachment = (draft: ChatDraftAttachment) => {
        const current = liveAttachments();
        const { kept, removed } = removeDraftAttachment(current, draft.id);
        if (removed === undefined) return;

        writeAttachments(kept);
        releaseOwnedPreview(removed);
        const text = liveDraft();
        const nextText = removeDraftAttachmentMarker(text, draft.marker);
        if (nextText !== text) instance.execute<string>(CHAT_DRAFT_SET_COMMAND, nextText);
        // Removal is an intentional correction: re-evaluate the exact-once rule on
        // the resulting text. A duplicate on ANOTHER chip must keep its reason
        // visible (Send stays blocked); otherwise the strip is clean again.
        const stillDuplicated = draftAttachmentsForText(nextText, kept).duplicates;
        if (stillDuplicated.length > 0) {
            const message = duplicateAttachmentMarkerMessage(stillDuplicated);
            markerErrorRef.current = message;
            setAttachmentError(message);
        } else {
            markerErrorRef.current = '';
            setAttachmentError('');
        }
    };

    // ——— file gestures ———————————————————————————————————————————————————
    // Text-only paste is deliberately NOT intercepted: the browser keeps its
    // native clipboard behaviour (including the controlled textarea's own edit).
    // Only a clipboard payload with actual FILES is consumed, and then the text
    // flavours are ignored so one gesture cannot insert both an image and its
    // HTML/plain copy.
    const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
        const files = clipboardFilesOf(event.clipboardData);
        if (files.length === 0) return;
        event.preventDefault();
        addFiles(files);
    };

    // A file drop must never navigate the page to the file. Only file payloads are
    // claimed; an ordinary text drop keeps the browser's native drop behaviour.
    const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
        const types = event.dataTransfer?.types;
        if (types === undefined || !Array.from(types).includes('Files')) return;
        event.preventDefault();
        if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy';
    };

    const handleDrop = (event: DragEvent<HTMLFormElement>) => {
        const files = clipboardFilesOf(event.dataTransfer);
        if (files.length === 0) return;
        event.preventDefault();
        addFiles(files);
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
        // Keep chips and text synchronized: a marker the user edited away makes
        // its draft an orphan, which must never be submitted (and its thumbnail
        // should not linger). This is the user-gesture half of the rule; the send
        // flow repeats it defensively for programmatic callers.
        const reconciled = draftAttachmentsForText(next, liveAttachments());
        if (reconciled.duplicates.length > 0) {
            // A duplicated marker is INVALID, not an orphan: keep every chip and
            // report why. Pruning other orphans now would mean writing the
            // reconciliation's `kept` list, which excludes the duplicated record,
            // i.e. silently detaching it. The next corrected edit prunes them.
            const message = duplicateAttachmentMarkerMessage(reconciled.duplicates);
            markerErrorRef.current = message;
            setAttachmentError(message);
        } else {
            if (reconciled.removed.length > 0) {
                writeAttachments(reconciled.kept);
                for (const removed of reconciled.removed) releaseOwnedPreview(removed);
            }
            // Correcting the duplicate clears only the copy this text edit owned;
            // an async read failure reported by another file is still true and
            // must survive (error lifecycle independent of completion order).
            const previousMarkerError = markerErrorRef.current;
            if (previousMarkerError !== '') {
                markerErrorRef.current = '';
                setAttachmentError((current) =>
                    current === previousMarkerError ? '' : current
                );
            }
        }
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
            onDragOver={handleDragOver}
            onDrop={handleDrop}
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

            {/* R4 attachment strip: conditional so the no-attachment composer keeps
                its exact two-child shape (meta line + field). It lives OUTSIDE
                `.composer__field` because the field's child list is the input and
                its two docked controls. */}
            <ChatAttachmentChips
                attachments={attachments}
                testId="composer-attachments"
                label="Staged attachments"
                variant="composer"
                onRemove={removeAttachment}
                removeDisabled={sending}
            />

            {/* A rejected/unsupported/read-failed file is an inline, announced
                reason — never a silent drop and never the global error banner. */}
            {attachmentError !== '' ? (
                <p className="composer__attachment-error" role="alert" data-testid="composer-attachment-error">
                    {attachmentError}
                </p>
            ) : null}

            {/* Reading is a submit gate, so it is announced and also referenced by
                the textarea/send control when active. */}
            {reading ? (
                <p
                    className="composer__attachment-status"
                    id="composer-attachment-status"
                    role="status"
                    data-testid="composer-attachment-status"
                >
                    Reading attachments…
                </p>
            ) : null}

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
                    aria-describedby={reading ? 'composer-attachment-status' : undefined}
                    onChange={handleChange}
                    onKeyDown={handleKeyDown}
                    onPaste={handlePaste}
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
                            aria-label={sendLabel}
                            title={sendLabel}
                            data-testid="send-button"
                            // Empty draft OR a pending attachment read: the affordance
                            // stays put but cannot fire (submit()'s guard is the second
                            // line of defence, matching the oracle's own guard).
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
