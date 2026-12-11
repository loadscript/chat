// The pinned Chat root reaches EVERY transport leg on the LAN 5182 server:
// REST reads, the regenerate SSE request and the WebSocket URL. This file boots a
// fresh module graph on a foreign static page (so the automatic root is the LAN
// default) and drives the real client code against a route-matched fetch double.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CHAT_API_ROOT } from './chat-root';
import type { HarnessStreamHandle } from './harness-stream';

const SESSIONS_URL = `${DEFAULT_CHAT_API_ROOT}/sessions?limit=100`;
const TRANSCRIPT_URL = `${DEFAULT_CHAT_API_ROOT}/sessions/sess-1/threads/thread-1/transcript/messages?limit=100`;
const REGENERATE_URL = `${DEFAULT_CHAT_API_ROOT}/sessions/sess-1/threads/thread-1/regenerate`;
const THREADS_URL = `${DEFAULT_CHAT_API_ROOT}/sessions/sess-1/threads?limit=100`;
const DEFINITION_URL = `${DEFAULT_CHAT_API_ROOT}/sessions/sess-1/definition`;
const TASKS_URL = `${DEFAULT_CHAT_API_ROOT}/sessions/sess-1/tasks`;

type Call = { url: string; method: string; body: unknown };
const calls: Call[] = [];

const jsonResponse = (status: number, body: unknown): Response =>
    ({
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Error',
        headers: new Headers({ 'Content-Type': 'application/json' }),
        json: async () => body
    }) as Response;

// The contract's error envelope, which the harness client flattens to its message.
const errorResponse = (status: number, message: string): Response =>
    jsonResponse(status, { error: { message } });

// One text/event-stream response whose body is the given frames (the production
// decoder reads this shape).
const sseResponse = (frames: readonly string[]): Response => {
    const bytes = frames.map((frame) => new TextEncoder().encode(frame));
    let cursor = 0;

    return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'Content-Type': 'text/event-stream' }),
        body: {
            getReader: () => ({
                read: async (): Promise<{ done: boolean; value?: Uint8Array }> => {
                    if (cursor >= bytes.length) return { done: true };
                    const value = bytes[cursor];
                    cursor += 1;

                    return { done: false, value };
                },
                cancel: async (): Promise<void> => undefined
            })
        }
    } as unknown as Response;
};

const installFetch = (): void => {
    vi.stubGlobal(
        'fetch',
        vi.fn(async (input: unknown, init?: RequestInit) => {
            const url = String(input);
            const method = (init?.method ?? 'GET').toUpperCase();
            const raw = init?.body;

            calls.push({
                url,
                method,
                body: typeof raw === 'string' ? JSON.parse(raw) : raw ?? null
            });

            if (method === 'GET' && url === SESSIONS_URL) {
                return jsonResponse(200, {
                    items: [
                        {
                            id: 'sess-1',
                            title: 'Hello assistant',
                            harness: 'chat',
                            status: 'idle',
                            model: 'test/model',
                            created_at: 1_780_000_000_000,
                            updated_at: 1_780_000_060_000,
                            turn_count: 2,
                            thread_count: 1,
                            revision: 1
                        }
                    ],
                    next_cursor: null,
                    revision: 1,
                    limit: 100
                });
            }

            if (method === 'GET' && url === TRANSCRIPT_URL) {
                return jsonResponse(200, {
                    items: [
                        { role: 'assistant', content: 'the old answer', messageId: 'msg-1' }
                    ],
                    next_cursor: null,
                    revision: 1,
                    limit: 100
                });
            }

            if (method === 'POST' && url === REGENERATE_URL) {
                return sseResponse([
                    `data: ${JSON.stringify({
                        type: 'done',
                        revision: 2,
                        message: { content: 'the new answer' }
                    })}\n\n`
                ]);
            }

            // The provider send handshake: the conversation's thread roster, the
            // frozen definition's entry agent, then the submit this test refuses.
            if (method === 'GET' && url === THREADS_URL) {
                return jsonResponse(200, {
                    items: [
                        {
                            id: 'thread-1',
                            agent: 'instruct',
                            origin: 'host',
                            status: 'idle',
                            sequence: 2,
                            transcript_state: 'ok',
                            message_count: 2,
                            has_transcript: true
                        }
                    ],
                    next_cursor: null,
                    revision: 1,
                    limit: 100
                });
            }

            if (method === 'GET' && url === DEFINITION_URL) {
                return jsonResponse(200, { definition: { entry: 'instruct', agents: ['instruct'] } });
            }

            if (method === 'POST' && url === TASKS_URL) {
                return errorResponse(500, 'The chat server refused the submit.');
            }

            throw new Error(`Unrouted test request: ${method} ${url}`);
        })
    );
};

// Boot the chat client on a static, non-chat page: automatic resolution is the
// LAN 5182 default, then the bootstrap pins it before any request.
const boot = async () => {
    vi.stubGlobal('location', {
        protocol: 'https:',
        hostname: 'static.example.test',
        host: 'static.example.test',
        origin: 'https://static.example.test',
        href: 'https://static.example.test/chat/',
        search: '',
        port: ''
    });

    const harness = await import('@loadscript/harness');
    const chat = await import('./harness');
    const regenerate = await import('./regenerate');
    const provider = await import('../dashboard/services/provider');

    return { harness, chat, regenerate, provider };
};

beforeEach(() => {
    vi.resetModules();
    calls.length = 0;
    window.localStorage.clear();
    installFetch();
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('every Chat transport leg dials the pinned LAN 5182 root', () => {
    it('REST: the session list request is absolute on 5182', async () => {
        const { chat } = await boot();

        const conversations = await chat.listHarnessConversations();

        expect(conversations).toEqual([
            {
                conversationId: 'sess-1',
                title: 'Hello assistant',
                model: 'test/model',
                status: 'complete',
                messageCount: 2,
                createdAt: '2026-05-28T20:26:40.000Z',
                updatedAt: '2026-05-28T20:27:40.000Z'
            }
        ]);
        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
            `GET ${SESSIONS_URL}`
        ]);
    });

    it('regenerate SSE: the transcript read and the POST are absolute on 5182', async () => {
        const { chat, regenerate } = await boot();

        const result = await regenerate.regenerateHarnessMessage({
            sessionId: 'sess-1',
            threadId: 'thread-1',
            messageIndex: 0,
            expectedContent: 'the old answer'
        });

        expect(result).toEqual({
            content: 'the new answer',
            aborted: false,
            revision: 2
        });
        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
            `GET ${TRANSCRIPT_URL}`,
            `POST ${REGENERATE_URL}`
        ]);
        expect(calls[1].body).toEqual({ message_id: 'msg-1' });
        // The provider's stream URL is derived from the same pinned root.
        expect(chat.streamSocketUrl()).toBe(
            'ws://192.168.50.109:5182/v1/harness/stream'
        );
    });

    it('provider send: the socket URL handed to the stream is the pinned 5182 stream', async () => {
        const { provider } = await boot();
        let observedUrl = '';
        const stub: HarnessStreamHandle = {
            connect: () => undefined,
            followTurn: () => undefined,
            requestResync: () => undefined,
            resumeState: () => ({ epoch: null, cursor: null }),
            status: () => 'open',
            textOf: () => '',
            close: () => undefined
        };
        const client = provider.createHarnessProviderClient({
            openStream: (input) => {
                observedUrl = input.socketUrl;

                return stub;
            }
        });

        await expect(
            client.stream({
                // An empty pick skips the model PATCH; the handshake still resolves
                // the thread roster and the entry agent before opening the stream.
                model: '',
                sessionId: 'sess-1',
                messages: [{ role: 'user', content: 'Question' }],
                onDelta: () => undefined
            })
        ).rejects.toThrow('The chat server refused the submit.');

        expect(observedUrl).toBe('ws://192.168.50.109:5182/v1/harness/stream');
    });
});
