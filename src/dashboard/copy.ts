// Clipboard seam shared by the chat plugin and the view-layer copy controls.
//
// WHY IT EXISTS (T2): the transcript plugin copies a whole turn's text through
// `chat.message.copy`, while an assistant reply's fenced code blocks are decorated
// after sanitizing (components/markdown-code.ts) and must copy the code text
// without a turn command. Both paths need the SAME capability contract — async
// Clipboard API first, hidden-textarea `execCommand` fallback second — and, for
// R3, a truthful success verdict: the tick is shown only when this resolves
// `true`.
//
// ERROR CONTRACT: a rejected `navigator.clipboard.writeText` (permission denial,
// no user gesture) PROPAGATES. The plugin keeps its existing behaviour and turns
// that rejection into the error banner (`plugins/transcript.ts`); the optimistic
// code-copy control catches the rejection locally and simply never ticks. A
// fallback `execCommand('copy')` that returns `false` is a clean "not copied"
// (`false`), not an exception: engines report a blocked copy that way.
/**
 * How long a successful copy keeps its tick before the copy glyph returns.
 * One shared constant so the message strip, the system-prompt strip and every
 * injected fenced-block button revert on the same beat (R3: ~1000 ms).
 */
export const COPY_FEEDBACK_MS = 1000;

/**
 * Copy `content` verbatim. Resolves `true` only when the engine accepted the
 * write; `false` means no clipboard was available or the legacy command refused.
 *
 * The hidden textarea exists because jsdom and permission-restricted browsers
 * expose no clipboard, and older engines only honour `execCommand('copy')` from
 * within a user gesture. It is appended and removed in the same tick so it never
 * enters the document's layout or a screenshot.
 */
export async function copyText(content: string): Promise<boolean> {
    // Preferred path: the async API writes the exact string with no DOM helper.
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(content);
        return true;
    }

    // Non-browser hosts (and a DOM-less test) have no fallback to run.
    if (typeof document === 'undefined') return false;

    const scratch = document.createElement('textarea');
    scratch.value = content;
    scratch.style.position = 'fixed';
    scratch.style.opacity = '0';
    document.body.appendChild(scratch);
    try {
        scratch.select();
        // `execCommand` is deprecated but remains the only copy route when the
        // async API is absent. A missing command is a clean failure, not a crash;
        // `=== true` keeps the return contract boolean even on engines that answer
        // `undefined` for a blocked copy.
        return typeof document.execCommand === 'function' && document.execCommand('copy') === true;
    } finally {
        // Always remove the scratch node, including when `execCommand` throws.
        document.body.removeChild(scratch);
    }
}
