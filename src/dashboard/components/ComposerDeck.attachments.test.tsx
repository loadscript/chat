// R4 — the composer's multimodal file path, end to end at the DOM seam.
//
// These cases cover the behaviors the transport/plugin tests cannot see:
// native text paste stays native, a pasted PNG is deduped/read/rendered as a
// thumbnail at the captured selection, a dropped PDF becomes a filename chip, a
// generic document is rejected before it can become a hidden payload, limit and
// malformed-read failures clean themselves up, and a chip removal keeps the
// marker and the bytes synchronized.
//
// File payloads are REAL File/FileReader values: the harness validator checks the
// magic signature and canonical base64, so a fake string would not prove the
// production read path. The PNG is the 12-byte header the harness tests use; the
// PDF is a minimal `%PDF-1.7` document header.
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    CHAT_ATTACHMENTS_STATE,
    CHAT_DRAFT_STATE,
    CHAT_MESSAGE_SEND_COMMAND
} from '../contract';
import { ComposerDeck } from './ComposerDeck';
import {
    makeAttachment,
    renderInHarness,
    renderWithHarness,
    stubViewport,
    type HarnessSeed
} from './test-harness';

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    restoreObjectUrls();
});

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n');

const SEED: HarnessSeed = {
    models: ['vultr/coder'],
    providerCatalog: ['vultr/coder'],
    providerLabels: ['coder (vultr)'],
    model: 'vultr/coder'
};

const pngFile = (name = 'shot.png') => new File([PNG_BYTES], name, { type: 'image/png' });
const pdfFile = (name = 'report.pdf') => new File([PDF_BYTES], name, { type: 'application/pdf' });

// jsdom 29 ships no `URL.createObjectURL`, so the thumbnail path is exercised by
// installing the two methods and asserting the exact created/revoked URLs.
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
const createObjectURL = vi.fn(() => 'blob:chat-attachment-preview');
const revokeObjectURL = vi.fn();

function installObjectUrls(): void {
    Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: createObjectURL
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: revokeObjectURL
    });
}

function restoreObjectUrls(): void {
    Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreate
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: originalRevoke
    });
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
}

const paste = (element: HTMLElement, data: Record<string, unknown>) =>
    fireEvent.paste(element, { clipboardData: data });

const drop = (element: HTMLElement, data: Record<string, unknown>) =>
    fireEvent.drop(element, { dataTransfer: data });

/**
 * A FileReader whose completion the TEST decides (each instance is created by the
 * production read helper, and `finish`/`fail` fire the callbacks it installed).
 * Needed for the two ordering facts a real jsdom FileReader cannot pace: a later
 * success must not erase an earlier file failure (finding 4), and a read that
 * completes after composer unmount must still settle the global draft (finding 5).
 */
class DeferredFileReader {
    static readers: DeferredFileReader[] = [];

    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    error: Error | null = null;
    result: string | null = null;
    file: File | null = null;

    readAsDataURL(file: File): void {
        this.file = file;
        DeferredFileReader.readers.push(this);
    }

    finish(dataUrl: string): void {
        this.result = dataUrl;
        this.onload?.();
    }

    fail(error: Error): void {
        this.error = error;
        this.onerror?.();
    }
}

function installDeferredFileReader(): DeferredFileReader[] {
    DeferredFileReader.readers = [];
    vi.stubGlobal('FileReader', DeferredFileReader);

    return DeferredFileReader.readers;
}

describe('native text interaction is preserved', () => {
    it('does NOT prevent a text-only paste and creates no attachment', () => {
        const view = renderWithHarness(<ComposerDeck />, { ...SEED, draft: 'hello ' });
        const field = screen.getByTestId('composer-input');

        const prevented = paste(field, {
            items: [],
            files: [],
            getData: (type: string) => (type === 'text/plain' ? 'world' : '')
        });

        // `fireEvent` returns false only when preventDefault ran: the browser owns
        // this paste, so the controlled textarea's native edit still happens.
        expect(prevented).toBe(true);
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([]);
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('hello ');
        expect(screen.queryByTestId('composer-attachments')).toBeNull();
        expect(screen.queryByTestId('composer-attachment-status')).toBeNull();
    });

    it('leaves an ordinary text DROP native and only claims file payloads', () => {
        const view = renderWithHarness(<ComposerDeck />, SEED);

        // No `Files` type: dragover/drop are not prevented and no attachment exists.
        expect(
            fireEvent.dragOver(screen.getByTestId('composer'), {
                dataTransfer: { types: ['text/plain'], dropEffect: 'none' }
            })
        ).toBe(true);
        expect(
            drop(screen.getByTestId('composer'), { files: [], types: ['text/plain'] })
        ).toBe(true);
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([]);
    });
});

describe('pasted image files become validated draft attachments', () => {
    it('dedupes Chromium duplicates, inserts at the selection, shows reading then a ready thumbnail, and gates send', async () => {
        installObjectUrls();
        const restoreViewport = stubViewport('desktop');
        try {
            const view = renderWithHarness(<ComposerDeck />, { ...SEED, draft: 'Look here' });
            const field = screen.getByTestId('composer-input') as HTMLTextAreaElement;
            fireEvent.focus(field);
            // The marker must land EXACTLY where the selection was, not at the end.
            field.setSelectionRange(4, 4);

            const itemFile = pngFile('shot.png');
            // Chromium hands the SAME clipboard entry back as two distinct File
            // objects (items[].getAsFile() and files[]); the count is a multiset,
            // so the duplicate representation must collapse to one attachment.
            const filesFile = pngFile('shot.png');
            const prevented = paste(field, {
                items: [{ kind: 'file', getAsFile: () => itemFile }],
                files: [filesFile],
                getData: () => 'ignored clipboard text'
            });

            expect(prevented).toBe(false);
            // Marker and chip appear synchronously (the read is still in flight).
            expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('Look [Image 1] here');
            expect(field.value).toBe('Look [Image 1] here');
            expect(view.read<readonly { marker: string; data?: string }[]>(
                CHAT_ATTACHMENTS_STATE
            )).toEqual([
                {
                    id: 'attachment-1',
                    kind: 'image',
                    marker: '[Image 1]',
                    name: 'shot.png',
                    mime: 'image/png',
                    size: PNG_BYTES.byteLength,
                    previewUrl: 'blob:chat-attachment-preview'
                }
            ]);

            const readingChip = screen.getByTestId('composer-attachments-1');
            expect(readingChip.getAttribute('data-state')).toBe('reading');
            expect(screen.getByTestId('composer-attachments-1-reading').textContent).toBe('reading');
            expect(screen.getByTestId('composer-attachment-status').textContent).toBe(
                'Reading attachments…'
            );
            expect(field.getAttribute('aria-describedby')).toBe('composer-attachment-status');
            const send = screen.getByTestId('send-button') as HTMLButtonElement;
            expect(send.disabled).toBe(true);
            expect(send.getAttribute('aria-label')).toBe(
                'Send message (attachments are still reading)'
            );
            expect(createObjectURL).toHaveBeenCalledTimes(1);

            await waitFor(() => {
                expect(
                    screen.getByTestId('composer-attachments-1').getAttribute('data-state')
                ).toBe('ready');
            });

            const chip = screen.getByTestId('composer-attachments-1');
            expect(chip.getAttribute('data-kind')).toBe('image');
            expect(chip.textContent).toBe('Image[Image 1]shot.pngRemove');
            const thumb = chip.querySelector('img') as HTMLImageElement;
            expect(thumb.src).toBe('blob:chat-attachment-preview');
            expect(thumb.getAttribute('alt')).toBe('');
            // Only ONE attachment was staged despite the two clipboard representations.
            const staged = view.read<readonly { data?: string; size: number; mime: string }[]>(
                CHAT_ATTACHMENTS_STATE
            );
            expect(staged).toHaveLength(1);
            expect(staged[0]?.mime).toBe('image/png');
            expect(staged[0]?.size).toBe(PNG_BYTES.byteLength);
            expect(staged[0]?.data).not.toBeUndefined();
            expect(screen.queryByTestId('composer-attachment-status')).toBeNull();
            expect(screen.getByTestId('send-button').getAttribute('aria-label')).toBe(
                'Send message'
            );
            expect((screen.getByTestId('send-button') as HTMLButtonElement).disabled).toBe(false);

            fireEvent.click(screen.getByTestId('send-button'));
            expect(view.callsOf(CHAT_MESSAGE_SEND_COMMAND)).toEqual([undefined]);
        } finally {
            restoreViewport();
        }
    });

    it('arms Send for an attachment-only draft through the inserted marker', async () => {
        installObjectUrls();
        const restoreViewport = stubViewport('desktop');
        try {
            const view = renderWithHarness(<ComposerDeck />, SEED);
            const field = screen.getByTestId('composer-input') as HTMLTextAreaElement;
            fireEvent.focus(field);

            paste(field, { items: [], files: [pngFile()], getData: () => '' });
            expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('[Image 1]');
            expect((screen.getByTestId('send-button') as HTMLButtonElement).disabled).toBe(true);

            await waitFor(() => {
                expect(
                    screen.getByTestId('composer-attachments-1').getAttribute('data-state')
                ).toBe('ready');
            });
            const send = screen.getByTestId('send-button') as HTMLButtonElement;
            expect(send.disabled).toBe(false);
            fireEvent.click(send);
            expect(view.callsOf(CHAT_MESSAGE_SEND_COMMAND)).toEqual([undefined]);
        } finally {
            restoreViewport();
        }
    });

    it('removes the failed entry AND its marker when the bytes do not match the declared image', async () => {
        const view = renderWithHarness(<ComposerDeck />, { ...SEED, draft: 'Broken ' });
        const field = screen.getByTestId('composer-input');

        // A PNG's name/MIME with a non-PNG body: the shared validator rejects it
        // after the read, which must clean up the chip and the marker it inserted.
        const broken = new File([new TextEncoder().encode('not a png')], 'broken.png', {
            type: 'image/png'
        });
        paste(field, { items: [], files: [broken], getData: () => '' });

        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('Broken [Image 1]');
        await waitFor(() => {
            expect(screen.queryByTestId('composer-attachments-1')).toBeNull();
        });
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([]);
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('Broken');
        expect(screen.getByTestId('composer-attachment-error').textContent).toBe(
            'Could not attach "broken.png": attachments[0].data does not match its declared MIME "image/png" (magic signature mismatch).'
        );
        expect(screen.getByTestId('composer-attachment-error').getAttribute('role')).toBe('alert');
    });
});

describe('dropped PDF documents become filename chips', () => {
    it('accepts a PDF drop, inserts [PDF 1], and renders the filename', async () => {
        const view = renderWithHarness(<ComposerDeck />, { ...SEED, draft: 'Review this' });
        const form = screen.getByTestId('composer');

        const dragOver = fireEvent.dragOver(form, {
            dataTransfer: { types: ['Files'], dropEffect: 'none' }
        });
        expect(dragOver).toBe(false);

        const prevented = drop(form, {
            files: [pdfFile()],
            types: ['Files'],
            getData: () => ''
        });
        expect(prevented).toBe(false);
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('Review this [PDF 1]');

        const chip = screen.getByTestId('composer-attachments-1');
        expect(chip.getAttribute('data-kind')).toBe('pdf');
        expect(chip.textContent).toBe('PDF[PDF 1]report.pdfreadingRemove');
        // PDFs have no thumbnail: the filename chip is the identity, and the kind
        // is printed exactly ONCE (the badge), never duplicated as `PDFPDF`.
        expect(chip.querySelector('img')).toBeNull();
        expect(chip.querySelectorAll('.attachment-chip__badge')).toHaveLength(1);
        expect(chip.querySelectorAll('.attachment-chip__kind')).toHaveLength(0);

        await waitFor(() => {
            expect(chip.getAttribute('data-state')).toBe('ready');
        });
        expect(chip.textContent).toBe('PDF[PDF 1]report.pdfRemove');
        const staged = view.read<readonly { mime: string; data?: string }[]>(
            CHAT_ATTACHMENTS_STATE
        );
        expect(staged).toEqual([
            expect.objectContaining({ mime: 'application/pdf', data: expect.any(String) })
        ]);
    });

    it('rejects an unsupported document with a polite message and no hidden attachment', () => {
        const view = renderWithHarness(<ComposerDeck />, { ...SEED, draft: 'Keep me' });
        const docx = new File([new Uint8Array([1, 2, 3])], 'notes.docx', {
            type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        });

        drop(screen.getByTestId('composer'), {
            files: [docx],
            types: ['Files'],
            getData: () => ''
        });

        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([]);
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('Keep me');
        const error = screen.getByTestId('composer-attachment-error');
        expect(error.textContent).toBe(
            'Sorry, "notes.docx" cannot be attached. Only images, PDF documents, audio, and video files are supported.'
        );
        expect(screen.queryByTestId('composer-attachments-1')).toBeNull();
    });
});

describe('limits, removal and synchronization', () => {
    it('rejects the batch at the harness count limit before inserting a marker', () => {
        const full = [1, 2, 3, 4].map((index) => makeAttachment(`[Image ${index}]`));
        const view = renderWithHarness(<ComposerDeck />, {
            ...SEED,
            draft: 'Already full ',
            attachments: full
        });

        paste(screen.getByTestId('composer-input'), {
            items: [],
            files: [pngFile()],
            getData: () => ''
        });

        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toHaveLength(4);
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('Already full ');
        expect(screen.getByTestId('composer-attachment-error').textContent).toBe(
            'At most 4 files can be attached to one message (4 already attached).'
        );
    });

    it('rejects a per-file oversize before adding a marker', () => {
        const view = renderWithHarness(<ComposerDeck />, { ...SEED, draft: 'Too big ' });
        const oversized = new File([new Uint8Array([1])], 'huge.png', { type: 'image/png' });
        Object.defineProperty(oversized, 'size', { configurable: true, value: 4 * 1024 * 1024 + 1 });

        paste(screen.getByTestId('composer-input'), {
            items: [],
            files: [oversized],
            getData: () => ''
        });

        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([]);
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('Too big ');
        expect(screen.getByTestId('composer-attachment-error').textContent).toBe(
            '"huge.png" is 4 MiB, above the 4 MiB per-file limit.'
        );
    });

    it('removes the chip, its first marker and revokes its preview URL', async () => {
        installObjectUrls();
        const view = renderWithHarness(<ComposerDeck />, { ...SEED, draft: 'Delete this ' });
        paste(screen.getByTestId('composer-input'), {
            items: [],
            files: [pngFile()],
            getData: () => ''
        });
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('Delete this [Image 1]');

        await waitFor(() => {
            expect(screen.getByTestId('composer-attachments-1').getAttribute('data-state')).toBe(
                'ready'
            );
        });
        expect(createObjectURL).toHaveBeenCalledWith(expect.any(File));

        fireEvent.click(screen.getByTestId('composer-attachments-remove-1'));

        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('Delete this');
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([]);
        expect(screen.queryByTestId('composer-attachments-1')).toBeNull();
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:chat-attachment-preview');
    });

    it('prunes the attachment when the user deletes its marker by hand', async () => {
        const view = renderWithHarness(<ComposerDeck />, SEED);
        const field = screen.getByTestId('composer-input');
        paste(field, { items: [], files: [pngFile()], getData: () => '' });
        await waitFor(() => {
            expect(view.read<readonly { data?: string }[]>(CHAT_ATTACHMENTS_STATE)[0]?.data).not.toBeUndefined();
        });

        fireEvent.change(field, { target: { value: 'marker was deleted' } });

        // State is synchronized immediately: the send flow can never see bytes
        // whose marker is gone, even if send is executed programmatically.
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([]);
        expect(screen.queryByTestId('composer-attachments-1')).toBeNull();
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('marker was deleted');
    });

    it('rejects attachment adds in offline mode with an explicit notice', () => {
        const view = renderWithHarness(<ComposerDeck />, { ...SEED, mode: 'offline', draft: '' });

        paste(screen.getByTestId('composer-input'), {
            items: [],
            files: [pngFile()],
            getData: () => ''
        });

        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([]);
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('');
        expect(screen.getByTestId('composer-attachment-error').textContent).toBe(
            'Attachments can only be sent in online mode. Switch to online in Settings, or remove the attachments before sending.'
        );
    });
});

describe('exactly-once marker rule', () => {
    it('blocks Send, keeps the chip and explains a duplicated marker until corrected', () => {
        const attachment = makeAttachment('[Image 1]');
        const view = renderWithHarness(<ComposerDeck />, {
            ...SEED,
            draft: 'Look [Image 1]',
            attachments: [attachment]
        });
        const field = screen.getByTestId('composer-input') as HTMLTextAreaElement;
        fireEvent.focus(field);

        fireEvent.change(field, {
            target: { value: 'Look [Image 1] and [Image 1] again' }
        });

        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe(
            'Look [Image 1] and [Image 1] again'
        );
        // Never silently detach on a duplicate: the record and its chip stay.
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([attachment]);
        expect(screen.getByTestId('composer-attachments-1')).toBeTruthy();
        expect(screen.getByTestId('composer-attachment-error').textContent).toBe(
            'The attachment marker [Image 1] for "shot.png" appears more than once. Each attachment can be referenced exactly once; remove the duplicate marker and try again.'
        );

        // The send control is locally blocked and a form submit cannot dispatch
        // the command: no request can ever carry the ambiguous marker text.
        const send = screen.getByTestId('send-button') as HTMLButtonElement;
        expect(send.disabled).toBe(true);
        fireEvent.click(send);
        fireEvent.submit(screen.getByTestId('composer'));
        expect(view.callsOf(CHAT_MESSAGE_SEND_COMMAND)).toEqual([]);

        // Correcting the duplicate clears that reason and re-arms Send.
        fireEvent.change(field, { target: { value: 'Look [Image 1] again' } });
        expect(screen.queryByTestId('composer-attachment-error')).toBeNull();
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([attachment]);
        expect((screen.getByTestId('send-button') as HTMLButtonElement).disabled).toBe(false);

        // Once the text is unambiguous, deleting the marker still prunes the
        // record as an orphan (the ordinary rule is not weakened by the guard).
        fireEvent.change(field, { target: { value: 'Look again' } });
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([]);
        expect(screen.queryByTestId('composer-attachments-1')).toBeNull();
    });
});

describe('multi-file read completion order', () => {
    it('does not let a later success erase an earlier file failure', async () => {
        const readers = installDeferredFileReader();
        const view = renderWithHarness(<ComposerDeck />, SEED);
        const field = screen.getByTestId('composer-input') as HTMLTextAreaElement;
        fireEvent.focus(field);

        // A(0) is a valid PDF, B(1) a broken image. B completes FIRST (opposite of
        // file order): its failure is reported, then A's success arrives later.
        const broken = new File([new TextEncoder().encode('not a png')], 'broken.png', {
            type: 'image/png'
        });
        paste(field, {
            items: [],
            files: [pdfFile(), broken],
            getData: () => ''
        });
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('[PDF 1] [Image 1]');
        expect(readers).toHaveLength(2);

        await act(async () => {
            readers[1]!.finish('data:image/png;base64,bm90IGEgcG5n');
        });
        // The broken image is gone (marker + chip) and its reason is announced.
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('[PDF 1]');
        expect(screen.getByTestId('composer-attachment-error').textContent).toBe(
            'Could not attach "broken.png": attachments[0].data does not match its declared MIME "image/png" (magic signature mismatch).'
        );

        await act(async () => {
            readers[0]!.finish('data:application/pdf;base64,JVBERi0xLjcK');
        });

        // The later success must NOT clear the still-true failure.
        expect(screen.getByTestId('composer-attachment-error').textContent).toBe(
            'Could not attach "broken.png": attachments[0].data does not match its declared MIME "image/png" (magic signature mismatch).'
        );
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([
            {
                id: 'attachment-1',
                kind: 'pdf',
                marker: '[PDF 1]',
                name: 'report.pdf',
                mime: 'application/pdf',
                size: 9,
                data: 'JVBERi0xLjcK'
            }
        ]);
        const send = screen.getByTestId('send-button') as HTMLButtonElement;
        expect(send.disabled).toBe(false);
    });
});

describe('unmount while reading', () => {
    it('settles the global draft after unmount and a remount can send', async () => {
        installObjectUrls();
        const readers = installDeferredFileReader();
        const view = renderWithHarness(<ComposerDeck />, SEED);
        const field = screen.getByTestId('composer-input');

        paste(field, { items: [], files: [pngFile()], getData: () => '' });
        expect(view.read<string>(CHAT_DRAFT_STATE)).toBe('[Image 1]');
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([
            {
                id: 'attachment-1',
                kind: 'image',
                marker: '[Image 1]',
                name: 'shot.png',
                mime: 'image/png',
                size: PNG_BYTES.byteLength,
                previewUrl: 'blob:chat-attachment-preview'
            }
        ]);
        expect(createObjectURL).toHaveBeenCalledTimes(1);

        view.unmount();

        // The unmount owns the object URL: it revokes it once and strips the
        // reference from live state, so no revoked URL stays in the cell.
        expect(revokeObjectURL).toHaveBeenCalledTimes(1);
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:chat-attachment-preview');
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([
            {
                id: 'attachment-1',
                kind: 'image',
                marker: '[Image 1]',
                name: 'shot.png',
                mime: 'image/png',
                size: PNG_BYTES.byteLength
            }
        ]);

        // The FileReader resolves when NO composer is mounted. It must still
        // settle the global entry (never leave `data === undefined` forever).
        await act(async () => {
            readers[0]!.finish('data:image/png;base64,iVBORw0KGgoAAAAA');
        });
        expect(view.read<readonly unknown[]>(CHAT_ATTACHMENTS_STATE)).toEqual([
            {
                id: 'attachment-1',
                kind: 'image',
                marker: '[Image 1]',
                name: 'shot.png',
                mime: 'image/png',
                size: PNG_BYTES.byteLength,
                data: 'iVBORw0KGgoAAAAA'
            }
        ]);

        // A remount renders the ready entry from the live cell: no preview URL,
        // so the chip falls back to the safe data-URL thumbnail, and Send is armed.
        renderInHarness(view.instance, <ComposerDeck />);
        const chip = screen.getByTestId('composer-attachments-1');
        expect(chip.getAttribute('data-state')).toBe('ready');
        const thumb = chip.querySelector('img') as HTMLImageElement;
        expect(thumb.src).toBe('data:image/png;base64,iVBORw0KGgoAAAAA');

        fireEvent.focus(screen.getByTestId('composer-input'));
        expect((screen.getByTestId('send-button') as HTMLButtonElement).disabled).toBe(false);
        expect(screen.queryByTestId('composer-attachment-status')).toBeNull();
    });
});
