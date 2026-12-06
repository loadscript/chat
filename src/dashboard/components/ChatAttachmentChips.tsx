// ChatAttachmentChips — the ONE chip strip shared by the composer, the pending
// user bubble and recorded user turns (R4).
//
// WHY SHARED: the same attachment must look the same in all three places, and the
// read-only variants must never grow a remove control (a history chip cannot
// rewrite a sent turn). Three surfaces rendering their own chip markup is how the
// pending bubble and the recorded turn drift from the composer.
//
// SAFETY RULES:
//   - Filename, marker and kind are rendered as TEXT nodes (React escapes them),
//     never as HTML.
//   - A thumbnail is an `<img>` ONLY through `attachmentChipThumbnail`, which
//     accepts the composer's object URL for a safe raster image or builds a
//     `data:` URL from a recorded raster image. PDFs/audio/video/files never put
//     their base64 into a `src`, a label, a title or the DOM text.
//   - The remove affordance is a SIBLING <button> inside the <li>, never a button
//     nested in another button, and it stops propagation so a click cannot reach
//     the composer form or a message bubble's click-to-edit affordance.
//   - Read-only chips contain no interactive control at all, and the strip stops
//     click propagation defensively: even if a future host wraps it in a click
//     target, a chip cannot start an edit or submit a draft.
//
// Drafts (`data === undefined`) render a `reading` state; the composer also keeps
// `aria-busy` on the list and disables Send until every entry becomes ready.
import type { MouseEvent } from 'react';
import type { ChatAttachment } from '../../api';
import type { ChatDraftAttachment } from '../contract';
import {
    attachmentChipThumbnail,
    attachmentKindLabel,
    isAttachmentReading
} from '../attachments';

/** One chip's structural facts: a composer draft or a recorded/pending record. */
export type ChatAttachmentChip =
    | ChatDraftAttachment
    | ChatAttachment;

export type ChatAttachmentChipsProps = {
    attachments: readonly ChatAttachmentChip[];
    /**
     * Unique base for the list's testid and the per-chip children
     * (`${testId}-1`, `${testId}-remove-1`, ...).
     */
    testId: string;
    /** Accessible name for the strip (`Attachments`, `Pending attachments`, ...). */
    label?: string;
    /** `'composer' | 'message' | 'pending'` — a styling hook only. */
    variant?: 'composer' | 'message' | 'pending';
    /** Present ONLY for editable draft chips (the composer strip). */
    onRemove?: (attachment: ChatDraftAttachment) => void;
    /** True while the owning composer is sending: removal is frozen. */
    removeDisabled?: boolean;
};

const stopClick = (event: MouseEvent<HTMLElement>): void => {
    // A chip is data, not an edit/submit affordance. This keeps a read-only
    // history chip from opening the message editor, and keeps an editable chip's
    // blank area from submitting the composer form.
    event.stopPropagation();
};

export function ChatAttachmentChips({
    attachments,
    testId,
    label = 'Attachments',
    variant = 'message',
    onRemove,
    removeDisabled = false
}: ChatAttachmentChipsProps) {
    if (attachments.length === 0) return null;

    const reading = attachments.some(isAttachmentReading);

    return (
        <ul
            className={`attachments attachments--${variant}`}
            data-testid={testId}
            aria-label={label}
            aria-busy={reading ? 'true' : undefined}
            onClick={stopClick}
        >
            {attachments.map((attachment, index) => {
                const pending = isAttachmentReading(attachment);
                const thumbnail = attachmentChipThumbnail(attachment);
                const kind = attachmentKindLabel(attachment.kind);
                const chipId = `${testId}-${index + 1}`;
                // Only the composer passes `onRemove`; recorded/pending strips never
                // do, so a sent turn can never be mutated from its chip row.
                const editable = onRemove !== undefined;

                return (
                    <li
                        key={attachment.id}
                        className="attachment-chip"
                        data-kind={attachment.kind}
                        data-state={pending ? 'reading' : 'ready'}
                        data-testid={chipId}
                    >
                        {thumbnail === undefined ? (
                            // No thumbnail: this badge IS the chip's single kind
                            // label (the text row below omits its kind span), so a
                            // PDF chip reads `PDF [PDF 1] report.pdf`, never
                            // `PDFPDF ...`, and the badge is announced once.
                            <span className="attachment-chip__badge">{kind}</span>
                        ) : (
                            <img className="attachment-chip__thumb" alt="" src={thumbnail} />
                        )}
                        <span className="attachment-chip__text">
                            {thumbnail === undefined ? null : (
                                <span className="attachment-chip__kind">{kind}</span>
                            )}
                            <span className="attachment-chip__marker">{attachment.marker}</span>
                            <span className="attachment-chip__name" title={attachment.name}>
                                {attachment.name}
                            </span>
                        </span>
                        {pending ? (
                            <span className="attachment-chip__state" data-testid={`${chipId}-reading`}>
                                reading
                            </span>
                        ) : null}
                        {editable ? (
                            <button
                                type="button"
                                className="attachment-chip__remove"
                                disabled={removeDisabled}
                                aria-label={`Remove ${attachment.name} (${attachment.marker})`}
                                title={`Remove ${attachment.name}`}
                                data-testid={`${testId}-remove-${index + 1}`}
                                onClick={(event) => {
                                    // The remove control owns this click; the strip's
                                    // stopClick must not be the only guard. The cast is
                                    // safe: only the composer supplies `onRemove`, and
                                    // its state is always ChatDraftAttachment[].
                                    event.stopPropagation();
                                    onRemove(attachment as ChatDraftAttachment);
                                }}
                            >
                                Remove
                            </button>
                        ) : null}
                    </li>
                );
            })}
        </ul>
    );
}
