// R4 — pure draft-attachment rules that the DOM suite should not have to infer.
import { describe, expect, it } from 'vitest';
import type { ChatDraftAttachment } from '../contract';
import {
    chatAttachmentRecordOf,
    createAttachmentCounters,
    draftAttachmentsForText,
    duplicateAttachmentMarkerMessage,
    planDraftAttachmentBatch,
    reconcileAttachmentMarkers,
    removeDraftAttachmentMarker,
    syncAttachmentCounters
} from './attachments';

const draft = (overrides: Partial<ChatDraftAttachment> = {}): ChatDraftAttachment => ({
    id: 'attachment-1',
    kind: 'image',
    marker: '[Image 1]',
    name: 'shot.png',
    mime: 'image/png',
    size: 12,
    data: 'iVBORw0KGgoAAAAA',
    ...overrides
});

describe('draft attachment mapping', () => {
    it('projects exactly the seven wire fields and never the preview URL', () => {
        expect(
            chatAttachmentRecordOf(draft({ previewUrl: 'blob:local-only' }))
        ).toEqual({
            id: 'attachment-1',
            kind: 'image',
            marker: '[Image 1]',
            name: 'shot.png',
            mime: 'image/png',
            size: 12,
            data: 'iVBORw0KGgoAAAAA'
        });
    });

    it('splits drafts whose marker was removed from the text', () => {
        const kept = draft();
        const orphan = draft({ id: 'attachment-2', marker: '[Image 2]' });

        expect(draftAttachmentsForText('see [Image 1]', [kept, orphan])).toEqual({
            kept: [kept],
            removed: [orphan],
            duplicates: []
        });
    });

    it('marks a duplicated marker as invalid without detaching the record', () => {
        const repeated = draft();

        expect(
            draftAttachmentsForText('Look [Image 1] and [Image 1] again', [repeated])
        ).toEqual({
            kept: [],
            removed: [],
            duplicates: [repeated]
        });
        // The generic recorded-turn rule is the same one, not a parallel copy.
        expect(
            reconcileAttachmentMarkers('A [PDF 1] B [PDF 1]', [
                { marker: '[PDF 1]', name: 'report.pdf' }
            ])
        ).toEqual({
            kept: [],
            removed: [],
            duplicates: [{ marker: '[PDF 1]', name: 'report.pdf' }]
        });
    });

    it('names the duplicated marker and file in the actionable reason', () => {
        expect(
            duplicateAttachmentMarkerMessage([
                { marker: '[Image 1]', name: 'shot.png' }
            ])
        ).toBe(
            'The attachment marker [Image 1] for "shot.png" appears more than once. Each attachment can be referenced exactly once; remove the duplicate marker and try again.'
        );
    });

    it('repairs counters from markers already in a restored draft', () => {
        const counters = syncAttachmentCounters(createAttachmentCounters(), [
            draft({ marker: '[Image 3]' }),
            draft({ id: 'attachment-2', kind: 'pdf', marker: '[PDF 2]' })
        ]);

        expect(counters).toEqual({ image: 3, video: 0, audio: 0, pdf: 2, file: 0 });
    });
});

describe('marker removal', () => {
    it('removes only the FIRST occurrence and collapses the spacing it added', () => {
        expect(
            removeDraftAttachmentMarker('A [Image 1] B [Image 1] C', '[Image 1]')
        ).toBe('A B [Image 1] C');
    });
});

describe('batch planning', () => {
    it('rejects a generic document before allocating a marker or reading bytes', () => {
        const counters = createAttachmentCounters();
        const result = planDraftAttachmentBatch({
            files: [
                new File([new Uint8Array([1, 2, 3])], 'notes.docx', {
                    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
                })
            ],
            existing: [],
            text: 'Keep me',
            selection: { start: 7, end: 7 },
            counters,
            sequence: 0
        });

        expect(result).toEqual({
            ok: false,
            message:
                'Sorry, "notes.docx" cannot be attached. Only images, PDF documents, audio, and video files are supported.'
        });
        expect(counters).toEqual({ image: 0, video: 0, audio: 0, pdf: 0, file: 0 });
    });

    it('allocates the next marker and id above a restored draft', () => {
        const counters = createAttachmentCounters();
        const result = planDraftAttachmentBatch({
            files: [new File([new TextEncoder().encode('%PDF-1.7\n')], 'new.pdf', {
                type: 'application/pdf'
            })],
            existing: [draft({ id: 'attachment-7', marker: '[Image 3]', data: undefined })],
            text: 'Old [Image 3]',
            selection: { start: 13, end: 13 },
            counters,
            sequence: 0
        });

        expect(result).toEqual({
            ok: true,
            drafts: [
                {
                    id: 'attachment-8',
                    kind: 'pdf',
                    marker: '[PDF 1]',
                    name: 'new.pdf',
                    mime: 'application/pdf',
                    size: 9
                }
            ],
            text: 'Old [Image 3] [PDF 1]',
            caret: 21,
            nextSequence: 8
        });
    });
});
