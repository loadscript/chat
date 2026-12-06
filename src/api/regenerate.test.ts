// Regenerate client tests — the SSE wire contract, not the HTTP plumbing.
//
// Every case installs a route-matched `fetch` double that (a) answers the paged
// transcript read with the harness WIRE page shape, (b) answers the regenerate
// POST with a REAL `ReadableStream` of SSE text, and (c) records every request's
// URL/method/parsed body/signal. A real stream (not a string body) is what makes
// the incremental parser, the chunk-boundary buffering and the abort path
// testable at all: `response.json()` never runs on this route.
//
// The assertions are exact values: the requested URL with encoded ids, the body
// (including the absence of a `model` key), the ordered `onDelta` snapshots, and
// the full settled result. The projected-index tests pin the one mapping this
// module exists to get right — projected chat index -> raw transcript row — with
// a tool row and an empty unflagged assistant row in the raw list, so using the
// raw position instead would target the wrong message.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HarnessTranscriptMessage } from './harness';
import { regenerateHarnessMessage } from './regenerate';

const ROOT = '/v1/harness';

type Call = {
    url: string;
    method: string;
    body: unknown;
    signal: AbortSignal | undefined;
};

const calls: Call[] = [];

const jsonResponse = (status: number, body: unknown): Response =>
    ({
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Error',
        headers: new Headers({ 'Content-Type': 'application/json' }),
        json: async () => body
    }) as Response;

/** The wire `TranscriptMessagePage` envelope the paged read parses. */
const transcriptPage = (items: unknown[], nextCursor: string | null = null) => ({
    items,
    next_cursor: nextCursor,
    revision: 1,
    limit: 100,
    thread_id: 'thread-1',
    agent: 'instruct',
    transcript_state: 'ok' as const,
    total: items.length
});

/** One SSE event per `data:` line, blank-line separated, exactly as the route writes it. */
const sse = (...frames: readonly unknown[]): string =>
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('');

/** A 200 `text/event-stream` response backed by a real stream of encoded chunks. */
const sseResponse = (chunks: readonly string[]): Response => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        }
    });

    return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'Content-Type': 'text/event-stream' }),
        body: stream
    } as Response;
};

/**
 * A stream that delivers `chunk`, then (on the next pull) aborts the caller's
 * controller and errors with the DOM's AbortError. This is the realistic
 * mid-stream cancellation: the first delta has already arrived, so the result
 * must carry the partial text, not an empty string.
 */
const abortingSseResponse = (chunk: string, abort: () => void): Response => {
    const encoder = new TextEncoder();
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (pulls === 0) {
                pulls += 1;
                controller.enqueue(encoder.encode(chunk));

                return;
            }

            abort();
            controller.error(new DOMException('The operation was aborted.', 'AbortError'));
        }
    });

    return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'Content-Type': 'text/event-stream' }),
        body: stream
    } as Response;
};

/** Route-matched fetch double: transcript page(s) + the regenerate POST, nothing else. */
const installFetch = (options: {
    pages?: ReadonlyArray<{ items: unknown[]; next: string | null }>;
    regenerate?: (init: RequestInit | undefined) => Response;
}): void => {
    let pageIndex = 0;

    vi.stubGlobal(
        'fetch',
        vi.fn(async (input: unknown, init?: RequestInit) => {
            const url = String(input);
            const method = (init?.method ?? 'GET').toUpperCase();
            const raw = init?.body;

            calls.push({
                url,
                method,
                body: typeof raw === 'string' ? JSON.parse(raw) : raw ?? null,
                signal: init?.signal ?? undefined
            });

            if (method === 'GET' && url.includes('/transcript/messages')) {
                const pages = options.pages ?? [{ items: [], next: null }];
                const page = pages[pageIndex] ?? { items: [], next: null };
                pageIndex += 1;

                return jsonResponse(200, transcriptPage(page.items, page.next));
            }

            if (method === 'POST' && url.endsWith('/regenerate') && options.regenerate !== undefined) {
                return options.regenerate(init);
            }

            throw new Error(`Unrouted test request: ${method} ${url}`);
        })
    );
};

beforeEach(() => {
    calls.length = 0;
    window.localStorage.clear();
});

afterEach(() => {
    vi.unstubAllGlobals();
});

// A raw transcript whose projected shape differs from its raw positions:
//   raw 0 system      -> projected 0
//   raw 1 user        -> projected 1
//   raw 2 tool        -> DROPPED (projected index 2 is the first answer)
//   raw 3 assistant   -> projected 2
//   raw 4 blank       -> DROPPED (unflagged empty row)
//   raw 5 assistant   -> projected 3
const MIXED_TRANSCRIPT = [
    { role: 'system', content: 'You are a helpful assistant.', messageId: 'msg-system' },
    { role: 'user', content: 'first question', messageId: 'msg-user' },
    {
        role: 'tool',
        content: '{"ok":true}',
        toolCallId: 'call-1',
        name: 'timeNow',
        messageId: 'msg-tool'
    },
    { role: 'assistant', content: 'first answer', messageId: 'msg-assistant-1' },
    { role: 'assistant', content: '', messageId: 'msg-empty' },
    { role: 'assistant', content: 'second answer', messageId: 'msg-assistant-2' }
] as HarnessTranscriptMessage[];

const SINGLE_ANSWER = [
    { role: 'assistant', content: 'the old answer', messageId: 'msg/1' }
] as HarnessTranscriptMessage[];

describe('the regenerate request', () => {
    it('posts the encoded session/thread route with the message id and the selected model', async () => {
        installFetch({
            pages: [{ items: SINGLE_ANSWER, next: null }],
            regenerate: () =>
                sseResponse([sse({ type: 'done', revision: 3, message: { content: 'the new answer' } })])
        });

        const result = await regenerateHarnessMessage({
            sessionId: 'sess/1',
            threadId: 'thread/2',
            messageIndex: 0,
            // The displayed content still matches the mapped row, so the request
            // proceeds; the mismatch case is pinned below.
            expectedContent: 'the old answer',
            model: 'local/other'
        });

        expect(result).toEqual({
            content: 'the new answer',
            aborted: false,
            revision: 3
        });
        // Both ids are encoded as one path segment each; the transcript read uses
        // the same encoding, so the two calls describe the same thread.
        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
            `GET ${ROOT}/sessions/sess%2F1/threads/thread%2F2/transcript/messages?limit=100`,
            `POST ${ROOT}/sessions/sess%2F1/threads/thread%2F2/regenerate`
        ]);
        // The body is the whole request: a message address plus the optional model.
        expect(calls[1].body).toEqual({ message_id: 'msg/1', model: 'local/other' });
    });

    it('omits the model key entirely when no model is selected', async () => {
        installFetch({
            pages: [{ items: SINGLE_ANSWER, next: null }],
            regenerate: () =>
                sseResponse([sse({ type: 'done', revision: 4, message: { content: 'second draft' } })])
        });

        await regenerateHarnessMessage({ sessionId: 'sess-1', threadId: 'thread-1', messageIndex: 0 });

        expect(calls[1].body).toEqual({ message_id: 'msg/1' });
        expect(Object.keys(calls[1].body as object)).toEqual(['message_id']);
    });

    it('follows the paged transcript walk before addressing the message', async () => {
        installFetch({
            pages: [
                { items: SINGLE_ANSWER.slice(0, 0), next: 'c1' },
                { items: SINGLE_ANSWER, next: null }
            ],
            regenerate: () =>
                sseResponse([sse({ type: 'done', revision: 5, message: { content: 'paged' } })])
        });

        const result = await regenerateHarnessMessage({
            sessionId: 'sess-1',
            threadId: 'thread-1',
            messageIndex: 0
        });

        expect(result.content).toBe('paged');
        expect(calls.map((call) => call.url)).toEqual([
            `${ROOT}/sessions/sess-1/threads/thread-1/transcript/messages?limit=100`,
            `${ROOT}/sessions/sess-1/threads/thread-1/transcript/messages?limit=100&cursor=c1`,
            `${ROOT}/sessions/sess-1/threads/thread-1/regenerate`
        ]);
    });
});

describe('the regenerate stream', () => {
    it('accumulates deltas across chunk boundaries and reports every full snapshot to onDelta', async () => {
        const text =
            // A comment/keepalive frame and a bare blank line are tolerated.
            ': keepalive\n\n' +
            sse(
                { type: 'delta', delta: 'Two ' },
                { type: 'delta', delta: 'and two.' },
                { type: 'delta', delta: ' make four.' },
                {
                    type: 'done',
                    revision: 7,
                    message: {
                        content: 'Two and two. make four.',
                        reasoning: 'not part of the answer',
                        model: 'local/basalt',
                        usage: { input: 12, output: 8, total: 20 }
                    }
                }
            );
        // Split the SSE bytes mid-JSON so the line buffer (not luck) has to reassemble them.
        const chunks = [text.slice(0, 37), text.slice(37, 121), text.slice(121)];

        installFetch({
            pages: [{ items: SINGLE_ANSWER, next: null }],
            regenerate: () => sseResponse(chunks)
        });

        const snapshots: string[] = [];
        const result = await regenerateHarnessMessage({
            sessionId: 'sess-1',
            threadId: 'thread-1',
            messageIndex: 0,
            onDelta: (accumulated) => snapshots.push(accumulated)
        });

        expect(snapshots).toEqual(['Two ', 'Two and two.', 'Two and two. make four.']);
        // The done frame is authoritative for content and carries the settled
        // revision/model/usage; reasoning has no field on the result.
        expect(result).toEqual({
            content: 'Two and two. make four.',
            aborted: false,
            revision: 7,
            model: 'local/basalt',
            usage: { input: 12, output: 8, total: 20 }
        });
    });

    it('clears the accumulated text when the stream resets', async () => {
        installFetch({
            pages: [{ items: SINGLE_ANSWER, next: null }],
            regenerate: () =>
                sseResponse([
                    sse(
                        { type: 'delta', delta: 'discarded draft' },
                        { type: 'reset' },
                        { type: 'delta', delta: 'final answer' },
                        { type: 'done', revision: 9, message: { content: 'final answer' } }
                    )
                ])
        });

        const snapshots: string[] = [];
        let resets = 0;

        const result = await regenerateHarnessMessage({
            sessionId: 'sess-1',
            threadId: 'thread-1',
            messageIndex: 0,
            onDelta: (accumulated) => snapshots.push(accumulated),
            onReset: () => {
                resets += 1;
            }
        });

        expect(snapshots).toEqual(['discarded draft', 'final answer']);
        expect(resets).toBe(1);
        expect(result).toEqual({ content: 'final answer', aborted: false, revision: 9 });
    });

    it('throws the server sentence carried by an error frame', async () => {
        installFetch({
            pages: [{ items: SINGLE_ANSWER, next: null }],
            regenerate: () =>
                sseResponse([
                    sse(
                        { type: 'delta', delta: 'partial' },
                        { type: 'error', error: { message: 'The provider refused the request.', code: 'provider' } }
                    )
                ])
        });

        await expect(
            regenerateHarnessMessage({ sessionId: 'sess-1', threadId: 'thread-1', messageIndex: 0 })
        ).rejects.toThrow('The provider refused the request.');
    });

    it('throws a readable server message for a non-OK pre-stream response', async () => {
        installFetch({
            pages: [{ items: SINGLE_ANSWER, next: null }],
            regenerate: () => jsonResponse(409, { error: { message: 'The thread is busy.' } })
        });

        await expect(
            regenerateHarnessMessage({ sessionId: 'sess-1', threadId: 'thread-1', messageIndex: 0 })
        ).rejects.toThrow('The thread is busy.');
    });

    it('returns the partial text with revision 0 when the caller aborts mid-stream', async () => {
        const controller = new AbortController();

        installFetch({
            pages: [{ items: SINGLE_ANSWER, next: null }],
            regenerate: () =>
                abortingSseResponse(
                    `data: ${JSON.stringify({ type: 'delta', delta: 'Par' })}\n\n`,
                    () => controller.abort()
                )
        });

        const snapshots: string[] = [];
        const result = await regenerateHarnessMessage({
            sessionId: 'sess-1',
            threadId: 'thread-1',
            messageIndex: 0,
            signal: controller.signal,
            onDelta: (accumulated) => snapshots.push(accumulated)
        });

        expect(snapshots).toEqual(['Par']);
        expect(result).toEqual({ content: 'Par', aborted: true, revision: 0 });
        // The very signal the caller handed over is the one sent to fetch.
        expect(calls[1].signal).toBe(controller.signal);
    });

    it('throws when the stream closes without done or error', async () => {
        installFetch({
            pages: [{ items: SINGLE_ANSWER, next: null }],
            regenerate: () => sseResponse([sse({ type: 'delta', delta: 'never finished' })])
        });

        await expect(
            regenerateHarnessMessage({ sessionId: 'sess-1', threadId: 'thread-1', messageIndex: 0 })
        ).rejects.toThrow('The regenerate stream ended before it reported done.');
    });
});

describe('the projected-index target', () => {
    it('maps the projected index onto the raw assistant row, skipping a tool row and a blank row', async () => {
        installFetch({
            pages: [{ items: MIXED_TRANSCRIPT, next: null }],
            regenerate: () =>
                sseResponse([sse({ type: 'done', revision: 11, message: { content: 'rewritten' } })])
        });

        await regenerateHarnessMessage({ sessionId: 'sess-1', threadId: 'thread-1', messageIndex: 3 });

        // Projected 3 is the SECOND projected answer, whose raw position is 5;
        // raw position 3 is the first answer and would be the wrong target.
        expect(calls[1].body).toEqual({ message_id: 'msg-assistant-2' });
    });

    it('addresses the first projected assistant row when that is the selected index', async () => {
        installFetch({
            pages: [{ items: MIXED_TRANSCRIPT, next: null }],
            regenerate: () =>
                sseResponse([sse({ type: 'done', revision: 12, message: { content: 'first rewritten' } })])
        });

        await regenerateHarnessMessage({ sessionId: 'sess-1', threadId: 'thread-1', messageIndex: 2 });

        expect(calls[1].body).toEqual({ message_id: 'msg-assistant-1' });
    });

    it('refuses a stale displayed target when the row content changed, before POSTing', async () => {
        installFetch({ pages: [{ items: MIXED_TRANSCRIPT, next: null }] });

        // Projected 2 is 'first answer'. The caller rendered a different row at the
        // same index (another tab changed the transcript), so the mapped message id
        // would rewrite the wrong answer.
        await expect(
            regenerateHarnessMessage({
                sessionId: 'sess-1',
                threadId: 'thread-1',
                messageIndex: 2,
                expectedContent: 'a different old answer'
            })
        ).rejects.toThrow('conversation changed since it was displayed');

        // Only the transcript read happened: the regenerate POST never left.
        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
            `GET ${ROOT}/sessions/sess-1/threads/thread-1/transcript/messages?limit=100`
        ]);
    });

    it('refuses a projected index that is not an assistant row, before sending the regenerate request', async () => {
        installFetch({ pages: [{ items: MIXED_TRANSCRIPT, next: null }] });

        // Projected 1 is the user turn.
        await expect(
            regenerateHarnessMessage({ sessionId: 'sess-1', threadId: 'thread-1', messageIndex: 1 })
        ).rejects.toThrow('is not an assistant message');

        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
            `GET ${ROOT}/sessions/sess-1/threads/thread-1/transcript/messages?limit=100`
        ]);
    });

    it('refuses an assistant row without a message id, before sending the regenerate request', async () => {
        installFetch({
            pages: [
                {
                    items: [{ role: 'assistant', content: 'an unaddressed old answer' }],
                    next: null
                }
            ]
        });

        await expect(
            regenerateHarnessMessage({ sessionId: 'sess-1', threadId: 'thread-1', messageIndex: 0 })
        ).rejects.toThrow('has no message id');

        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
            `GET ${ROOT}/sessions/sess-1/threads/thread-1/transcript/messages?limit=100`
        ]);
    });

    it('refuses an index outside the projected transcript, before sending the regenerate request', async () => {
        installFetch({ pages: [{ items: MIXED_TRANSCRIPT, next: null }] });

        // The mixed transcript projects to four messages, so index 4 is absent.
        await expect(
            regenerateHarnessMessage({ sessionId: 'sess-1', threadId: 'thread-1', messageIndex: 4 })
        ).rejects.toThrow('no transcript message at index 4');

        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
            `GET ${ROOT}/sessions/sess-1/threads/thread-1/transcript/messages?limit=100`
        ]);
    });
});
