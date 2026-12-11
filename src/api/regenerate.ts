// Regenerate ONE assistant message in place (online transport).
//
// WHAT THIS MODULE OWNS: the `text/event-stream` client for
// `POST /v1/harness/sessions/{session_id}/threads/{thread_id}/regenerate`.
// The JSON request helper in `@loadscript/harness` parses a JSON body, so this
// one route deliberately uses `fetch` directly and reads the SSE frames
// incrementally. Everything else (URL root resolution, auth/heading conventions)
// still follows the harness client: the route is built through `apiUrl`, which
// strips the canonical `/v1/harness` prefix and re-applies the page's CURRENT
// resolved root (a static deployment may have moved it after module load).
//
// ADDRESSING — WHY A PROJECTED INDEX IS RESOLVED HERE: the dashboard holds a
// projected `ChatMessage[]`, but the wire names a durable transcript row
// (`message_id`). Projected indices and raw transcript positions are different
// spaces because the projection drops tool rows and empty unflagged rows. So the
// caller passes the index it renders, and this module reads the raw entries,
// projects them with the shared predicate (`projectHarnessTranscript`), and takes
// the `messageId` from the SELECTED pair. The client never sends a transcript,
// context window, or neighbour range: the server uses the entries BEFORE this
// one as model context and leaves every later entry untouched, which is the
// contract that makes regenerate a replace-only, position-local operation.
//
// ABORT IS A RESULT, NOT A FAILURE: stopping a regeneration is a user action, so
// the partial accumulated text is returned with `aborted: true` and `revision: 0`
// (no `done` frame was applied, so there is no new revision to report). A real
// network failure still throws.
import { apiUrl } from '@loadscript/harness';
import type { HarnessUsage } from '@loadscript/harness';

import { projectHarnessTranscript, readHarnessTranscriptEntries } from './harness';

// The canonical API root. The generated contract has no route builder for
// regenerate yet, so the path is built literally; `apiUrl` strips this exact
// prefix and prefixes whatever root the page resolved (see `harnessApiRoot` in
// ./harness.ts). Kept in one constant so the prefix and the route cannot drift.
const HARNESS_API_ROOT = '/v1/harness';

/**
 * One frame of the regenerate SSE stream, exactly as the route writes it.
 *
 * `delta` appends model text; `reset` clears accumulated text (some providers
 * re-answer after a discarded attempt); `done` is the authoritative settled
 * row; `error` is a stream-time failure that still arrives under HTTP 200.
 */
export type RegenerateStreamFrame =
    | { type: 'delta'; delta: string }
    | { type: 'reset' }
    | {
          type: 'done';
          revision: number;
          message: { content: string; reasoning?: string; model?: string; usage?: HarnessUsage };
      }
    | { type: 'error'; error: { message: string; code?: string } };

/** What one regeneration produced (content is the accumulated text on abort). */
export type HarnessRegenerationResult = {
    content: string;
    aborted: boolean;
    revision: number; // 0 when aborted before done
    model?: string;
    usage?: HarnessUsage;
};

export type HarnessRegenerationOptions = {
    sessionId: string;
    threadId: string;
    messageIndex: number; // index in the projected ChatMessage[] transcript
    /**
     * The content the CALLER rendered at `messageIndex`. The route re-reads the
     * transcript to map the projected index onto a durable message id; if another
     * tab changed the transcript in between, the same index can address a
     * different assistant row. When supplied and the mapped row's content no
     * longer matches, the request is refused before it is sent.
     */
    expectedContent?: string;
    /**
     * The model for THIS one preview generation. The route swaps it onto a
     * history-free sibling brain and never writes it to the session, so it is not
     * a "last-used model" statement by itself: after a successful regeneration the
     * CALLER publishes the pick through the entry-agent metadata PATCH the send
     * handshake already uses (`plugins/source.ts -> setHarnessConversationModel`,
     * N-T6). It deliberately never goes through `store.replace`: an online replace
     * is a projected whole-transcript PUT and would drop the raw tool/reasoning
     * rows this route just committed. An empty string is omitted, the same "absent
     * means inherit" convention as the session model PATCH.
     */
    model?: string;
    signal?: AbortSignal;
    onDelta?: (accumulated: string) => void;
    onReset?: () => void;
};

/** The stale-displayed-target refusal: reported before any POST. */
export const REGENERATE_CONVERSATION_CHANGED =
    'The conversation changed since it was displayed; reopen the conversation and try again.';

// The one route this module dials. Session/thread ids are encoded because a
// harness id is opaque (it may carry characters a path segment cannot).
const regenerateUrl = (sessionId: string, threadId: string): string =>
    apiUrl(
        `${HARNESS_API_ROOT}/sessions/${encodeURIComponent(sessionId)}/threads/${encodeURIComponent(
            threadId
        )}/regenerate`
    );

// DOMException(AbortError) is not reliably an `instanceof Error` across engines,
// so the name is the test (the same reason the browser dispatches on `name`).
const isAbortReason = (error: unknown): boolean =>
    typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';

// The pre-stream failure body is the contract's `{error:{message}}` envelope; a
// proxy's HTML page or an empty body degrades to the status line, which is still
// a readable sentence for the caller.
const failureMessageOf = async (response: Response): Promise<string> => {
    try {
        const body = (await response.json()) as { error?: { message?: unknown } };
        if (typeof body.error?.message === 'string' && body.error.message.length > 0) {
            return body.error.message;
        }
    } catch {
        // Not JSON (or already consumed): fall through to the status line.
    }

    return `HTTP ${response.status} ${response.statusText}`.trim();
};

// The result an abort settles with: whatever text had streamed in so far, and
// revision 0 because no `done` frame was applied.
const abortedResult = (content: string): HarnessRegenerationResult => ({
    content,
    aborted: true,
    revision: 0
});

// One `data:` payload -> one frame. A blank payload is a keepalive no-op. Any
// other non-JSON payload is a protocol violation (the contract promises one JSON
// object per frame), reported with a bounded excerpt instead of a JSON parser
// error the user cannot act on.
const frameOfData = (data: string): RegenerateStreamFrame | null => {
    const text = data.trim();
    if (text.length === 0) return null;

    let parsed: unknown;

    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error(`The regenerate stream sent a malformed frame: ${text.slice(0, 160)}`);
    }

    if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { type?: unknown }).type !== 'string') {
        throw new Error(`The regenerate stream sent a frame without a type: ${text.slice(0, 160)}`);
    }

    return parsed as RegenerateStreamFrame;
};

/**
 * Regenerate one assistant transcript message, streaming its replacement text.
 *
 * PRECONDITIONS (all checked BEFORE the regenerate request is sent, so a bad
 * index costs no generation): the projected `messageIndex` exists, it is an
 * assistant row, and its raw entry carries a non-empty `messageId`.
 *
 * The `sessionId`/`threadId` are NOT resolved here — the caller already owns the
 * conversation's thread (see `selectConversationThread`), and resolving it again
 * would only add a roster read and a chance to regenerate in the wrong thread.
 */
export const regenerateHarnessMessage = async (
    options: HarnessRegenerationOptions
): Promise<HarnessRegenerationResult> => {
    const {
        sessionId,
        threadId,
        messageIndex,
        expectedContent,
        model,
        signal,
        onDelta,
        onReset
    } = options;

    // Raw entries, then the shared projection: `target` pairs the rendered
    // message with the exact transcript row that produced it. Using the pair is
    // what keeps `messageIndex` (projected) from being mistaken for a raw offset.
    const entries = await readHarnessTranscriptEntries(sessionId, threadId);
    const target = projectHarnessTranscript(entries)[messageIndex];

    if (target === undefined) {
        throw new Error(`There is no transcript message at index ${messageIndex} to regenerate.`);
    }
    if (target.message.role !== 'assistant') {
        throw new Error(`Transcript message ${messageIndex} is not an assistant message, so it cannot be regenerated.`);
    }

    // STALE-DISPLAYED-TARGET GUARD (see `expectedContent`): the caller passed the
    // words the user clicked. A mismatch means the transcript moved under the
    // click, and the mapped id would rewrite a different answer at the same
    // projected index. Refuse BEFORE the POST: a wrong regeneration cannot be
    // undone, while reopening the conversation costs nothing.
    if (expectedContent !== undefined && target.message.content !== expectedContent) {
        throw new Error(REGENERATE_CONVERSATION_CHANGED);
    }

    // A pre-id transcript or a host-pushed row has no durable address; the wire
    // cannot name it, and inventing an index would regenerate the wrong row.
    const messageId = target.entry.messageId;
    if (typeof messageId !== 'string' || messageId.length === 0) {
        throw new Error(`Transcript message ${messageIndex} has no message id to regenerate.`);
    }

    // The body is the ENTIRE request: the server derives the preceding context
    // from the transcript itself (later entries untouched by design). An empty
    // model string is omitted, the same "absent means inherit" convention as the
    // session model PATCH.
    const body = {
        message_id: messageId,
        ...(model ? { model } : {})
    };

    let response: Response;

    try {
        response = await fetch(regenerateUrl(sessionId, threadId), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'text/event-stream',
                // The same client stamp the harness package's `requestResource`
                // sends, so a host can distinguish UI traffic on this route too.
                'X-Harness-Client': 'ui'
            },
            body: JSON.stringify(body),
            signal
        });
    } catch (error) {
        // Abort before headers: a cancelled regeneration, not an unreachable
        // server. Anything else is a real transport failure and is rethrown.
        if (signal?.aborted === true || isAbortReason(error)) return abortedResult('');
        throw error;
    }

    // Pre-stream failures are normal JSON errors; the stream-time failures are
    // `{type:'error'}` frames handled below.
    if (!response.ok) throw new Error(await failureMessageOf(response));

    const reader = response.body?.getReader();
    if (reader === undefined || reader === null) {
        throw new Error('The regenerate response carried no readable stream.');
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let accumulated = '';

    // One frame -> maybe a settled result. `delta` appends and reports the full
    // snapshot (not the chunk), because the pane repaints the whole answer;
    // `reset` clears it; `done` is authoritative; `error` throws its server
    // message. Unknown types are ignored so a server may add frames (heartbeats)
    // without breaking an older bundle.
    const applyFrame = (frame: RegenerateStreamFrame): HarnessRegenerationResult | null => {
        if (frame.type === 'delta') {
            if (typeof frame.delta === 'string') {
                accumulated += frame.delta;
                onDelta?.(accumulated);
            }

            return null;
        }

        if (frame.type === 'reset') {
            accumulated = '';
            onReset?.();

            return null;
        }

        if (frame.type === 'error') {
            const message =
                typeof frame.error?.message === 'string' && frame.error.message.length > 0
                    ? frame.error.message
                    : 'The regenerate stream reported an error.';

            throw new Error(message);
        }

        if (frame.type === 'done') {
            // The frame's content is authoritative (the server may have applied
            // a final normalization); accumulated text is only the fallback for
            // a frame that omitted it, which keeps a successful stream from
            // returning an invalid `undefined` body.
            return {
                content: typeof frame.message?.content === 'string' ? frame.message.content : accumulated,
                aborted: false,
                revision: frame.revision,
                ...(frame.message?.model === undefined ? {} : { model: frame.message.model }),
                ...(frame.message?.usage === undefined ? {} : { usage: frame.message.usage })
            };
        }

        return null;
    };

    // One SSE line -> maybe a settled result. Blank lines separate events and
    // `:` lines are comments/keepalives; this stream puts one JSON object on each
    // `data:` line, so other fields (`event:`, `id:`, `retry:`) carry nothing we
    // use and are ignored.
    const applyLine = (rawLine: string): HarnessRegenerationResult | null => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line.length === 0 || line.startsWith(':')) return null;
        if (!line.startsWith('data:')) return null;

        // SSE strips ONE optional space after the colon; `trim()` then removes
        // any other padding a writer added around the JSON payload.
        const data = line.slice('data:'.length).trim();
        const frame = frameOfData(data);

        return frame === null ? null : applyFrame(frame);
    };

    try {
        for (;;) {
            // A signal aborted between reads (or one whose stream never rejects)
            // still settles as a cancellation.
            if (signal?.aborted === true) return abortedResult(accumulated);

            const read = await reader.read();
            if (read.done) break;

            buffer += decoder.decode(read.value, { stream: true });

            for (;;) {
                const newline = buffer.indexOf('\n');
                if (newline < 0) break;

                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);

                const settled = applyLine(line);
                if (settled !== null) return settled;
            }
        }

        // Flush the decoder and a final line that arrived without a trailing
        // newline (a stream that closes immediately after its last frame).
        buffer += decoder.decode();

        if (buffer.length > 0) {
            const settled = applyLine(buffer);
            if (settled !== null) return settled;
        }
    } catch (error) {
        if (signal?.aborted === true || isAbortReason(error)) return abortedResult(accumulated);
        throw error;
    } finally {
        // A `done`/`error`/abort leaves the rest of the SSE body unread; cancel
        // it so the connection is not kept open. Cancelling a fully read stream
        // is a no-op, and a rejection here has no caller to inform.
        void reader.cancel().catch(() => undefined);
    }

    // HTTP 200 + a clean close without `done` or `error` is a truncated stream:
    // the partial text is NOT a completed replacement, so it must not be
    // presented as one.
    throw new Error('The regenerate stream ended before it reported done.');
};
