// Chat attachment domain helpers — the narrow bridge between the composer's
// draft state and the harness's own attachment rules.
//
// WHY THIS MODULE EXISTS: the harness frontend already owns the battle-tested
// rules for clipboard file collection, limits, marker grammar, base64 reads,
// MIME classification and signature validation. This package must NOT re-invent
// them (they are shared with the harness server's submit route), but it also must
// not put DOM/file machinery inside a React component. So this file is the one
// place that:
//   1. imports the harness's frontend attachment helpers,
//   2. owns the chat-local DRAFT shape (`ChatDraftAttachment`, which adds
//      `previewUrl` and the pending `data === undefined` state), and
//   3. exposes pure, deterministic operations the composer/source plugins call.
//
// THE CORE INVARIANTS (all pinned by tests):
//   - A draft holds EXACTLY the wire fields plus UI-only `previewUrl`/pending
//     `data`; outbound code goes through `chatAttachmentRecordOf`, so a
//     `previewUrl` can never be spread onto the wire.
//   - Generic `file` kinds (DOCX/TXT/...) are rejected BEFORE any bytes are read.
//     The harness transport only executes image/video/audio/pdf uploads; a
//     silent accept followed by a send-time failure is exactly what R4 forbids.
//   - A marker is the ONLY link between text and bytes. A draft whose marker is
//     gone from the text is an orphan: it must never be submitted.
//   - A marker must appear EXACTLY ONCE per attached record. Zero occurrences is
//     an orphan (prune), more than one is an invalid draft/edit (block, never
//     silently detach): the harness transport maps marker -> bytes one-to-one.
//   - Marker counters only ever increase while a draft lives, so deleting
//     `[Image 1]` never renumbers `[Image 2]`.
//
// Cross-references:
//   - ../api/conversation.ts        ChatAttachment (wire/view record) + guard
//   - ./contract.ts                 ChatDraftAttachment + chat.attachments
//   - components/ComposerDeck.tsx   the paste/drop/read/remove UI
//   - plugins/source.ts             outbound snapshot + restore
//   - components/ChatAttachmentChips.tsx shared read-only/remove chip strip
import {
    attachmentFileName,
    attachmentKindText,
    attachmentPreviewUrl,
    attachmentRecordOf,
    attachmentThumbnailUrl,
    clipboardFilesOf,
    createAttachmentCounters,
    insertAttachmentMarkers,
    nextAttachmentMarker,
    normalizeMime,
    planAttachmentBatch,
    readFileAsBase64,
    releaseAttachmentPreview,
    removeAttachmentMarker,
    type AttachmentCounters,
    type ClipboardPayload
} from '@loadscript/harness/frontend/ui/attachments';
import type { ChatAttachment } from '../api';
import type { ChatDraftAttachment } from './contract';

// Re-export the two clipboard helpers the composer needs, so the component has a
// single chat-local import path. `clipboardFilesOf` dedupes Chromium's duplicate
// `items` + `files` representations of one clipboard entry.
export { clipboardFilesOf };
export type { AttachmentCounters, ClipboardPayload };

/**
 * The polite rejection shown when a file's MIME classifies as the generic
 * `file` kind. The harness transport refuses uploads of `file` entries, so the
 * composer must not pretend they are acceptable.
 */
export const UNSUPPORTED_ATTACHMENT_MESSAGE =
    'Sorry, that file type cannot be attached here. Attach an image, PDF document, audio, or video file instead.';

/** Offline mode has no attachment transport; the harness run plane is online-only. */
export const OFFLINE_ATTACHMENTS_MESSAGE =
    'Attachments can only be sent in online mode. Switch to online in Settings, or remove the attachments before sending.';

/** Human-readable message from an unknown rejection. */
export const attachmentErrorMessage = (reason: unknown): string => {
    if (reason instanceof Error) return reason.message;
    if (typeof reason === 'string') return reason;
    return String(reason);
};

/** True while a draft has not finished encoding. */
export const isAttachmentReading = (draft: ChatDraftAttachment): boolean => draft.data === undefined;

/** Any pending read blocks submit: a turn must never leave without its bytes. */
export const hasAttachmentReads = (drafts: readonly ChatDraftAttachment[]): boolean =>
    drafts.some(isAttachmentReading);

/**
 * Project a draft onto the EXACT seven wire fields. Deliberately explicit rather
 * than a spread: `previewUrl` (and any future UI member) must never reach the
 * harness validator or a persisted transcript.
 */
export const chatAttachmentRecordOf = (draft: ChatDraftAttachment): ChatAttachment => {
    if (draft.data === undefined) {
        // Callers gate on `hasAttachmentReads`; reaching here is a plumbing bug.
        throw new Error(`The attachment "${draft.name}" is still being read.`);
    }

    return {
        id: draft.id,
        kind: draft.kind,
        marker: draft.marker,
        name: draft.name,
        mime: draft.mime,
        size: draft.size,
        data: draft.data
    };
};

/**
 * The outbound payload of a draft list. Only READY entries can produce records
 * (a caller that has not gated on reads would otherwise throw); order is the
 * composer's insertion order, which is also the marker order.
 */
export const readyAttachmentPayload = (drafts: readonly ChatDraftAttachment[]): ChatAttachment[] =>
    drafts.flatMap((draft) => (draft.data === undefined ? [] : [chatAttachmentRecordOf(draft)]));

/** Count non-overlapping literal marker occurrences in one draft text. */
const markerOccurrences = (text: string, marker: string): number => {
    if (marker.length === 0) return 0;

    let count = 0;
    let index = text.indexOf(marker);
    while (index >= 0) {
        count += 1;
        index = text.indexOf(marker, index + marker.length);
    }

    return count;
};

/**
 * How one text relates to a list of attached records. Every record carries
 * exactly one marker, and the harness transport links marker -> bytes one-to-one:
 *   - `kept`      marker occurs exactly once (still valid),
 *   - `removed`   marker is gone (orphan: prune the record and its bytes),
 *   - `duplicates` marker occurs more than once (INVALID: block the send/edit,
 *                  never silently drop the record — the user must fix the text).
 * `kept` preserves the original order and deliberately EXCLUDES duplicates.
 */
export type AttachmentMarkerReconciliation<T> = {
    kept: T[];
    removed: T[];
    duplicates: T[];
};

/**
 * Reconcile any marker-bearing records against the text. Generic so the composer
 * drafts and the recorded user-turn records use ONE exact-once rule (a divergence
 * here is how a composer accepts text that a history rewrite then corrupts).
 */
export const reconcileAttachmentMarkers = <T extends { marker: string }>(
    text: string,
    attachments: readonly T[]
): AttachmentMarkerReconciliation<T> => {
    const kept: T[] = [];
    const removed: T[] = [];
    const duplicates: T[] = [];

    for (const attachment of attachments) {
        const occurrences = markerOccurrences(text, attachment.marker);

        if (occurrences === 1) kept.push(attachment);
        else if (occurrences === 0) removed.push(attachment);
        else duplicates.push(attachment);
    }

    return { kept, removed, duplicates };
};

/** Draft-shaped reconciliation; the caller keeps preview URLs on `kept` entries. */
export const draftAttachmentsForText = (
    text: string,
    drafts: readonly ChatDraftAttachment[]
): AttachmentMarkerReconciliation<ChatDraftAttachment> =>
    reconcileAttachmentMarkers(text, drafts);

/**
 * The actionable inline reason for a duplicated marker. The record stays staged
 * and the text stays untouched, so correcting the duplicate is enough to send;
 * naming the marker and the file is what makes that correction obvious.
 */
export const duplicateAttachmentMarkerMessage = (
    duplicates: readonly { marker: string; name: string }[]
): string => {
    const markers = [...new Set(duplicates.map((duplicate) => duplicate.marker))];
    const list = markers.join(', ');
    const first = duplicates[0];

    if (markers.length === 1 && first !== undefined) {
        return `The attachment marker ${first.marker} for "${first.name}" appears more than once. Each attachment can be referenced exactly once; remove the duplicate marker and try again.`;
    }

    return `These attachment markers appear more than once: ${list}. Each attachment can be referenced exactly once; remove the duplicate markers and try again.`;
};

/** Remove one draft by id, returning the removed entry for preview cleanup. */
export const removeDraftAttachment = (
    drafts: readonly ChatDraftAttachment[],
    id: string
): { kept: ChatDraftAttachment[]; removed?: ChatDraftAttachment } => {
    const index = drafts.findIndex((draft) => draft.id === id);
    if (index < 0) return { kept: [...drafts] };

    return {
        kept: [...drafts.slice(0, index), ...drafts.slice(index + 1)],
        removed: drafts[index]
    };
};

/** Revoke every object URL a draft list owns (success, mode reset, superseded restore). */
export const releaseDraftAttachmentPreviews = (drafts: readonly ChatDraftAttachment[]): void => {
    for (const draft of drafts) releaseAttachmentPreview(draft.previewUrl);
};

/** Revoke one object URL (chip removal / read failure / unmount cleanup). */
export { releaseAttachmentPreview };

// Marker labels map back to the kind the harness counter uses. Keeping this map
// here (rather than parsing marker text in the component) means numbering repair
// can never resurrect the wrong per-kind counter.
const KIND_BY_MARKER_LABEL: Readonly<Record<string, ChatAttachment['kind']>> = {
    Image: 'image',
    Video: 'video',
    Audio: 'audio',
    PDF: 'pdf',
    File: 'file'
};

const MARKER_INDEX_PATTERN = /^\[(Image|Video|Audio|PDF|File) ([1-9][0-9]*)\]$/;

/**
 * Raise the per-kind counters to at least the highest index already present in a
 * draft list. Needed when the composer mounts against restored drafts (a failed
 * send restored the snapshot, a test seeded `chat.attachments`): starting from a
 * fresh zeroed counter would mint `[Image 1]` a second time and collide with the
 * existing record's marker.
 */
export const syncAttachmentCounters = (
    counters: AttachmentCounters,
    drafts: readonly ChatDraftAttachment[]
): AttachmentCounters => {
    for (const draft of drafts) {
        const match = MARKER_INDEX_PATTERN.exec(draft.marker);
        if (match === null) continue;
        const kind = KIND_BY_MARKER_LABEL[match[1] as string];
        const index = Number(match[2]);
        if (kind === undefined || !Number.isSafeInteger(index)) continue;
        counters[kind] = Math.max(counters[kind], index);
    }

    return counters;
};

/** Where a marker insertion lands; captured synchronously at paste/drop time. */
export type DraftTextSelection = { start: number; end: number };

export type DraftAttachmentBatchInput = {
    files: readonly File[];
    existing: readonly ChatDraftAttachment[];
    text: string;
    selection: DraftTextSelection;
    counters: AttachmentCounters;
    /** Monotonic id sequence; returns the next value so ids stay unique. */
    sequence: number;
};

export type DraftAttachmentBatch =
    | {
          ok: true;
          drafts: ChatDraftAttachment[];
          text: string;
          caret: number;
          nextSequence: number;
      }
    | { ok: false; message: string };

/**
 * Plan one paste/drop batch WITHOUT reading a single byte:
 *   1. harness budget/limit gate (atomic: any bad file rejects the batch),
 *   2. explicit rejection of generic `file` kinds the transport cannot execute,
 *   3. marker allocation (clipboard order, monotonic per kind),
 *   4. filename/mime/preview preparation, and
 *   5. marker insertion at the captured selection.
 *
 * A read failure AFTER this point is per-file: the marker/chip are removed and
 * the rest of the draft survives (see the composer's read completion).
 */
export const planDraftAttachmentBatch = (input: DraftAttachmentBatchInput): DraftAttachmentBatch => {
    const { files, existing, text, selection, counters } = input;
    if (files.length === 0) return { ok: false, message: 'No files were found to attach.' };

    const plan = planAttachmentBatch(
        files.map((file) => ({ name: file.name, mime: file.type, size: file.size })),
        existing
    );

    if (!plan.ok) return plan;

    // GENERIC FILES ARE NOT SENDABLE BY THE HARNESS TRANSPORT. Reject the whole
    // batch now, before a marker or chip exists: accepting DOCX/TXT would make
    // the composer look successful and fail only after the user pressed send.
    const unsupportedIndex = plan.entries.findIndex((entry) => entry.kind === 'file');
    if (unsupportedIndex >= 0) {
        const file = files[unsupportedIndex];

        return {
            ok: false,
            message:
                file === undefined
                    ? UNSUPPORTED_ATTACHMENT_MESSAGE
                    : `Sorry, "${file.name}" cannot be attached. Only images, PDF documents, audio, and video files are supported.`
        };
    }

    syncAttachmentCounters(counters, existing);

    // Ids are opaque to the wire but must be unique within one turn. A restored
    // draft can carry ids from an earlier composer instance (or a failed-send
    // snapshot), so the sequence starts above the highest one already present.
    let nextSequence = input.sequence;
    for (const prior of existing) {
        const match = /^attachment-([1-9][0-9]*)$/.exec(prior.id);
        if (match === null) continue;
        const parsed = Number(match[1]);
        if (Number.isSafeInteger(parsed)) nextSequence = Math.max(nextSequence, parsed);
    }

    const drafts = files.map((file, index) => {
        const planned = plan.entries[index];
        nextSequence += 1;
        const previewUrl = attachmentPreviewUrl(file, planned.kind);

        return {
            id: `attachment-${nextSequence}`,
            kind: planned.kind,
            marker: nextAttachmentMarker(counters, planned.kind),
            name: attachmentFileName(file.name, planned.mime, nextSequence),
            mime: planned.mime,
            size: file.size,
            ...(previewUrl === undefined ? {} : { previewUrl })
        } satisfies ChatDraftAttachment;
    });

    const inserted = insertAttachmentMarkers(
        text,
        selection,
        drafts.map((draft) => draft.marker)
    );

    return { ok: true, drafts, text: inserted.text, caret: inserted.caret, nextSequence };
};

export type DraftAttachmentRead =
    | { ok: true; draft: ChatDraftAttachment }
    | { ok: false; message: string };

/**
 * Validate one completed base64 read through the harness's shared gate. The gate
 * checks canonical base64, decoded-size agreement, MIME/kind agreement and the
 * magic signature, and returns a detached record — so a draft can only ever hold
 * bytes the server would accept. A failure carries the validator's precise reason
 * for the composer's inline alert.
 */
export const finishDraftAttachmentRead = (
    draft: ChatDraftAttachment,
    data: string
): DraftAttachmentRead => {
    try {
        const record = attachmentRecordOf({
            id: draft.id,
            kind: draft.kind,
            marker: draft.marker,
            name: draft.name,
            mime: draft.mime,
            size: draft.size,
            data
        });

        return {
            ok: true,
            draft: {
                ...draft,
                data: record.data,
                size: record.size,
                mime: record.mime
            }
        };
    } catch (reason) {
        return {
            ok: false,
            message: `Could not attach "${draft.name}": ${attachmentErrorMessage(reason)}`
        };
    }
};

/** Read one File to raw base64; re-exported so the composer imports one module. */
export const readDraftAttachmentFile = readFileAsBase64;

/**
 * Remove the FIRST occurrence of a marker from the current text (the chip ->
 * marker association is first-match, the same rule the harness editor uses).
 */
export const removeDraftAttachmentMarker = removeAttachmentMarker;

/**
 * Safe thumbnail for a chip: the draft's live object URL (never revoked here) or,
 * for recorded/pending records, a data URL built ONLY for a raster-image MIME.
 * PDFs and every other kind get no `<img>` at all.
 */
export const attachmentChipThumbnail = (
    attachment: ChatDraftAttachment | ChatAttachment
): string | undefined => {
    if ('previewUrl' in attachment && attachment.previewUrl !== undefined) {
        return attachment.previewUrl;
    }
    if (attachment.kind !== 'image' || attachment.data === undefined) return undefined;

    return attachmentThumbnailUrl({
        id: attachment.id,
        kind: attachment.kind,
        marker: attachment.marker,
        name: attachment.name,
        mime: attachment.mime,
        size: attachment.size,
        data: attachment.data
    });
};

/** Marker label (`Image`, `PDF`, ...) used by both the composer and history chips. */
export const attachmentKindLabel = attachmentKindText;

/** Normalize MIME input; exposed for tests and defensive checks. */
export { normalizeMime };

/** Empty draft counter set factory (component keeps one mutable instance). */
export { createAttachmentCounters };
