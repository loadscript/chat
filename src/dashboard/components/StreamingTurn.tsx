// StreamingTurn — the live assistant row, shared by the two places a reply can
// arrive: the transcript TAIL (a send) and the target POSITION of an in-place
// regeneration (W3).
//
// WHY ONE COMPONENT: both rows are the same surface — attribution label, optional
// one-line preview, three-dot loading state until the first token, then plain
// accumulated text. Duplicating that markup would let the two drift (a testid or
// a collapse rule fixed in one place only). The ONLY differences are naming:
//
//   variant="streaming"    testid `streaming-turn`,  no transcript index
//   variant="regenerating" testid `regenerating-turn`, data-index = the target
//
// The row is presentational: it never dispatches a command. The owner passes
// `onToggle`, which is `chat.turn.toggle(-2)` for the tail (the sentinel row has
// no transcript index yet) and `chat.turn.toggle(index)` for a regeneration (the
// target's fold flag is real state that survives the settle).
//
// BEHAVIOR ORACLE (read-only): src/components/ChatAssistantApp.tsx
//   - the streaming assistant turn            5044-5066 (three-dot loading state)
//   - `streaming() === '' ? dots : text`      2552-2561 (the reported "blank box")
//   - the row's label IS the collapse toggle  (the persisted-row rule, 2007-2310)
//
// TEXT IS PLAIN: the live reply is the provider's accumulated snapshot rendered
// as one text node; Markdown is applied only after the turn settles (MessageTurn).
import type { MouseEvent } from 'react';

export type StreamingTurnVariant = 'streaming' | 'regenerating';

export type StreamingTurnProps = {
    /** Which live row this is; also the prefix of every testid on the row. */
    variant: StreamingTurnVariant;
    /** Accumulated reply text; '' paints the loading dots instead. */
    text: string;
    /** "base (provider)" label of the producing model; '' shows an empty label. */
    modelLabel: string;
    /** The row's collapse flag (tail = the -2 sentinel; regeneration = its index). */
    collapsed: boolean;
    /** Toggle this row's fold — the label, the preview and the blank header all call it. */
    onToggle: () => void;
    /** Transcript index of the row this live row REPLACES; omitted on the tail. */
    index?: number;
};

export function StreamingTurn({
    variant,
    text,
    modelLabel,
    collapsed,
    onToggle,
    index
}: StreamingTurnProps) {
    // The header row is one click target: blank space between the label and the
    // edge folds/unfolds the turn. A click that lands on a button is that
    // button's own action, never a second toggle through bubbling — the same rule
    // the persisted turns and the old tail row follow.
    const toggleFromHeader = (event: MouseEvent<HTMLDivElement>) => {
        const target = event.target;
        if (target instanceof Element && target.closest('button') !== null) return;
        onToggle();
    };

    return (
        <li
            className="msg msg--assistant"
            data-phase={variant}
            data-collapsed={collapsed ? 'true' : 'false'}
            data-index={index}
            data-testid={`${variant}-turn`}
        >
            <div className="msg__head" onClick={toggleFromHeader}>
                <div className="msg__lead" data-align="left">
                    {/* The in-flight row is marked with the model PRODUCING it. The
                        label is the collapse toggle, exactly as on a settled row,
                        so the reply can be folded at any moment. */}
                    <button
                        type="button"
                        className="msg__label"
                        aria-expanded={!collapsed}
                        aria-label={collapsed ? 'Expand message' : 'Collapse message'}
                        title={collapsed ? 'Expand message' : 'Collapse message'}
                        data-testid={`collapse-${variant}-message`}
                        onClick={onToggle}
                    >
                        <span className="msg__role" data-testid={`${variant}-message-model`}>
                            {modelLabel}
                        </span>
                    </button>
                    {collapsed && text !== '' ? (
                        // Collapsed live row: the first line so far, on the label's
                        // line, exactly like a settled folded turn.
                        <button
                            type="button"
                            className="msg__preview"
                            data-align="left"
                            title="Expand message"
                            data-testid={`${variant}-message-preview`}
                            onClick={onToggle}
                        >
                            {text.split('\n')[0]}
                        </button>
                    ) : null}
                </div>
            </div>
            {/* A collapsed reply paints no bubble — that is the point of folding it
                while it streams. LOADING STATE: before the provider delivers its
                first token the buffer is '' and the bubble would render as a
                featureless blank box. The three-dot pulse fills that phase, and the
                FIRST token swaps it for the live text — the two states never render
                together (oracle 2552-2561). */}
            {collapsed ? null : text === '' ? (
                <div className="msg__loading" role="status" data-testid={`${variant}-loading`}>
                    {/* Three dots; the stagger is CSS (`.msg__dot:nth-child`), not an
                        inline animation-delay, so the reduced-motion token in
                        tokens.css zeroes it like every other animation in the skin. */}
                    <span className="msg__dot" />
                    <span className="msg__dot" />
                    <span className="msg__dot" />
                </div>
            ) : (
                <div className="msg__text" data-testid={`${variant}-message`}>
                    {text}
                </div>
            )}
        </li>
    );
}
