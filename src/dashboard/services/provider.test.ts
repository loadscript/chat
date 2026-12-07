// Deterministic tests for the provider SERVICE facade
// (src/dashboard/services/provider.ts). The facade must delegate: every request
// assertion below pins the EXACT url/method/body the existing api/provider.ts
// client issues (SSE parsing, `[DONE]`, usage opt-in and mid-stream error
// frames all stay there), while the facade adds catalog projection (dedupe +
// stripped-name sorting + aligned "base (provider)" labels) and abort semantics
// (a cancelled stream resolves `aborted: true` with the partial text instead of
// throwing). Success streams use a real ReadableStream Response, exactly like
// src/api/provider.test.ts:19-28; the cancelled streams use a scripted reader so
// the abort reason is deterministic instead of engine-dependent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarnessProviderClient, createProviderClient } from './provider';
import { installHarness, recordFixture, TEST_HARNESS_ROOT } from '../plugins/harness';
import type { HarnessStreamHandle, StreamSocket } from '../../api/harness-stream';

const BASE_URL = 'http://test.local/providers/private/v1';

// JSON-envelope Response substitute for the catalog and pre-stream errors.
const response = (status: number, body: unknown) =>
    ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body
    }) as Response;

// Real streaming Response over a ReadableStream (one SSE frame per chunk).
const sseResponse = (chunks: string[]) => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        }
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
};

// Scripted streaming Response: hands out `frames`, then either throws `error`
// (running `onError` first, so the test can flip the caller's AbortController
// at the exact moment the engine cancels) or reports the end of the stream.
const scriptedResponse = (frames: string[], onError?: () => void, error?: Error) => {
    const encoder = new TextEncoder();
    let index = 0;
    return {
        ok: true,
        status: 200,
        body: {
            getReader: () => ({
                read: async () => {
                    if (index < frames.length) {
                        const value = encoder.encode(frames[index]);
                        index += 1;
                        return { done: false, value };
                    }
                    if (error) {
                        onError?.();
                        throw error;
                    }
                    return { done: true, value: undefined };
                },
                cancel: async () => undefined
            })
        }
    } as unknown as Response;
};

const question = [{ role: 'user' as const, content: 'Question' }];

// The abort-shaped rejection every engine produces for a cancelled fetch.
const abortError = (): Error => new DOMException('This operation was aborted.', 'AbortError');

describe('provider service — catalog', () => {
    beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
    afterEach(() => vi.unstubAllGlobals());

    it('dedupes ids, sorts by the stripped model name, and aligns labels 1:1', async () => {
        // Deliberately unsorted, with a duplicate gateway row, a blank id and a
        // non-string id: the two colliding gateways must BOTH survive (the
        // provider routes by full id) and keep their response order inside the
        // tie, since Array#sort is stable.
        (fetch as any).mockResolvedValue(response(200, {
            object: 'list',
            data: [
                { id: 'vultr/glm-5.3-flash', object: 'model' },
                { id: 'modal/glm-5.3-flash', object: 'model' },
                { id: 'localhost/coder', object: 'model' },
                { id: 'explore', object: 'model' },
                { id: 'vultr/glm-5.3-flash', object: 'model' },
                { id: '' },
                { id: null }
            ]
        }));

        const client = createProviderClient(`${BASE_URL}/`);
        expect(await client.catalog()).toEqual([
            'localhost/coder',
            'explore',
            'vultr/glm-5.3-flash',
            'modal/glm-5.3-flash'
        ]);
        // Values stay the full routing ids; only labels are shortened, and the
        // provider prefix is part of EVERY labelled row.
        expect(await client.labels()).toEqual([
            'coder (localhost)',
            'explore',
            'glm-5.3-flash (vultr)',
            'glm-5.3-flash (modal)'
        ]);
        expect(fetch).toHaveBeenNthCalledWith(1, `${BASE_URL}/models`, { method: 'GET' });
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('rejects a catalog failure with the provider message unchanged', async () => {
        (fetch as any).mockResolvedValueOnce(response(500, { error: 'provider registry unavailable' }));

        await expect(createProviderClient(BASE_URL).catalog()).rejects.toThrow('provider registry unavailable');
    });

    it('never issues a request while the base url is blank', async () => {
        const client = createProviderClient('   ');

        await expect(client.catalog()).rejects.toThrow(/no request is sent while the base is blank/);
        await expect(client.stream({ model: 'x', messages: question, onDelta: () => undefined }))
            .rejects.toThrow(/no request is sent while the base is blank/);
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe('provider service — streaming', () => {
    beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
    afterEach(() => vi.unstubAllGlobals());

    it('forwards accumulated deltas, resolves at [DONE] with usage, and reports no abort', async () => {
        (fetch as any).mockResolvedValueOnce(sseResponse([
            'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Provider"}}]}\n',
            '\ndata: {"choices":[{"index":0,"delta":{"content":" answer"}}]}\n\n',
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}\n\n',
            'data: [DONE]\n\n'
        ]));

        const deltas: string[] = [];
        const result = await createProviderClient(BASE_URL).stream({
            model: 'openai/gpt-5.6-sol',
            messages: question,
            onDelta: (accumulated) => deltas.push(accumulated)
        });

        // The facade adds `aborted` to the api result and nothing else.
        expect(result).toEqual({
            content: 'Provider answer',
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
            aborted: false
        });
        expect(deltas).toEqual(['Provider', 'Provider answer']);
        // An omitted signal must not change the request-init shape at all.
        expect(fetch).toHaveBeenCalledWith(`${BASE_URL}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'openai/gpt-5.6-sol',
                stream: true,
                stream_options: { include_usage: true },
                messages: question
            })
        });
    });

    it('resolves without a usage key when the provider reports none', async () => {
        (fetch as any).mockResolvedValueOnce(sseResponse([
            'data: {"choices":[{"index":0,"delta":{"content":"Bare answer"}}]}\n\n',
            'data: [DONE]\n\n'
        ]));

        const result = await createProviderClient(BASE_URL).stream({
            model: 'qwen/makora-pro',
            messages: question,
            onDelta: () => undefined
        });

        expect(result).toEqual({ content: 'Bare answer', aborted: false });
        expect('usage' in result).toBe(false);
    });

    it('passes the caller signal through to fetch', async () => {
        const controller = new AbortController();
        (fetch as any).mockResolvedValueOnce(sseResponse([
            'data: {"choices":[{"index":0,"delta":{"content":"Answer"}}]}\n\n',
            'data: [DONE]\n\n'
        ]));

        const result = await createProviderClient(BASE_URL).stream({
            model: 'openai/gpt-5.6-sol',
            messages: question,
            signal: controller.signal,
            onDelta: () => undefined
        });

        expect(result).toEqual({ content: 'Answer', aborted: false });
        const [, init] = (fetch as any).mock.calls[0];
        expect(init.signal).toBe(controller.signal);
    });

    it('rejects with the provider message for a mid-stream error frame', async () => {
        (fetch as any).mockResolvedValueOnce(sseResponse([
            'data: {"choices":[{"index":0,"delta":{"content":"Partial"}}]}\n\n',
            'data: {"error":{"message":"Upstream stream terminated","type":"stream_error"}}\n\n'
        ]));

        const deltas: string[] = [];
        await expect(
            createProviderClient(BASE_URL).stream({
                model: 'openai/gpt-5.6-sol',
                messages: question,
                onDelta: (accumulated) => deltas.push(accumulated)
            })
        ).rejects.toThrow('Upstream stream terminated');
        // The partial delta reached the caller before the rejection, and an
        // un-aborted signal means the failure is not reported as an abort.
        expect(deltas).toEqual(['Partial']);
    });

    it('rejects with the provider message when a request fails before streaming', async () => {
        (fetch as any).mockResolvedValueOnce(response(404, { error: "Model 'missing' not found" }));

        await expect(
            createProviderClient(BASE_URL).stream({ model: 'missing', messages: question, onDelta: () => undefined })
        ).rejects.toThrow("Model 'missing' not found");
    });

    it('rejects a completed stream that carried no text', async () => {
        (fetch as any).mockResolvedValueOnce(sseResponse([
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n'
        ]));

        await expect(
            createProviderClient(BASE_URL).stream({ model: 'openai/gpt-5.6-sol', messages: question, onDelta: () => undefined })
        ).rejects.toThrow('Provider chat completion returned no text content');
    });

    it('resolves the partial text as aborted when the stream is cancelled', async () => {
        const controller = new AbortController();
        (fetch as any).mockResolvedValueOnce(scriptedResponse(
            ['data: {"choices":[{"index":0,"delta":{"content":"Partial"}}]}\n\n'],
            () => controller.abort(),
            abortError()
        ));

        const deltas: string[] = [];
        const result = await createProviderClient(BASE_URL).stream({
            model: 'openai/gpt-5.6-sol',
            messages: question,
            signal: controller.signal,
            onDelta: (accumulated) => deltas.push(accumulated)
        });

        // Abort is a normal outcome: the text the user watched arrive is kept.
        expect(result).toEqual({ content: 'Partial', aborted: true });
        expect(deltas).toEqual(['Partial']);
    });

    it('treats a cancelled read as an abort even when the reason is not an AbortError', async () => {
        // The signal is authoritative: some stacks reject a cancelled body with
        // a plain socket error, and the caller's intent is still an abort.
        const controller = new AbortController();
        (fetch as any).mockResolvedValueOnce(scriptedResponse(
            ['data: {"choices":[{"index":0,"delta":{"content":"Partial"}}]}\n\n'],
            () => controller.abort(),
            new Error('socket hang up')
        ));

        expect(await createProviderClient(BASE_URL).stream({
            model: 'openai/gpt-5.6-sol',
            messages: question,
            signal: controller.signal,
            onDelta: () => undefined
        })).toEqual({ content: 'Partial', aborted: true });
    });

    it('never issues a request for an already-cancelled signal', async () => {
        const controller = new AbortController();
        controller.abort();

        expect(await createProviderClient(BASE_URL).stream({
            model: 'openai/gpt-5.6-sol',
            messages: question,
            signal: controller.signal,
            onDelta: () => undefined
        })).toEqual({ content: '', aborted: true });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('maps an abort-shaped rejection to aborted even without an observable signal', async () => {
        // The fetch was cancelled by the signal the api client handed it, so the
        // AbortError reason alone is enough to report the cancellation.
        (fetch as any).mockResolvedValueOnce(scriptedResponse([], undefined, abortError()));

        expect(await createProviderClient(BASE_URL).stream({
            model: 'openai/gpt-5.6-sol',
            messages: question,
            onDelta: () => undefined
        })).toEqual({ content: '', aborted: true });
    });

    it('rethrows a non-abort stream failure when nothing was cancelled', async () => {
        (fetch as any).mockResolvedValueOnce(scriptedResponse(
            ['data: {"choices":[{"index":0,"delta":{"content":"Partial"}}]}\n\n'],
            undefined,
            new Error('upstream connection reset')
        ));

        await expect(
            createProviderClient(BASE_URL).stream({ model: 'openai/gpt-5.6-sol', messages: question, onDelta: () => undefined })
        ).rejects.toThrow('upstream connection reset');
    });

    it('normalizes a non-Error rejection into a readable message', async () => {
        (fetch as any).mockRejectedValueOnce('provider offline');

        await expect(
            createProviderClient(BASE_URL).stream({ model: 'openai/gpt-5.6-sol', messages: question, onDelta: () => undefined })
        ).rejects.toThrow('provider offline');
    });
});

describe('provider service — online streaming (R4)', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    // One canonical display of the entry agent's single text node. `revision` is the
    // `turn_display` counter the stream compares its subscription baseline against.
    const displayOf = (turnId: string, text: string, revision: number) => ({
        display: {
            turnId,
            revision,
            sections: [
                {
                    id: 'sec-1',
                    rank: 'A',
                    agent: 'instruct',
                    agentLabel: 'Instruct',
                    state: 'running',
                    nodes: [{ id: 'node-1', kind: 'text', text }]
                }
            ]
        }
    });

    it('streams the recovered prefix and later appends BEFORE the send settles', async () => {
        const turnId = 'turn-1';
        const transport = installHarness({
            records: [recordFixture('conv-race', { messages: [] })],
            reply: 'Hello there',
            turnDelivery: 'manual',
            // The server publishes the opening of the answer while the submit response
            // is still in flight: the client provably has no turn scope yet, so these
            // bytes exist ONLY in the canonical display for a fresh follow.
            opsOnSubmit: () => [
                { op: 'section:open', turnId, section: { id: 'sec-1', rank: 'A', agent: 'instruct' } },
                { op: 'node:insert', turnId, sectionId: 'sec-1', node: { id: 'node-1', kind: 'text', text: '' } },
                { op: 'node:append', turnId, sectionId: 'sec-1', nodeId: 'node-1', delta: 'Hello ' }
            ],
            display: ({ turnId: read }) => (read === turnId ? displayOf(turnId, 'Hello ', 3) : undefined)
        });
        const client = createHarnessProviderClient({ socketFactory: transport.socketFactory });
        const deltas: string[] = [];
        let settled = false;
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-race',
            messages: [{ role: 'user', content: 'Question' }],
            onDelta: (text) => deltas.push(text)
        });

        void pending.then(() => {
            settled = true;
        });

        // The follow seeded the canonical prefix: the surface paints 'Hello ' without
        // ever receiving a delta frame, and the send is still open.
        await vi.waitFor(() => {
            expect(deltas).toEqual(['Hello ']);
        });
        expect(settled).toBe(false);

        // A REAL post-seed append: it lands on the seeded node id, so the answer
        // continues instead of duplicating the prefix.
        transport.publishOps({
            sessionId: 'conv-race',
            turnId,
            ops: [{ op: 'node:append', turnId, sectionId: 'sec-1', nodeId: 'node-1', delta: 'there' }]
        });

        await vi.waitFor(() => {
            expect(deltas).toEqual(['Hello ', 'Hello there']);
        });
        expect(settled).toBe(false);

        transport.settleTurn({ sessionId: 'conv-race', turnId });

        expect(await pending).toEqual({
            content: 'Hello there',
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            aborted: false
        });
        // ONE canonical recovery for one new turn: the follow's seed is not repeated by
        // the socket's opening pass (the T4 integration regression).
        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-race/turns/turn-1/display`)).toHaveLength(1);
    });

    it('never adopts a sibling turn row or its text before the receipt', async () => {
        const transport = installHarness({
            records: [recordFixture('conv-sibling', { messages: [] })],
            // The default socket double is unused: the observation is a stub so the
            // test can publish frames at exact provider moments.
            turnDelivery: 'manual'
        });

        let follow: (turnId: string) => void = () => undefined;
        let resyncs = 0;
        let events: any;
        const stub: HarnessStreamHandle = {
            connect: () => undefined,
            followTurn: (turn: string) => follow(turn),
            requestResync: () => {
                resyncs += 1;
            },
            resumeState: () => ({ epoch: null, cursor: null }),
            status: () => 'open',
            textOf: () => '',
            close: () => undefined
        };
        const client = createHarnessProviderClient({
            socketFactory: transport.socketFactory,
            openStream: (input) => {
                events = input.events;
                // These arrive BEFORE the submit receipt exists. The sibling row is
                // terminal: the pre-R4 code adopted it and settled the wrong request.
                events.onTurn({ id: 'turn-9', index: 1, status: 'done', updatedAt: 1 });
                events.onText('SIBLING PROSE', 'turn-9');

                return stub;
            }
        });
        const deltas: string[] = [];
        let settled = false;
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-sibling',
            messages: [{ role: 'user', content: 'Question' }],
            onDelta: (text) => deltas.push(text)
        });

        void pending.then(() => {
            settled = true;
        });

        await vi.waitFor(() => {
            expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-sibling/tasks`)).toHaveLength(1);
        });

        // The sibling's terminal row did not end this request, and its prose never
        // reached the caller.
        expect(settled).toBe(false);
        expect(deltas).toEqual([]);

        // `followTurn` owns the seed now (the provider must not fire a duplicate
        // requestResync on top of it).
        expect(resyncs).toBe(0);

        events.onTurn({ id: 'turn-1', index: 1, status: 'running', updatedAt: 2 });
        events.onText('Hello ', 'turn-1');
        events.onTurn({
            id: 'turn-1',
            index: 1,
            status: 'done',
            updatedAt: 3,
            usage: { input: 7, output: 3, total: 10 }
        });

        expect(await pending).toEqual({
            content: 'Hello ',
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
            aborted: false
        });
        expect(deltas).toEqual(['Hello ']);
    });

    it('replays a dropped frame from the retained window instead of wiping the answer', async () => {
        const turnId = 'turn-1';
        const transport = installHarness({
            records: [recordFixture('conv-gap', { messages: [] })],
            reply: 'Hello there',
            turnDelivery: 'manual'
        });
        const client = createHarnessProviderClient({ socketFactory: transport.socketFactory });
        const deltas: string[] = [];
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-gap',
            messages: [{ role: 'user', content: 'Question' }],
            onDelta: (text) => deltas.push(text)
        });

        await vi.waitFor(() => {
            expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-gap/tasks`)).toHaveLength(1);
        });

        transport.publishOps({
            sessionId: 'conv-gap',
            turnId,
            ops: [
                { op: 'section:open', turnId, section: { id: 'sec-1', rank: 'A', agent: 'instruct' } },
                { op: 'node:insert', turnId, sectionId: 'sec-1', node: { id: 'node-1', kind: 'text', text: '' } }
            ]
        });
        // A real lost frame: the op is RECORDED by the server but never reaches the
        // client, so the next frame's sequence jumps.
        transport.publishOps({
            sessionId: 'conv-gap',
            turnId,
            ops: [{ op: 'node:append', turnId, sectionId: 'sec-1', nodeId: 'node-1', delta: 'Hello ' }],
            drop: true
        });
        transport.publishOps({
            sessionId: 'conv-gap',
            turnId,
            ops: [{ op: 'node:append', turnId, sectionId: 'sec-1', nodeId: 'node-1', delta: 'there' }]
        });

        // The gap resubscribed from its cursor and the RETAINED window replayed the
        // lost 'Hello ': the answer is whole, and it was never restarted from empty.
        await vi.waitFor(() => {
            expect(deltas).toEqual(['Hello ', 'Hello there']);
        });

        transport.settleTurn({ sessionId: 'conv-gap', turnId });

        expect(await pending).toEqual({
            content: 'Hello there',
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            aborted: false
        });
    });

    it('falls back to the canonical display when the receipt is already terminal', async () => {
        const transport = installHarness({
            records: [recordFixture('conv-done', { messages: [] })],
            turnDelivery: 'manual',
            receiptStatus: 'done',
            display: ({ turnId }) => (turnId === 'turn-1' ? displayOf('turn-1', 'Committed answer', 1) : undefined)
        });
        const client = createHarnessProviderClient({ socketFactory: transport.socketFactory });
        const deltas: string[] = [];

        const result = await client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-done',
            messages: [{ role: 'user', content: 'Question' }],
            onDelta: (text) => deltas.push(text)
        });

        // No terminal frame will ever arrive (the receipt states it already ended), so
        // the canonical display is the answer — painted exactly once.
        expect(result).toEqual({ content: 'Committed answer', aborted: false });
        expect(deltas).toEqual(['Committed answer']);
    });
});

describe('provider service — online last-user selection', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('skips excluded and blank trailing user rows and submits the real input', async () => {
        const transport = installHarness({
            records: [recordFixture('conv-last-user', {
                messages: [
                    { role: 'user', content: 'real question' },
                    { role: 'assistant', content: 'prior answer' }
                ]
            })]
        });
        const client = createHarnessProviderClient({ socketFactory: transport.socketFactory });

        const result = await client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-last-user',
            messages: [
                { role: 'user', content: 'real question' },
                { role: 'assistant', content: 'prior answer' },
                // The transcript `+` placeholder and a blank safety-net row both
                // trail the real user input; neither is a turn the model answers.
                { role: 'user', content: '', included: false },
                { role: 'assistant', content: '   ', included: false },
                { role: 'user', content: ' \n ' }
            ],
            onDelta: () => undefined
        });

        // The real turn is submitted — not an empty/excluded trailing row.
        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-last-user/tasks`)).toEqual([
            {
                url: `${TEST_HARNESS_ROOT}/sessions/conv-last-user/tasks`,
                method: 'POST',
                body: { input: 'real question', thread_id: 'thread-1' }
            }
        ]);
        expect(result).toEqual({
            content: 'Hello user',
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            aborted: false
        });
    });
});

// B2/B3: the ONLINE cancellation lifecycle. Each test drives a real abort signal
// against a real harness double (gated requests, the fake socket), so the phase
// machine in services/provider.ts is exercised, not mocked. Session ids are unique
// per test because api/harness.ts caches the entry agent per session.
describe('provider service — online cancellation and terminal failure (B2/B3)', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    // A promise a test releases on purpose: the request stays genuinely in flight
    // until `release()` runs.
    const gate = () => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });

        return { held, release };
    };

    // Let every queued microtask/macrotask of a released request run before the
    // "nothing else happened" assertions.
    const settleTurnstile = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    it('never submits when Stop lands during the pre-submit model PATCH', async () => {
        const { held, release } = gate();
        let patched: Record<string, unknown> | undefined;
        const transport = installHarness({
            records: [recordFixture('conv-abort-model', { messages: [] })],
            modelPatchGate: ({ body }) => {
                patched = body;

                return held;
            }
        });
        const client = createHarnessProviderClient({ socketFactory: transport.socketFactory });
        const controller = new AbortController();
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-abort-model',
            messages: [{ role: 'user', content: 'Question' }],
            signal: controller.signal,
            onDelta: () => undefined
        });

        await vi.waitFor(() => {
            expect(patched).toEqual({ agent_models: { instruct: 'alpha/flash' } });
        });

        controller.abort();

        // The caller is settled immediately, before the PATCH answers.
        expect(await pending).toEqual({ content: '', aborted: true });

        release();
        await settleTurnstile();

        // The continuation woke after the gate opened, saw the request settled, and
        // returned: no observation was opened and no turn was submitted.
        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-abort-model/tasks`)).toEqual([]);
        expect(transport.connections()).toBe(0);
        expect(transport.clientFrames()).toEqual([]);
    });

    it('never submits when Stop lands during the thread-roster await', async () => {
        const { held, release } = gate();
        let readRoster = false;
        const transport = installHarness({
            records: [recordFixture('conv-abort-threads', { model: 'alpha/flash', messages: [] })],
            threadsGate: () => {
                readRoster = true;

                return held;
            }
        });
        const client = createHarnessProviderClient({ socketFactory: transport.socketFactory });
        const controller = new AbortController();
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-abort-threads',
            messages: [{ role: 'user', content: 'Question' }],
            signal: controller.signal,
            onDelta: () => undefined
        });

        await vi.waitFor(() => {
            expect(readRoster).toBe(true);
        });

        controller.abort();
        expect(await pending).toEqual({ content: '', aborted: true });

        release();
        await settleTurnstile();

        // The definition read already happened inside the model PATCH above, so
        // the proof that the continuation stopped is that no socket/submit
        // followed the cancelled roster read.
        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-abort-threads/tasks`)).toEqual([]);
        expect(transport.connections()).toBe(0);
    });

    it('never submits when Stop lands during the entry-agent definition await', async () => {
        const { held, release } = gate();
        let readDefinition = false;
        const transport = installHarness({
            records: [
                recordFixture('conv-abort-definition', {
                    model: 'alpha/flash',
                    messages: [{ role: 'user', content: 'Earlier question' }]
                })
            ],
            definitionGate: () => {
                readDefinition = true;

                return held;
            }
        });
        const client = createHarnessProviderClient({ socketFactory: transport.socketFactory });
        const controller = new AbortController();
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-abort-definition',
            messages: [{ role: 'user', content: 'Question' }],
            signal: controller.signal,
            onDelta: () => undefined
        });

        await vi.waitFor(() => {
            expect(readDefinition).toBe(true);
        });

        controller.abort();
        expect(await pending).toEqual({ content: '', aborted: true });

        release();
        await settleTurnstile();

        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-abort-definition/tasks`)).toEqual([]);
        expect(transport.connections()).toBe(0);
    });

    it('closes a just-opened observation when Stop lands before the submit', async () => {
        const transport = installHarness({
            records: [recordFixture('conv-abort-open', { model: 'alpha/flash', messages: [] })]
        });
        const controller = new AbortController();
        const closedWith: string[] = [];
        let followed = 0;
        const stub: HarnessStreamHandle = {
            connect: () => undefined,
            followTurn: () => {
                followed += 1;
            },
            requestResync: () => undefined,
            resumeState: () => ({ epoch: null, cursor: null }),
            status: () => 'open',
            textOf: () => '',
            close: (reason?: string) => {
                closedWith.push(reason ?? '');
            }
        };
        const client = createHarnessProviderClient({
            socketFactory: transport.socketFactory,
            openStream: () => {
                // Stop arrives at the exact instant the observation exists but the
                // submit has not been issued.
                controller.abort();

                return stub;
            }
        });
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-abort-open',
            messages: [{ role: 'user', content: 'Question' }],
            signal: controller.signal,
            onDelta: () => undefined
        });

        expect(await pending).toEqual({ content: '', aborted: true });
        expect(closedWith).toEqual(['request cancelled']);
        expect(followed).toBe(0);

        await settleTurnstile();

        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-abort-open/tasks`)).toEqual([]);
        expect(transport.connections()).toBe(0);
    });

    it('cancels exactly the in-flight turn once its receipt names it, and never follows it', async () => {
        const { held, release } = gate();
        let submitReached = false;
        const sockets: StreamSocket[] = [];
        const transport = installHarness({
            records: [
                recordFixture('conv-abort-submit', {
                    model: 'alpha/flash',
                    messages: [{ role: 'user', content: 'Earlier question' }]
                })
            ],
            turnDelivery: 'manual',
            receiptStatus: 'running',
            submitGate: () => {
                submitReached = true;

                return held;
            }
        });
        const client = createHarnessProviderClient({
            socketFactory: (url, protocol) => {
                const socket = transport.socketFactory(url, protocol);

                sockets.push(socket);

                return socket;
            }
        });
        const controller = new AbortController();
        let settled = false;
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-abort-submit',
            messages: [{ role: 'user', content: 'Question' }],
            signal: controller.signal,
            onDelta: () => undefined
        });

        void pending.then(
            () => {
                settled = true;
            },
            () => {
                settled = true;
            }
        );

        await vi.waitFor(() => {
            expect(submitReached).toBe(true);
        });
        // The observation socket is genuinely open (its session subscribe went
        // out), so the later `bye` assertion is not a race.
        await vi.waitFor(() => {
            expect(transport.clientFrames().some((frame) => frame.type === 'subscribe')).toBe(true);
        });

        controller.abort();
        // The submit response is still held: the provider must NOT resolve yet,
        // because the receipt is the only identity that can cancel the run.
        await settleTurnstile();
        expect(settled).toBe(false);

        release();

        expect(await pending).toEqual({ content: '', aborted: true });

        // The receipt said `running`, so it named the session's active run: exactly
        // one body-less cancel, the contract's active-run cancellation.
        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-abort-submit/cancel`)).toEqual([
            {
                url: `${TEST_HARNESS_ROOT}/sessions/conv-abort-submit/cancel`,
                method: 'POST',
                body: null
            }
        ]);
        // No follow, no canonical read, no turn scope: the cancelled turn was never
        // adopted by the observation.
        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-abort-submit/turns/`)).toEqual([]);
        expect(
            transport.clientFrames().filter((frame) => frame.type === 'subscribe' && frame.scope === 'turn')
        ).toEqual([]);
        // The observation was closed, and a later socket drop cannot reconnect it.
        expect(transport.clientFrames().filter((frame) => frame.type === 'bye')).toHaveLength(1);

        sockets[0].onclose?.({ code: 4000 });
        await settleTurnstile();

        expect(transport.connections()).toBe(1);
    });

    it('does not cancel or adopt a sibling turn when Stop lands before the receipt', async () => {
        const { held, release } = gate();
        let submitReached = false;
        let followed = 0;
        const closed: string[] = [];
        const transport = installHarness({
            records: [recordFixture('conv-abort-sibling', { model: 'alpha/flash', messages: [] })],
            turnDelivery: 'manual',
            // The default receipt `queued`: this request is NOT the session's active
            // run, so a session cancel would hit the unrelated running turn.
            submitGate: () => {
                submitReached = true;

                return held;
            }
        });
        const stub: HarnessStreamHandle = {
            connect: () => undefined,
            followTurn: () => {
                followed += 1;
            },
            requestResync: () => undefined,
            resumeState: () => ({ epoch: null, cursor: null }),
            status: () => 'open',
            textOf: () => '',
            close: (reason?: string) => {
                closed.push(reason ?? '');
            }
        };
        const client = createHarnessProviderClient({
            socketFactory: transport.socketFactory,
            openStream: (input) => {
                // A sibling turn of the same session finishes while THIS request has
                // no receipt yet. Its terminal row and prose must never be adopted.
                input.events.onTurn?.({ id: 'turn-9', index: 1, status: 'done', updatedAt: 1 });
                input.events.onText?.('SIBLING PROSE', 'turn-9');

                return stub;
            }
        });
        const controller = new AbortController();
        const deltas: string[] = [];
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-abort-sibling',
            messages: [{ role: 'user', content: 'Question' }],
            signal: controller.signal,
            onDelta: (text) => deltas.push(text)
        });

        await vi.waitFor(() => {
            expect(submitReached).toBe(true);
        });

        controller.abort();
        release();

        expect(await pending).toEqual({ content: '', aborted: true });
        // Nothing was cancelled: the receipt never proved this request owned the
        // active run, so a session cancel could only hit somebody else.
        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-abort-sibling/cancel`)).toEqual([]);
        expect(followed).toBe(0);
        expect(closed).toEqual(['turn complete']);
        expect(deltas).toEqual([]);
    });

    it('closes the observation on a terminal turn error and ignores everything after it', async () => {
        const sockets: StreamSocket[] = [];
        const transport = installHarness({
            records: [recordFixture('conv-terminal-error', { model: 'alpha/flash', messages: [] })],
            turnDelivery: 'manual'
        });
        const client = createHarnessProviderClient({
            socketFactory: (url, protocol) => {
                const socket = transport.socketFactory(url, protocol);

                sockets.push(socket);

                return socket;
            }
        });
        const deltas: string[] = [];
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-terminal-error',
            messages: [{ role: 'user', content: 'Question' }],
            onDelta: (text) => deltas.push(text)
        });

        await vi.waitFor(() => {
            expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-terminal-error/tasks`)).toHaveLength(1);
        });
        await vi.waitFor(() => {
            expect(
                transport.clientFrames().some(
                    (frame) => frame.type === 'subscribe' && frame.scope === 'turn' && frame.turn_id === 'turn-1'
                )
            ).toBe(true);
        });

        transport.publishOps({
            sessionId: 'conv-terminal-error',
            turnId: 'turn-1',
            ops: [
                { op: 'section:open', turnId: 'turn-1', section: { id: 'sec-1', rank: 'A', agent: 'instruct' } },
                { op: 'node:insert', turnId: 'turn-1', sectionId: 'sec-1', node: { id: 'node-1', kind: 'text', text: '' } },
                { op: 'node:append', turnId: 'turn-1', sectionId: 'sec-1', nodeId: 'node-1', delta: 'Partial ' }
            ]
        });

        // The partial text reached the caller before the failure.
        await vi.waitFor(() => {
            expect(deltas).toEqual(['Partial ']);
        });

        transport.settleTurn({
            sessionId: 'conv-terminal-error',
            turnId: 'turn-1',
            status: 'error',
            detail: 'Harness exploded'
        });

        await expect(pending).rejects.toThrow('Harness exploded');
        expect(deltas).toEqual(['Partial ']);
        // The terminal error closed the observation (one clean goodbye).
        expect(transport.clientFrames().filter((frame) => frame.type === 'bye')).toHaveLength(1);

        // The projector may still publish after the terminal row, and a real socket
        // eventually closes. Neither may repaint the caller nor reconnect.
        transport.publishOps({
            sessionId: 'conv-terminal-error',
            turnId: 'turn-1',
            ops: [{ op: 'node:append', turnId: 'turn-1', sectionId: 'sec-1', nodeId: 'node-1', delta: 'LATE' }]
        });
        sockets[0]?.onclose?.({ code: 4000 });
        await settleTurnstile();

        expect(deltas).toEqual(['Partial ']);
        expect(transport.connections()).toBe(1);
    });

    it('resolves a terminal cancelled run as aborted with its partial text and closes', async () => {
        const transport = installHarness({
            records: [recordFixture('conv-terminal-cancelled', { model: 'alpha/flash', messages: [] })],
            turnDelivery: 'manual'
        });
        const client = createHarnessProviderClient({ socketFactory: transport.socketFactory });
        const deltas: string[] = [];
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-terminal-cancelled',
            messages: [{ role: 'user', content: 'Question' }],
            onDelta: (text) => deltas.push(text)
        });

        await vi.waitFor(() => {
            expect(
                transport.clientFrames().some(
                    (frame) => frame.type === 'subscribe' && frame.scope === 'turn' && frame.turn_id === 'turn-1'
                )
            ).toBe(true);
        });

        transport.publishOps({
            sessionId: 'conv-terminal-cancelled',
            turnId: 'turn-1',
            ops: [
                { op: 'section:open', turnId: 'turn-1', section: { id: 'sec-1', rank: 'A', agent: 'instruct' } },
                { op: 'node:insert', turnId: 'turn-1', sectionId: 'sec-1', node: { id: 'node-1', kind: 'text', text: '' } },
                { op: 'node:append', turnId: 'turn-1', sectionId: 'sec-1', nodeId: 'node-1', delta: 'Partial ' }
            ]
        });

        await vi.waitFor(() => {
            expect(deltas).toEqual(['Partial ']);
        });

        transport.settleTurn({ sessionId: 'conv-terminal-cancelled', turnId: 'turn-1', status: 'cancelled' });

        expect(await pending).toEqual({ content: 'Partial ', aborted: true });
        expect(transport.clientFrames().filter((frame) => frame.type === 'bye')).toHaveLength(1);
    });

    it('cancels the active run and keeps the partial text when Stop lands after the payload began', async () => {
        const sockets: StreamSocket[] = [];
        const transport = installHarness({
            records: [recordFixture('conv-stop-following', { model: 'alpha/flash', messages: [] })],
            turnDelivery: 'manual'
        });
        const client = createHarnessProviderClient({
            socketFactory: (url, protocol) => {
                const socket = transport.socketFactory(url, protocol);

                sockets.push(socket);

                return socket;
            }
        });
        const controller = new AbortController();
        const deltas: string[] = [];
        const pending = client.stream({
            model: 'alpha/flash',
            sessionId: 'conv-stop-following',
            messages: [{ role: 'user', content: 'Question' }],
            signal: controller.signal,
            onDelta: (text) => deltas.push(text)
        });

        await vi.waitFor(() => {
            expect(
                transport.clientFrames().some(
                    (frame) => frame.type === 'subscribe' && frame.scope === 'turn' && frame.turn_id === 'turn-1'
                )
            ).toBe(true);
        });

        transport.publishOps({
            sessionId: 'conv-stop-following',
            turnId: 'turn-1',
            ops: [
                { op: 'section:open', turnId: 'turn-1', section: { id: 'sec-1', rank: 'A', agent: 'instruct' } },
                { op: 'node:insert', turnId: 'turn-1', sectionId: 'sec-1', node: { id: 'node-1', kind: 'text', text: '' } },
                { op: 'node:append', turnId: 'turn-1', sectionId: 'sec-1', nodeId: 'node-1', delta: 'Partial ' }
            ]
        });

        await vi.waitFor(() => {
            expect(deltas).toEqual(['Partial ']);
        });

        controller.abort();

        // The partial answer survives the stop (the partial-text contract) and the
        // known turn is cancelled server-side.
        expect(await pending).toEqual({ content: 'Partial ', aborted: true });
        expect(transport.callsFor(`${TEST_HARNESS_ROOT}/sessions/conv-stop-following/cancel`)).toEqual([
            {
                url: `${TEST_HARNESS_ROOT}/sessions/conv-stop-following/cancel`,
                method: 'POST',
                body: null
            }
        ]);
        expect(transport.clientFrames().filter((frame) => frame.type === 'bye')).toHaveLength(1);

        // A late delta may still be published by the projector; it must not reach
        // the settled caller, and the socket drop must not redial.
        transport.publishOps({
            sessionId: 'conv-stop-following',
            turnId: 'turn-1',
            ops: [{ op: 'node:append', turnId: 'turn-1', sectionId: 'sec-1', nodeId: 'node-1', delta: 'LATE' }]
        });
        sockets[0]?.onclose?.({ code: 4000 });
        await settleTurnstile();

        expect(deltas).toEqual(['Partial ']);
        expect(transport.connections()).toBe(1);
    });
});
