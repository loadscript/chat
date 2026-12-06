// R4 — pending and recorded attachment chips render read-only and safely.
//
// The pending bubble must show the sent records before persistence, and a
// reloaded/history turn must keep the same chips after `messagesFromTranscript`
// rehydrates `ChatMessage.attachments`. A chip is DATA: it has no remove control,
// and a click on it must not open the message editor (the same propagation bug
// T2 fixed for code-copy controls).
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatAttachment } from '../../api';
import { MessageTurn } from './MessageTurn';
import { TranscriptStream } from './TranscriptStream';
import { makeTurn, renderWithHarness } from './test-harness';

afterEach(() => {
    cleanup();
});

const PNG_DATA = 'iVBORw0KGgoAAAAA';
const PDF_DATA = 'JVBERi0xLjcK';

const imageRecord: ChatAttachment = {
    id: 'attachment-image-1',
    kind: 'image',
    marker: '[Image 1]',
    name: 'shot.png',
    mime: 'image/png',
    size: 12,
    data: PNG_DATA
};

const pdfRecord: ChatAttachment = {
    id: 'attachment-pdf-1',
    kind: 'pdf',
    marker: '[PDF 1]',
    name: 'report.pdf',
    mime: 'application/pdf',
    size: 9,
    data: PDF_DATA
};

describe('pending user attachments', () => {
    it('render as read-only chips with a safe image thumbnail and a filename chip', () => {
        renderWithHarness(<TranscriptStream />, {
            pending: {
                text: 'Look [Image 1] and [PDF 1]',
                at: 1,
                attachments: [imageRecord, pdfRecord]
            },
            turns: []
        });

        const strip = screen.getByTestId('pending-attachments');
        expect(strip.tagName).toBe('UL');
        expect(screen.getByTestId('pending-user-message').textContent).toBe(
            'Look [Image 1] and [PDF 1]'
        );
        expect(screen.getByTestId('pending-attachments-1').getAttribute('data-kind')).toBe('image');
        expect(screen.getByTestId('pending-attachments-1').textContent).toBe(
            'Image[Image 1]shot.png'
        );
        const thumb = screen.getByTestId('pending-attachments-1').querySelector('img') as HTMLImageElement;
        expect(thumb.src).toBe(`data:image/png;base64,${PNG_DATA}`);
        expect(thumb.getAttribute('alt')).toBe('');

        expect(screen.getByTestId('pending-attachments-2').getAttribute('data-kind')).toBe('pdf');
        // ONE kind label (the badge), then marker and filename: no `PDFPDF`.
        expect(screen.getByTestId('pending-attachments-2').textContent).toBe(
            'PDF[PDF 1]report.pdf'
        );
        expect(
            screen.getByTestId('pending-attachments-2').querySelectorAll('.attachment-chip__kind')
        ).toHaveLength(0);
        expect(screen.getByTestId('pending-attachments-2').querySelector('img')).toBeNull();

        // Read-only: no remove buttons anywhere in either strip variant.
        expect(strip.querySelectorAll('button')).toHaveLength(0);
        expect(screen.queryByTestId('pending-attachments-remove-1')).toBeNull();
    });
});

describe('recorded user attachments', () => {
    const recordedTurn = makeTurn(0, 'user', 'Uploaded [Image 1] and [PDF 1]', {
        message: {
            role: 'user',
            content: 'Uploaded [Image 1] and [PDF 1]',
            attachments: [imageRecord, pdfRecord]
        }
    });

    it('render chips/thumbnails after reload/history reads, with no remove control', () => {
        renderWithHarness(<MessageTurn turn={recordedTurn} labelFor={(id) => id} />, {
            turns: [recordedTurn],
            transcript: [recordedTurn.message]
        });

        const strip = screen.getByTestId('message-attachments-0');
        expect(screen.getByTestId('message-attachments-0-1').textContent).toBe(
            'Image[Image 1]shot.png'
        );
        expect(screen.getByTestId('message-attachments-0-1').querySelector('img')?.getAttribute('src')).toBe(
            `data:image/png;base64,${PNG_DATA}`
        );
        expect(screen.getByTestId('message-attachments-0-2').textContent).toBe(
            'PDF[PDF 1]report.pdf'
        );
        expect(strip.querySelectorAll('button')).toHaveLength(0);
    });

    it('a click on a chip never opens the message editor', () => {
        const onEditStart = vi.fn();
        renderWithHarness(
            <MessageTurn turn={recordedTurn} labelFor={(id) => id} onEditStart={onEditStart} />,
            {
                turns: [recordedTurn],
                transcript: [recordedTurn.message]
            }
        );

        fireEvent.click(screen.getByTestId('message-attachments-0-1'));
        expect(onEditStart).not.toHaveBeenCalled();
        // The bubble itself remains the edit affordance, so the guard above is
        // specifically the chip strip's stopPropagation, not a disabled row.
        const content = screen.getByTestId('message-content-0');
        expect(content.getAttribute('data-editable')).toBe('true');
        fireEvent.click(content);
        expect(onEditStart).toHaveBeenCalledTimes(1);
    });
});
