// useCopyFeedback — the one-shot "tick for a second" state behind the message
// and system-prompt copy buttons (R3).
//
// CONTRACT:
//   - `copied` flips true only when the supplied task resolves EXACTLY `true`; a
//     rejection or `false` never ticks (failure must not masquerade as success).
//   - a repeat click cancels the previous hold and starts a new one, so timers
//     never stack and the visible state belongs to the latest click.
//   - a late settle from a superseded click is ignored (generation check), and an
//     unmount clears the timer and invalidates any in-flight task, so no timer
//     touches a dead component.
//   - the task is INVOKED SYNCHRONOUSLY inside `run`. The clipboard fallback
//     (`document.execCommand('copy')`) needs the click's user gesture, which a
//     deferred microtask would risk losing in older engines.
import { useCallback, useEffect, useRef, useState } from 'react';
import { COPY_FEEDBACK_MS } from '../copy';

export type CopyFeedback = {
    /** True while a successful copy's tick is held. */
    copied: boolean;
    /** Run one copy attempt and drive the tick from its truthful result. */
    run: (task: () => Promise<boolean>) => void;
};

export function useCopyFeedback(): CopyFeedback {
    const [copied, setCopied] = useState(false);
    // Timer handle + generation are refs: changing either must not re-render.
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const generation = useRef(0);
    const mounted = useRef(true);

    // Unmount (and StrictMode's probe unmount) invalidates pending work: a late
    // `then` sees a stale generation and a false mounted flag, and any live hold
    // is cleared before React tears the row down.
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            generation.current += 1;
            if (timer.current !== null) {
                clearTimeout(timer.current);
                timer.current = null;
            }
        };
    }, []);

    const run = useCallback((task: () => Promise<boolean>) => {
        // A new click owns the feedback: invalidate the old one and drop its tick.
        const id = ++generation.current;
        if (timer.current !== null) {
            clearTimeout(timer.current);
            timer.current = null;
        }
        setCopied(false);

        // Invoke in the click's call stack (see header); a synchronous throw is
        // an ordinary failed copy and must not escape as an event-handler error.
        let pending: Promise<boolean>;
        try {
            pending = Promise.resolve(task());
        } catch {
            return;
        }

        void pending.then(
            (success) => {
                // Superseded, unmounted or failed: never show the tick.
                if (!mounted.current || id !== generation.current || !success) return;
                setCopied(true);
                timer.current = setTimeout(() => {
                    if (!mounted.current || id !== generation.current) return;
                    timer.current = null;
                    setCopied(false);
                }, COPY_FEEDBACK_MS);
            },
            () => {
                // The task reports its own failure surface; feedback stays silent.
            }
        );
    }, []);

    return { copied, run };
}
