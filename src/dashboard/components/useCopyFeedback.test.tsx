// The shared copy-feedback hook behind the message, system-prompt and fenced-code
// ticks (R3).
//
// These cases pin the state machine directly — truthful success, repeat-click
// restart, unmount cleanup — so each copy control's component test only has to
// prove it is wired to this hook and reports the right accessible name.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COPY_FEEDBACK_MS } from '../copy';
import { useCopyFeedback } from './useCopyFeedback';

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

/** Minimal control surface: run one task and expose the whole feedback state. */
function Probe({ task }: { task: () => Promise<boolean> }) {
    const { copied, run } = useCopyFeedback();
    return (
        <>
            <button
                type="button"
                data-testid="copy"
                data-copied={copied ? 'true' : 'false'}
                aria-label={copied ? 'Copied' : 'Copy'}
                onClick={() => run(task)}
            />
            <span data-testid="state">{copied ? 'copied' : 'idle'}</span>
        </>
    );
}

/** Flush the task promise and React's resulting state update. */
async function settle() {
    await act(async () => {
        await Promise.resolve();
    });
}

describe('useCopyFeedback', () => {
    it('shows the tick for exactly 1000 ms after a true result', async () => {
        vi.useFakeTimers();
        const task = vi.fn(() => Promise.resolve(true));
        render(<Probe task={task} />);
        const button = screen.getByTestId('copy');

        fireEvent.click(button);
        expect(screen.getByTestId('state').textContent).toBe('idle');
        await settle();
        expect(task).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('state').textContent).toBe('copied');
        expect(button.getAttribute('aria-label')).toBe('Copied');

        act(() => {
            vi.advanceTimersByTime(COPY_FEEDBACK_MS - 1);
        });
        expect(screen.getByTestId('state').textContent).toBe('copied');

        act(() => {
            vi.advanceTimersByTime(1);
        });
        expect(screen.getByTestId('state').textContent).toBe('idle');
        expect(button.getAttribute('aria-label')).toBe('Copy');
    });

    it('never ticks for a false result or a rejection', async () => {
        vi.useFakeTimers();
        const refused = vi.fn(() => Promise.resolve(false));
        const { unmount } = render(<Probe task={refused} />);
        fireEvent.click(screen.getByTestId('copy'));
        await settle();
        expect(screen.getByTestId('state').textContent).toBe('idle');
        unmount();

        const rejected = vi.fn(() => Promise.reject(new Error('Copy blocked')));
        render(<Probe task={rejected} />);
        fireEvent.click(screen.getByTestId('copy'));
        await settle();
        expect(screen.getByTestId('state').textContent).toBe('idle');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('restarts the hold on a repeat click instead of stacking timers', async () => {
        vi.useFakeTimers();
        const task = vi.fn(() => Promise.resolve(true));
        render(<Probe task={task} />);
        const button = screen.getByTestId('copy');

        fireEvent.click(button);
        await settle();
        expect(screen.getByTestId('state').textContent).toBe('copied');

        // Half-way through the first hold, click again: the first timer is gone and
        // the tick must survive the original 1000 ms boundary.
        act(() => {
            vi.advanceTimersByTime(500);
        });
        fireEvent.click(button);
        await settle();
        act(() => {
            vi.advanceTimersByTime(COPY_FEEDBACK_MS - 1);
        });
        expect(screen.getByTestId('state').textContent).toBe('copied');
        expect(vi.getTimerCount()).toBe(1);

        act(() => {
            vi.advanceTimersByTime(1);
        });
        expect(screen.getByTestId('state').textContent).toBe('idle');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('clears the live timer on unmount and ignores a late result', async () => {
        vi.useFakeTimers();
        let resolveTask!: (value: boolean) => void;
        const task = vi.fn(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveTask = resolve;
                })
        );
        const { unmount } = render(<Probe task={task} />);

        fireEvent.click(screen.getByTestId('copy'));
        expect(vi.getTimerCount()).toBe(0);
        unmount();

        // The settle arrives after the component is gone: it must neither throw nor
        // schedule the 1000 ms timer.
        await act(async () => {
            resolveTask(true);
            await Promise.resolve();
        });
        expect(vi.getTimerCount()).toBe(0);
    });
});
