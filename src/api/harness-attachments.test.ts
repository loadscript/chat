// R4 — transcript (de)hydration must round-trip user attachments.
//
// `messagesFromTranscript` is what a reload/history read feeds the pane, and
// `transcriptFromMessages` is what a history rewrite PUTs back. The two tests
// below pin the exact shapes: text-only messages stay the old `{role, content}`
// object, and a user turn with attachments carries exactly the seven wire fields
// (never the UI-only preview/reading members).
import { describe, expect, it } from 'vitest';
import type { ChatAttachment, ChatMessage } from './conversation';
import {
    messagesFromTranscript,
    transcriptFromMessages,
    type HarnessTranscriptMessage
} from './harness';

const attachment: ChatAttachment = {
    id: 'attachment-1',
    kind: 'image',
    marker: '[Image 1]',
    name: 'shot.png',
    mime: 'image/png',
    size: 12,
    data: 'iVBORw0KGgoAAAAA'
};

describe('messagesFromTranscript', () => {
    it('keeps a user turn’s attachments in the seven-field view model', () => {
        const messages = messagesFromTranscript([
            { role: 'system', content: 'prompt' },
            {
                role: 'user',
                content: 'Look [Image 1]',
                attachments: [attachment]
            },
            { role: 'assistant', content: 'nice' }
        ] as HarnessTranscriptMessage[]);

        expect(messages).toEqual([
            { role: 'system', content: 'prompt' },
            { role: 'user', content: 'Look [Image 1]', attachments: [attachment] },
            { role: 'assistant', content: 'nice' }
        ]);
    });

    it('drops a malformed attachment record instead of building an unsafe chip', () => {
        const messages = messagesFromTranscript([
            {
                role: 'user',
                content: 'Broken [Image 1]',
                attachments: [
                    attachment,
                    { ...attachment, id: 'bad', data: 42 } as unknown as ChatAttachment
                ]
            }
        ] as HarnessTranscriptMessage[]);

        expect(messages).toEqual([
            { role: 'user', content: 'Broken [Image 1]', attachments: [attachment] }
        ]);
    });
});

describe('transcriptFromMessages', () => {
    it('emits the old text-only shape byte-for-byte', () => {
        const messages: ChatMessage[] = [
            { role: 'system', content: 'prompt' },
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'hi', model: 'vultr/coder' }
        ];

        expect(transcriptFromMessages(messages)).toEqual([
            { role: 'system', content: 'prompt' },
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'hi' }
        ]);
        // No `attachments: undefined` key either: a text-only PUT must be
        // indistinguishable from the pre-R4 document.
        expect(Object.keys(transcriptFromMessages(messages)[1] as object)).toEqual([
            'role',
            'content'
        ]);
    });

    it('round-trips exactly the seven wire fields for a user attachment', () => {
        const messages: ChatMessage[] = [
            {
                role: 'user',
                content: 'Look [Image 1]',
                attachments: [attachment]
            }
        ];

        expect(transcriptFromMessages(messages)).toEqual([
            {
                role: 'user',
                content: 'Look [Image 1]',
                attachments: [
                    {
                        id: 'attachment-1',
                        kind: 'image',
                        marker: '[Image 1]',
                        name: 'shot.png',
                        mime: 'image/png',
                        size: 12,
                        data: 'iVBORw0KGgoAAAAA'
                    }
                ]
            }
        ]);
        const record = transcriptFromMessages(messages)[0]?.attachments?.[0] as object;
        expect(Object.keys(record)).toEqual(['id', 'kind', 'marker', 'name', 'mime', 'size', 'data']);
    });
});
