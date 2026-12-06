// MessageTurn: the rendered shape and the command payloads of ONE turn.
//
// Assertions are behavior-derived (what renders, what is dispatched, with which
// exact payload), taken from the pre-rebuild oracle's `renderMessages`
// (src/components/ChatAssistantApp.tsx:2007-2310) and its sticky gate (2401-2402).
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { CHAT_TURN_TOGGLE_COMMAND, type ChatTurn } from '../contract';
import { COPY_FEEDBACK_MS } from '../copy';
import { MessageTurn, controlsShouldFloat, nextRole, useStickyStrip } from './MessageTurn';
import { renderWithHarness, type HarnessSeed } from './test-harness';

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    // The clipboard is a per-test seam; never leak a stub into the next case.
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
});

/** Stub the async clipboard for the code-copy cases; returns the write spy. */
function stubClipboard(behavior: 'resolve' | 'reject' = 'resolve') {
    const writeText = vi.fn(() =>
        behavior === 'resolve' ? Promise.resolve() : Promise.reject(new Error('Copy blocked'))
    );
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    return writeText;
}

/** Flush the clipboard promise + React's state update under fake timers. */
async function settle() {
    await act(async () => {
        await Promise.resolve();
    });
}

const LABELS: Record<string, string> = { 'vultr/coder': 'coder (vultr)' };
const labelFor = (id: string): string => LABELS[id] ?? id;

/** The scenario fields a test names; everything else is an inert default. */
type TurnScenario = {
    index: number;
    role: ChatTurn['role'];
    content: string;
    collapsed?: boolean;
    editing?: boolean;
    /** '' means "no recorded producing model" (user/system rows, old records). */
    model?: string;
};

/** Mount one turn inside a stand-in scroll container. `seed` overrides cells the row
 *  reads (notably `model`, i.e. the surface's selected model — the attribution fallback
 *  for a turn whose own record carries none). */
function mount(
    turn: TurnScenario,
    props: Partial<ComponentProps<typeof MessageTurn>> = {},
    seed: HarnessSeed = {}
) {
    const model: ChatTurn = {
        index: turn.index,
        role: turn.role,
        collapsed: turn.collapsed ?? false,
        editing: turn.editing ?? false,
        model: turn.model ?? (turn.role === 'assistant' ? 'vultr/coder' : ''),
        message: {
            role: turn.role,
            content: turn.content,
            ...(turn.role === 'assistant' && (turn.model ?? 'vultr/coder') !== ''
                ? { model: turn.model ?? 'vultr/coder' }
                : {})
        }
    };
    // `mode: 'offline'` because the fork control is WITHDRAWN online (the harness
    // has no fork endpoint — see ../../../../MISSING-FEATURES.md and the notice in
    // MessageTurn.tsx), and these cases pin the control row that offline mode keeps.
    const view = renderWithHarness(
        <ol data-testid="transcript">
            <MessageTurn turn={model} labelFor={labelFor} {...props} />
        </ol>,
        { mode: 'offline', ...seed }
    );
    return view;
}

describe('turn shape by role', () => {
    it('renders the row, the role rail and the attribution label the oracle uses', () => {
        mount({ index: 0, role: 'user', content: 'hello there' });
        const row = screen.getByTestId('message-turn-0');
        expect(row.className).toBe('msg msg--user');
        // A user row is labelled with the literal speaker, never a model name.
        expect(screen.getByTestId('message-label-0').textContent).toBe('user');
        expect(screen.getByTestId('message-content-0').textContent).toBe('hello there');
        expect(screen.queryByTestId('message-model-0')).toBeNull();
    });

    it('attributes an assistant turn with the "base (provider)" display label', () => {
        mount({ index: 2, role: 'assistant', content: 'answer' });
        expect(screen.getByTestId('message-turn-2').className).toBe('msg msg--assistant');
        expect(screen.getByTestId('message-model-2').textContent).toBe('coder (vultr)');
    });

    it('names the selected model for a reply whose record carries none', () => {
        // The producing model is what the row has to answer with, and a local/offline
        // reply (or an older row) records none. `chat.model` is the model that produced
        // it — the same value the streaming row prints for the reply in flight — so the
        // row reads as a model, never as a generic "assistant".
        mount({ index: 1, role: 'assistant', content: 'local reply', model: '' }, {}, { model: 'vultr/coder' });
        expect(screen.getByTestId('message-model-1').textContent).toBe('coder (vultr)');
        expect(screen.queryByTestId('message-label-1')).toBeNull();
    });

    it('falls back to the bare role only when no model is recorded OR selected', () => {
        // '' is the harness default for `chat.model`, i.e. nothing selected at all: the
        // one case left that prints the role, because a label of '' would say less.
        mount({ index: 1, role: 'assistant', content: 'old record', model: '' });
        expect(screen.getByTestId('message-label-1').textContent).toBe('assistant');
        expect(screen.queryByTestId('message-model-1')).toBeNull();
    });

    it('keeps a user row on the literal role while a model is selected', () => {
        // The fallback is the ASSISTANT row's only: the person who typed the turn is not
        // the model the surface happens to be set to.
        mount({ index: 0, role: 'user', content: 'asked' }, {}, { model: 'vultr/coder' });
        expect(screen.getByTestId('message-label-0').textContent).toBe('user');
        expect(screen.queryByTestId('message-model-0')).toBeNull();
    });

    it('keeps a user body as ONE plain text node (no markdown pipeline)', () => {
        mount({ index: 0, role: 'user', content: 'line one\nline **two**' });
        const body = screen.getByTestId('message-content-0');
        // The characters arrive verbatim: `**two**` is NOT converted, and the
        // newline survives as text (transcript.css renders it with pre-wrap).
        expect(body.childNodes).toHaveLength(1);
        expect(body.textContent).toBe('line one\nline **two**');
    });

    it('renders an assistant reply as Markdown inside the same bubble', () => {
        mount({ index: 0, role: 'assistant', content: 'line one\nline **two**' });
        const body = screen.getByTestId('message-content-0');
        // The wrapper is the bubble's only child, so the testid, the click-to-edit
        // role and the role rail stay exactly where the skin and the suite read them.
        expect(body.childNodes).toHaveLength(1);
        const rendered = body.firstElementChild as HTMLElement;
        expect(rendered.className).toBe('msg__markdown');
        // The markers became structure, and no asterisk is left in the text.
        expect(rendered.querySelector('strong')?.textContent).toBe('two');
        expect(rendered.textContent).toBe('line one\nline two');
    });

    it('renders a fenced reply block as highlighted, labelled code', () => {
        mount({ index: 0, role: 'assistant', content: '```ts\nconst x = 1;\n```' });
        const block = screen.getByTestId('message-content-0').querySelector('.code-block');
        expect(block).not.toBeNull();
        // `data-language` is the author's own fence tag; the class is the resolved
        // grammar, which is what styles/markdown.css captions and colours from.
        expect(block?.getAttribute('data-language')).toBe('ts');
        const code = block?.querySelector('code') as HTMLElement;
        expect(code.className).toContain('hljs');
        expect(code.className).toContain('language-typescript');
        // The colour comes from the token spans highlight.js emitted.
        expect(code.querySelector('.hljs-keyword')?.textContent).toBe('const');
    });

    it('never lets model-emitted markup reach the DOM unsanitized', () => {
        mount({
            index: 0,
            role: 'assistant',
            content: 'hi <script>alert(1)</script> <img src="x" onerror="boom()">'
        });
        const rendered = screen.getByTestId('message-content-0').firstElementChild as HTMLElement;
        // `innerHTML` of model text is only safe behind DOMPurify: no script node,
        // no event-handler attribute, and the allowed image still there (hardened by
        // the renderer, never by this component).
        expect(rendered.querySelector('script')).toBeNull();
        const image = rendered.querySelector('img');
        expect(image).not.toBeNull();
        expect(image?.getAttribute('onerror')).toBeNull();
    });

    it('renders a system turn with neither a delete cross nor a role switch nor a fork', () => {
        mount({ index: 0, role: 'system', content: 'You are helpful.' });
        expect(screen.getByTestId('message-turn-0').className).toBe('msg msg--system');
        expect(screen.queryByTestId('delete-message-0')).toBeNull();
        expect(screen.queryByTestId('switch-message-0')).toBeNull();
        expect(screen.queryByTestId('fork-message-0')).toBeNull();
        // Copy still exists: a prompt is copyable, just not deletable.
        expect(screen.getByTestId('copy-message-0')).not.toBeNull();
        // And the prompt text is verbatim: only an assistant reply is Markdown, so the
        // system prompt's own markers are characters, not formatting.
        expect(screen.getByTestId('message-content-0').textContent).toBe('You are helpful.');
    });
});

describe('collapse toggle (the attribution label IS the toggle)', () => {
    it('dispatches chat.turn.toggle with the row index and flips aria-expanded', () => {
        const view = mount({ index: 3, role: 'user', content: 'a question' });
        const toggle = screen.getByTestId('collapse-message-3');
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        fireEvent.click(toggle);
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([3]);
    });

    it('collapses to the label plus a one-line first-line preview, hiding bubble and controls', () => {
        mount({ index: 1, role: 'assistant', content: 'first line\nsecond line', collapsed: true });
        expect(screen.getByTestId('message-turn-1').getAttribute('data-collapsed')).toBe('true');
        expect(screen.getByTestId('message-preview-1').textContent).toBe('first line');
        expect(screen.queryByTestId('message-content-1')).toBeNull();
        // A collapsed turn hides its copy/delete strip BY DESIGN (oracle 113-117),
        // while the role switch survives beside the label.
        expect(screen.queryByTestId('turn-controls-1')).toBeNull();
        expect(screen.getByTestId('switch-message-1')).not.toBeNull();
        // Collapsing hides the bubble AND its copy/delete affordances; the label
        // and the role switch are the only handles left.
        expect(screen.queryByTestId('delete-message-1')).toBeNull();
        expect(screen.queryByTestId('copy-message-1')).toBeNull();
    });

    it('expands again when the collapsed preview is clicked', () => {
        const view = mount({ index: 4, role: 'user', content: 'short one', collapsed: true });
        fireEvent.click(screen.getByTestId('message-preview-4'));
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([4]);
    });

    it('toggles from the blank header space, and a control click never toggles twice', () => {
        const view = mount({ index: 7, role: 'user', content: 'a question' });
        // The empty space between the attribution and the delete cross is the
        // same collapse target as the label.
        const lead = screen.getByTestId('message-turn-7').querySelector('.msg__lead') as HTMLElement;
        fireEvent.click(lead);
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([7]);
        // The delete control keeps its own action: the bubbled click is ignored.
        fireEvent.click(screen.getByTestId('delete-message-7'));
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([7]);
    });

    it('does not toggle from the header while the row is the inline editor', () => {
        const view = mount({ index: 8, role: 'user', content: 'being edited' }, { editing: true });
        const lead = screen.getByTestId('message-turn-8').querySelector('.msg__lead') as HTMLElement;
        fireEvent.click(lead);
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([]);
    });
});

describe('trailing controls', () => {
    it('dispatches copy, fork, delete and the role switch with exact payloads', () => {
        const view = mount({ index: 5, role: 'assistant', content: 'reply' });
        expect(screen.getByTestId('turn-controls-5')).not.toBeNull();
        fireEvent.click(screen.getByTestId('copy-message-5'));
        fireEvent.click(screen.getByTestId('fork-message-5'));
        fireEvent.click(screen.getByTestId('switch-message-5'));
        fireEvent.click(screen.getByTestId('delete-message-5'));
        expect(view.callsOf('chat.message.copy')).toEqual([5]);
        expect(view.callsOf('chat.message.fork')).toEqual([5]);
        expect(view.callsOf('chat.message.role')).toEqual([{ index: 5, role: 'user' }]);
        expect(view.callsOf('chat.message.delete')).toEqual([5]);
    });

    it('switches a user turn to assistant (the oracle only swaps those two roles)', () => {
        expect(nextRole('user')).toBe('assistant');
        expect(nextRole('assistant')).toBe('user');
        const view = mount({ index: 0, role: 'user', content: 'q' });
        fireEvent.click(screen.getByTestId('switch-message-0'));
        expect(view.callsOf('chat.message.role')).toEqual([{ index: 0, role: 'assistant' }]);
    });

    it('greys every mutation control while another turn is being edited, without hiding them', () => {
        mount({ index: 2, role: 'user', content: 'q' }, { anyEditing: true });
        for (const id of ['switch-message-2', 'copy-message-2', 'fork-message-2', 'delete-message-2']) {
            const control = screen.getByTestId(id) as HTMLButtonElement;
            expect(control.disabled).toBe(true);
        }
        // The producing chrome STAYS RENDERED (oracle 68-77).
        expect(screen.getAllByRole('button').length).toBeGreaterThan(4);
    });

    it('hides the copy/fork strip and the delete cross while a save owns the record', () => {
        mount({ index: 6, role: 'user', content: 'q' }, { showControls: false });
        expect(screen.queryByTestId('turn-controls-6')).toBeNull();
        expect(screen.queryByTestId('delete-message-6')).toBeNull();
        // The header row and the bubble stay: only the mutation chrome is withdrawn.
        expect(screen.getByTestId('message-turn-6').firstElementChild?.textContent).toContain('user');
        expect(screen.getByTestId('message-content-6')).not.toBeNull();
    });
});

describe('regenerate control (W3)', () => {
    it('renders on an expanded assistant turn and dispatches the exact index', () => {
        const view = mount({ index: 2, role: 'assistant', content: 'reply' });
        const control = screen.getByTestId('regenerate-message-2');
        expect(control.getAttribute('aria-label')).toBe('Regenerate message');
        expect(control.getAttribute('title')).toBe('Regenerate message');
        expect(control.querySelector('svg[data-icon="refresh"]')).not.toBeNull();

        fireEvent.click(control);
        expect(view.callsOf('chat.message.regenerate')).toEqual([2]);
    });

    it('is never rendered for user or system turns', () => {
        mount({ index: 0, role: 'user', content: 'q' });
        expect(screen.queryByTestId('regenerate-message-0')).toBeNull();
        cleanup();

        mount({ index: 3, role: 'system', content: 's' });
        expect(screen.queryByTestId('regenerate-message-3')).toBeNull();
    });

    it('is withdrawn while the turn is collapsed or a save owns the record', () => {
        mount({ index: 1, role: 'assistant', content: 'reply', collapsed: true });
        expect(screen.queryByTestId('regenerate-message-1')).toBeNull();
        cleanup();

        mount({ index: 1, role: 'assistant', content: 'reply' }, { showControls: false });
        expect(screen.queryByTestId('regenerate-message-1')).toBeNull();
    });
});

describe('section-local jump chevrons', () => {
    it('call the stage jump with this row\'s wrapper testid and direction', () => {
        const onJump = vi.fn();
        mount({ index: 7, role: 'assistant', content: 'reply' }, { onJump });
        fireEvent.click(screen.getByTestId('turn-jump-top-7'));
        fireEvent.click(screen.getByTestId('turn-jump-bottom-7'));
        expect(onJump.mock.calls).toEqual([
            ['message-turn-7', true],
            ['message-turn-7', false]
        ]);
    });

    it('renders no chevrons when the host has no scroll container to drive', () => {
        mount({ index: 0, role: 'user', content: 'q' });
        expect(screen.queryByTestId('turn-jump-top-0')).toBeNull();
        expect(screen.getByTestId('turn-controls-0')).not.toBeNull();
    });
});

describe('inline editing contract', () => {
    it('clicking an expanded bubble opens the editor through the host callback', () => {
        const onEditStart = vi.fn();
        mount({ index: 1, role: 'user', content: 'editable text' }, { onEditStart });
        fireEvent.click(screen.getByTestId('message-content-1'));
        // The offset is null here because jsdom cannot resolve a click point,
        // which is the documented "caret at the text end" case.
        expect(onEditStart.mock.calls).toEqual([[1, null]]);
    });

    it('renders the bubble itself as the contentEditable while edited', () => {
        mount({ index: 1, role: 'user', content: 'editable text', editing: true });
        const editor = screen.getByTestId('message-content-1');
        expect(editor.getAttribute('contenteditable')).toBe('true');
        expect(editor.getAttribute('aria-label')).toBe('Edit message');
        expect(editor.textContent).toBe('editable text');
        // The header survives an edit, but its toggle is inert (folding would
        // unmount the live editor).
        expect((screen.getByTestId('collapse-message-1') as HTMLButtonElement).disabled).toBe(true);
    });

    it('commits a blur-edited text through chat.message.update, then closes', () => {
        const onEditEnd = vi.fn();
        const view = mount({ index: 1, role: 'user', content: 'original', editing: true }, { onEditEnd });
        const editor = screen.getByTestId('message-content-1');
        editor.textContent = 'edited once';
        fireEvent.blur(editor);
        expect(view.callsOf('chat.message.update')).toEqual([{ index: 1, content: 'edited once' }]);
        expect(onEditEnd).toHaveBeenCalledTimes(1);
    });

    it('writes nothing when the blur delivered unchanged text', () => {
        const view = mount({ index: 1, role: 'assistant', content: 'same', editing: true });
        fireEvent.blur(screen.getByTestId('message-content-1'));
        expect(view.callsOf('chat.message.update')).toEqual([]);
    });

    it('cancels on Escape without writing, and the keyed remount restores the original text', () => {
        const onEditEnd = vi.fn();
        const view = mount({ index: 1, role: 'user', content: 'persisted text', editing: true }, { onEditEnd });
        const editor = screen.getByTestId('message-content-1');
        editor.textContent = 'half typed junk';
        fireEvent.keyDown(editor, { key: 'Escape' });
        expect(view.callsOf('chat.message.update')).toEqual([]);
        expect(onEditEnd).toHaveBeenCalledTimes(1);
        // React cannot revert a mutated contentEditable node, so the caller's
        // keyed remount is what restores the view bubble. Simulate the host
        // dropping the flag: the SAME testid is now a non-editable bubble whose
        // text is the persisted value again.
        cleanup();
        const restored = mount({ index: 1, role: 'user', content: 'persisted text', editing: false });
        const bubble = screen.getByTestId('message-content-1');
        expect(bubble.getAttribute('contenteditable')).toBeNull();
        expect(bubble.textContent).toBe('persisted text');
        expect(restored.callsOf('chat.message.update')).toEqual([]);
    });
});

describe('empty editable body (issue 0002)', () => {
    const PLACEHOLDER = 'Empty message — click to edit';

    it('marks an empty user row, paints the placeholder and opens the editor on click', () => {
        const onEditStart = vi.fn();
        mount({ index: 0, role: 'user', content: '' }, { onEditStart });
        const body = screen.getByTestId('message-content-0');

        // The marker the CSS keys the min-height/rail on, and the visible words
        // that make the row a discoverable target instead of a blank box.
        expect(body.getAttribute('data-empty')).toBe('true');
        expect(body.getAttribute('data-editable')).toBe('true');
        expect(body.querySelector('.msg__placeholder')?.textContent).toBe(PLACEHOLDER);
        expect(body.textContent).toBe(PLACEHOLDER);

        fireEvent.click(body);
        // jsdom has no caret APIs: the click point resolves to null (caret at end).
        expect(onEditStart.mock.calls).toEqual([[0, null]]);
    });

    it('leaves a non-empty row unmarked and placeholder-free', () => {
        const onEditStart = vi.fn();
        mount({ index: 0, role: 'user', content: 'hello' }, { onEditStart });
        const body = screen.getByTestId('message-content-0');

        expect(body.getAttribute('data-empty')).toBe('false');
        expect(body.querySelector('.msg__placeholder')).toBeNull();
        expect(body.textContent).toBe('hello');

        fireEvent.click(body);
        expect(onEditStart.mock.calls).toEqual([[0, null]]);
    });

    it('puts the placeholder in an empty assistant row beside its empty markdown wrapper', () => {
        const onEditStart = vi.fn();
        mount({ index: 1, role: 'assistant', content: '' }, { onEditStart });
        const body = screen.getByTestId('message-content-1');

        expect(body.getAttribute('data-empty')).toBe('true');
        // The assistant branch keeps the `.msg__markdown` wrapper (the skin's
        // typography hook) and adds the hint in the SAME body.
        const markdown = body.querySelector('.msg__markdown');
        expect(markdown).not.toBeNull();
        expect(markdown?.textContent).toBe('');
        expect(body.textContent).toBe(PLACEHOLDER);

        fireEvent.click(body);
        expect(onEditStart.mock.calls).toEqual([[1, null]]);
    });

    it('leaves an empty READ-ONLY row text-free: the hint is the edit affordance', () => {
        // No `onEditStart` = `canEdit` false. The issue's CSS is scoped to
        // `[data-editable='true']`, so the DOM must stay exactly as before.
        mount({ index: 0, role: 'user', content: '' });
        const body = screen.getByTestId('message-content-0');

        expect(body.getAttribute('data-empty')).toBe('true');
        expect(body.getAttribute('data-editable')).toBe('false');
        expect(body.textContent).toBe('');
        expect(body.querySelector('.msg__placeholder')).toBeNull();
    });

    it('keeps the hint out of the editor seed and writes nothing on blur', () => {
        const onEditEnd = vi.fn();
        const view = mount({ index: 0, role: 'user', content: '', editing: true }, { onEditEnd });
        const editor = screen.getByTestId('message-content-0');

        // The editor seeds from `message.content` (''), never from the view hint.
        expect(editor.getAttribute('contenteditable')).toBe('true');
        expect(editor.textContent).toBe('');

        fireEvent.blur(editor);
        // Blank commit === the persisted value: no history rewrite, edit closes.
        expect(view.callsOf('chat.message.update')).toEqual([]);
        expect(onEditEnd).toHaveBeenCalledTimes(1);
    });

    it('cancels an untouched editor on Escape and keeps the hint out of a real commit', () => {
        cleanup();
        const escaped = mount({ index: 0, role: 'user', content: '', editing: true });
        fireEvent.keyDown(screen.getByTestId('message-content-0'), { key: 'Escape' });
        expect(escaped.callsOf('chat.message.update')).toEqual([]);

        // Typing real text still commits THAT text only: the placeholder is a
        // view-only node and can never become model content.
        cleanup();
        const typed = mount({ index: 0, role: 'user', content: '', editing: true });
        const editor = screen.getByTestId('message-content-0');
        editor.textContent = 'real text';
        fireEvent.blur(editor);
        expect(typed.callsOf('chat.message.update')).toEqual([{ index: 0, content: 'real text' }]);
    });
});

describe('controlsShouldFloat (the pure sticky gate)', () => {
    // Geometry vocabulary: pinBottom is the list's bottom PADDING edge, and the
    // strip's natural slot is flush with the turn's bottom edge.
    it('stays anchored while the whole turn is still below the fold', () => {
        // Raw CSS sticky would clamp the strip onto the turn's TOP edge here and
        // cover its delete "x" - the exact bug the second clause prevents.
        // Turn [520, 1324], header [520, 542], pin line 400, strip 28.
        expect(controlsShouldFloat(1324, 542, 400, 28)).toBe(false);
    });

    it('floats once the turn end is past the pin line and the header is clear', () => {
        // Turn end 900 is below the pin (500); pin top = 500 - 28 = 472 sits at or
        // below the header's bottom (460), so the strip never covers the row above.
        expect(controlsShouldFloat(900, 460, 500, 28)).toBe(true);
    });

    it('stays anchored when the pinned position would cover the header row', () => {
        // Header bottom 480 is BELOW pin top 472: pinning would paint the strip
        // across the attribution label and its delete affordance.
        expect(controlsShouldFloat(900, 480, 500, 28)).toBe(false);
    });

    it('stays anchored when the turn end is inside the scrollport', () => {
        // 500.4 - 500 is within the 0.5px epsilon: sub-pixel geometry must not
        // flicker the mode on and off.
        expect(controlsShouldFloat(500.4, 300, 500, 28)).toBe(false);
        expect(controlsShouldFloat(501, 300, 500, 28)).toBe(true);
    });

    it('keeps the strip anchored in an environment with no measurable geometry', () => {
        // jsdom reports every rect as 0, so the gate must resolve deterministically
        // to "anchored" (the oracle documents the same behavior at 2977-2978).
        const turnRef = { current: document.createElement('li') };
        const stripRef = { current: document.createElement('div') };
        const rendered = renderWithHarness(
            <ol data-testid="transcript">
                <StickyProbe turnRef={turnRef} stripRef={stripRef} />
            </ol>
        );
        expect(screen.getByTestId('sticky-verdict').textContent).toBe('anchored');
        rendered.unmount();
    });
});

/** Reads the shared gate hook against refs owned by the test. */
function StickyProbe({
    turnRef,
    stripRef
}: {
    turnRef: { current: HTMLElement | null };
    stripRef: { current: HTMLElement | null };
}) {
    const floating = useStickyStrip(turnRef, stripRef);
    return <span data-testid="sticky-verdict">{floating ? 'floating' : 'anchored'}</span>;
}

// ——— T2: fenced-code copy (R2) ————————————————————————————————————————————————

const FENCE = '```ts\nconst a = 1;\nconst b = 2;\n```';

describe('fenced-code copy controls (R2)', () => {
    it('decorates every fence with a labelled button that is OUTSIDE the scrolling pre', () => {
        mount({
            index: 0,
            role: 'assistant',
            content: `${FENCE}\n\n\`\`\`bash\necho hi\n\`\`\``
        });
        const body = screen.getByTestId('message-content-0');
        const shells = body.querySelectorAll('.msg__code');
        expect(shells).toHaveLength(2);

        const first = screen.getByTestId('copy-code-0-0');
        const second = screen.getByTestId('copy-code-0-1');
        expect(first.tagName).toBe('BUTTON');
        expect(first.getAttribute('type')).toBe('button');
        expect(first.getAttribute('aria-label')).toBe('Copy code');
        expect(first.getAttribute('title')).toBe('Copy code');
        expect(first.dataset.copied).toBe('false');
        // The control is a SIBLING of the <pre> (the pre is the scroll container,
        // so a child button would scroll and clip), and the shell positions it.
        const pre = first.previousElementSibling as HTMLElement;
        expect(pre.tagName).toBe('PRE');
        expect(pre.className).toBe('code-block');
        expect(pre.contains(first)).toBe(false);
        expect(pre.parentElement).toBe(first.parentElement);
        expect(second.previousElementSibling?.getAttribute('data-language')).toBe('bash');
        // Both glyphs ship; CSS chooses one by `data-copied`.
        expect(first.querySelector('svg[data-icon="copy"]')).not.toBeNull();
        expect(first.querySelector('svg[data-icon="check"]')).not.toBeNull();
        // The injected controls carry no text, so they cannot contaminate a copy.
        expect(first.textContent).toBe('');
    });

    it('copies exactly that block\'s source, including its inner newlines', async () => {
        vi.useFakeTimers();
        const writeText = stubClipboard('resolve');
        mount({
            index: 0,
            role: 'assistant',
            content: `${FENCE}\n\n\`\`\`bash\necho hi\n\`\`\``
        });

        fireEvent.click(screen.getByTestId('copy-code-0-0'));
        await settle();
        // Both source lines survive exactly, with the fence's own newline between
        // them and no language caption / glyph text.
        expect(writeText).toHaveBeenLastCalledWith('const a = 1;\nconst b = 2;');

        fireEvent.click(screen.getByTestId('copy-code-0-1'));
        await settle();

        // The second button copied ITS block, not the first one's source.
        expect(writeText).toHaveBeenCalledTimes(2);
        expect(writeText).toHaveBeenLastCalledWith('echo hi');
        // Feedback is per button: the first fence's tick is still inside its own
        // 1000 ms hold while the second one starts its own.
        expect(screen.getByTestId('copy-code-0-0').dataset.copied).toBe('true');
        expect(screen.getByTestId('copy-code-0-1').dataset.copied).toBe('true');
    });

    it('pairs fences nested in a blockquote and a list in render order', async () => {
        // `walkTokens` pre-order and the rendered document order must agree for
        // nested blocks too, or a nested fence would copy a later sibling's source.
        const writeText = stubClipboard('resolve');
        mount({
            index: 0,
            role: 'assistant',
            content: [
                '> ```bash',
                '> echo quoted',
                '> ```',
                '',
                '- item',
                '',
                '  ```ts',
                '  const inList = 1;',
                '  ```',
                '',
                '```text',
                'plain tail',
                '```'
            ].join('\n')
        });
        expect(screen.getByTestId('message-content-0').querySelectorAll('.msg__code')).toHaveLength(3);

        fireEvent.click(screen.getByTestId('copy-code-0-0'));
        await settle();
        expect(writeText).toHaveBeenLastCalledWith('echo quoted');

        fireEvent.click(screen.getByTestId('copy-code-0-1'));
        await settle();
        expect(writeText).toHaveBeenLastCalledWith('const inList = 1;');

        fireEvent.click(screen.getByTestId('copy-code-0-2'));
        await settle();
        expect(writeText).toHaveBeenLastCalledWith('plain tail');
    });

    it('copies the FULL source past the renderer\'s 40k cap, in document order', async () => {
        // The harness renderer stops highlighting at MAX_HIGHLIGHT_CHARS = 40_000
        // (harness/src/frontend/ui/markdown.ts), so this fence's DOM text is a
        // TRUNCATED prefix while the fence itself continues. The copy payload must be
        // the Markdown source's full code token, not the rendered node.
        const longSource = `const long = '${'x'.repeat(41_000)}';\nconst tail = 'done';`;
        expect(longSource.length).toBeGreaterThan(40_000);

        const writeText = stubClipboard('resolve');
        mount({
            index: 0,
            role: 'assistant',
            content: `\`\`\`text\n${longSource}\n\`\`\`\n\n\`\`\`ts\nconst short = 2;\n\`\`\``
        });

        const rendered = screen.getByTestId('message-content-0').querySelectorAll('pre.code-block code');
        expect(rendered).toHaveLength(2);
        // The DOM really is the capped prefix: this is the regression the copy
        // control must NOT inherit.
        expect(rendered[0].textContent).toBe(longSource.slice(0, 40_000));
        expect(rendered[0].textContent).not.toBe(longSource);

        fireEvent.click(screen.getByTestId('copy-code-0-0'));
        await settle();
        // Byte-for-byte, every one of the 41k+ characters and its newline.
        expect(writeText.mock.calls[0][0]).toBe(longSource);
        expect(writeText.mock.calls[0][0]).toHaveLength(longSource.length);

        // The next control still pairs with ITS fence, not the long one.
        fireEvent.click(screen.getByTestId('copy-code-0-1'));
        await settle();
        expect(writeText).toHaveBeenLastCalledWith('const short = 2;');
    });

    it('still pairs a no-language fence under the structural guard (T2c)', async () => {
        // Harness output for a bare fence has no data-language and a class-less
        // <code> (auto-highlighting may add spans); the guard must not mistake
        // that legitimate shape for raw HTML.
        const writeText = stubClipboard('resolve');
        mount({
            index: 0,
            role: 'assistant',
            content: ['```', 'plain tail', '```', '', '```ts', 'const x = 1;', '```'].join('\n')
        });
        const body = screen.getByTestId('message-content-0');
        const pres = body.querySelectorAll('pre.code-block');
        expect(pres).toHaveLength(2);
        const buttons = body.querySelectorAll<HTMLButtonElement>('button.msg__code-copy');
        expect(Array.from(buttons, (button) => button.dataset.testid)).toEqual([
            'copy-code-0-0',
            'copy-code-0-1'
        ]);
        expect(buttons[0].previousElementSibling).toBe(pres[0]);
        expect(buttons[1].previousElementSibling).toBe(pres[1]);

        fireEvent.click(buttons[0]);
        await settle();
        expect(writeText).toHaveBeenLastCalledWith('plain tail');
        fireEvent.click(buttons[1]);
        await settle();
        expect(writeText).toHaveBeenLastCalledWith('const x = 1;');
    });

    it('does not hand a raw model-supplied pre the next fence\'s source', async () => {
        // The HTML profile allows <pre>/<code>/class, so a model can emit a
        // `pre.code-block` that the harness never produced. It has no parser token;
        // pairing it by position would give it the real fence's payload.
        const writeText = stubClipboard('resolve');
        mount({
            index: 0,
            role: 'assistant',
            content: '<pre class="code-block"><code>forged</code></pre>\n\n```ts\nconst real = 1;\n```'
        });
        const body = screen.getByTestId('message-content-0');
        expect(body.querySelectorAll('pre.code-block')).toHaveLength(2);
        expect(body.querySelectorAll('.msg__code')).toHaveLength(1);

        const button = screen.getByTestId('copy-code-0-0');
        expect(button.previousElementSibling?.textContent).toBe('const real = 1;');
        fireEvent.click(button);
        await settle();
        expect(writeText).toHaveBeenLastCalledWith('const real = 1;');
    });

    it('does not let a raw pre carrying only a fence PREFIX claim that fence (T2c)', async () => {
        // Confirmed repro: the raw node's text is a strict prefix of the next
        // fence's source, so the old prefix pairing accepted it as a 40k
        // truncation. Only the renderer's actual cap is a legitimate truncation.
        const writeText = stubClipboard('resolve');
        mount({
            index: 0,
            role: 'assistant',
            content: [
                '<pre class="code-block"><code>const real</code></pre>',
                '',
                '```ts',
                'const real = 1;',
                '```',
                '',
                '```bash',
                'echo after',
                '```'
            ].join('\n')
        });
        const body = screen.getByTestId('message-content-0');
        const pres = body.querySelectorAll('pre.code-block');
        expect(pres).toHaveLength(3);
        expect(pres[0].textContent).toBe('const real');
        // The raw node gets no shell and no control; the two real fences do.
        expect(pres[0].closest('.msg__code')).toBeNull();
        const buttons = body.querySelectorAll<HTMLButtonElement>('button.msg__code-copy');
        expect(Array.from(buttons, (button) => button.dataset.testid)).toEqual([
            'copy-code-0-0',
            'copy-code-0-1'
        ]);
        expect(buttons[0].previousElementSibling?.textContent).toBe('const real = 1;');
        expect(buttons[1].previousElementSibling?.textContent).toBe('echo after');

        fireEvent.click(buttons[0]);
        await settle();
        expect(writeText).toHaveBeenLastCalledWith('const real = 1;');
        fireEvent.click(buttons[1]);
        await settle();
        expect(writeText).toHaveBeenCalledTimes(2);
        expect(writeText).toHaveBeenLastCalledWith('echo after');
    });

    it('does not let an equal-text raw pre claim the next fence token (T2c)', async () => {
        // Equality variant of the same repro: the raw text is byte-identical to
        // the fence, but the raw pre never had the renderer's data-language /
        // hljs structure, so it must not advance the token cursor.
        const writeText = stubClipboard('resolve');
        mount({
            index: 0,
            role: 'assistant',
            content: [
                '<pre class="code-block"><code>const real = 1;</code></pre>',
                '',
                '```ts',
                'const real = 1;',
                '```',
                '',
                '```bash',
                'echo after',
                '```'
            ].join('\n')
        });
        const body = screen.getByTestId('message-content-0');
        const pres = body.querySelectorAll('pre.code-block');
        expect(pres).toHaveLength(3);
        expect(pres[0].closest('.msg__code')).toBeNull();
        const buttons = body.querySelectorAll<HTMLButtonElement>('button.msg__code-copy');
        expect(Array.from(buttons, (button) => button.dataset.testid)).toEqual([
            'copy-code-0-0',
            'copy-code-0-1'
        ]);
        expect(buttons[0].previousElementSibling?.textContent).toBe('const real = 1;');
        expect(buttons[1].previousElementSibling?.textContent).toBe('echo after');

        fireEvent.click(buttons[0]);
        await settle();
        expect(writeText).toHaveBeenLastCalledWith('const real = 1;');
        fireEvent.click(buttons[1]);
        await settle();
        expect(writeText).toHaveBeenCalledTimes(2);
        expect(writeText).toHaveBeenLastCalledWith('echo after');
    });

    it('rejects a raw pre that imitates only the hljs code structure (T2c)', async () => {
        // A `<pre><code>` imitation may even use the highlighted class; without
        // the renderer's matching `data-language` label it is still not a fence.
        const writeText = stubClipboard('resolve');
        mount({
            index: 0,
            role: 'assistant',
            content: [
                '<pre class="code-block"><code class="hljs language-typescript">const real = 1;</code></pre>',
                '',
                '```ts',
                'const real = 1;',
                '```'
            ].join('\n')
        });
        const body = screen.getByTestId('message-content-0');
        const pres = body.querySelectorAll('pre.code-block');
        expect(pres).toHaveLength(2);
        expect(pres[0].closest('.msg__code')).toBeNull();
        const buttons = body.querySelectorAll<HTMLButtonElement>('button.msg__code-copy');
        expect(Array.from(buttons, (button) => button.dataset.testid)).toEqual(['copy-code-0-0']);
        expect(buttons[0].previousElementSibling).toBe(pres[1]);
        expect(buttons[0].previousElementSibling?.textContent).toBe('const real = 1;');

        fireEvent.click(buttons[0]);
        await settle();
        expect(writeText).toHaveBeenLastCalledWith('const real = 1;');
    });

    it('adds only its own trusted button; model-emitted buttons stay sanitized away', () => {
        mount({
            index: 0,
            role: 'assistant',
            content: '<button data-testid="evil">do not</button>\n\n```ts\nconst x = 1;\n```'
        });
        const rendered = screen.getByTestId('message-content-0').firstElementChild as HTMLElement;

        // The harness sanitizer forbids <button>; the only button in the reply is
        // the one this package inserted after sanitizing a real fence.
        expect(rendered.querySelector('[data-testid="evil"]')).toBeNull();
        const buttons = rendered.querySelectorAll('button');
        expect(buttons).toHaveLength(1);
        expect(buttons[0].getAttribute('data-testid')).toBe('copy-code-0-0');
        expect(buttons[0].closest('.msg__code')?.querySelector('pre.code-block')).not.toBeNull();
    });

    it('holds the check for 1000 ms, then restores the copy glyph and its name', async () => {
        vi.useFakeTimers();
        stubClipboard('resolve');
        mount({ index: 0, role: 'assistant', content: FENCE });
        const button = screen.getByTestId('copy-code-0-0');

        fireEvent.click(button);
        await settle();
        expect(button.dataset.copied).toBe('true');
        expect(button.getAttribute('aria-label')).toBe('Copied');

        act(() => {
            vi.advanceTimersByTime(COPY_FEEDBACK_MS - 1);
        });
        expect(button.dataset.copied).toBe('true');

        act(() => {
            vi.advanceTimersByTime(1);
        });
        expect(button.dataset.copied).toBe('false');
        expect(button.getAttribute('aria-label')).toBe('Copy code');
    });

    it('never ticks when the clipboard rejects (failure is not success)', async () => {
        stubClipboard('reject');
        mount({ index: 0, role: 'assistant', content: FENCE });
        const button = screen.getByTestId('copy-code-0-0');

        fireEvent.click(button);
        await settle();

        expect(button.dataset.copied).toBe('false');
        expect(button.getAttribute('aria-label')).toBe('Copy code');
    });

    it('restarts the hold on a repeat click and clears it when the turn unmounts', async () => {
        vi.useFakeTimers();
        stubClipboard('resolve');
        const view = mount({ index: 0, role: 'assistant', content: FENCE });
        const button = screen.getByTestId('copy-code-0-0');

        fireEvent.click(button);
        await settle();
        expect(button.dataset.copied).toBe('true');
        expect(vi.getTimerCount()).toBe(1);

        // Click again halfway through: the old hold is cancelled, not stacked.
        act(() => {
            vi.advanceTimersByTime(500);
        });
        fireEvent.click(button);
        await settle();
        act(() => {
            vi.advanceTimersByTime(COPY_FEEDBACK_MS - 1);
        });
        expect(button.dataset.copied).toBe('true');
        expect(vi.getTimerCount()).toBe(1);

        // Unmounting the row must clear that hold (the injected button is not a
        // React child, so the component owns this cleanup explicitly).
        view.unmount();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps code copy available while history-mutating controls are hidden', () => {
        // R2: copying code is read-only. A save/rewrite owns the message chrome,
        // but the fence's own control is not a history action and stays usable.
        mount({ index: 2, role: 'assistant', content: FENCE }, { showControls: false });
        expect(screen.queryByTestId('copy-message-2')).toBeNull();
        expect(screen.queryByTestId('turn-controls-2')).toBeNull();
        expect(screen.getByTestId('copy-code-2-0')).not.toBeNull();
    });

    it('activates copy from a mouse click AND from Enter/Space without starting an edit', async () => {
        const writeText = stubClipboard('resolve');
        const onEditStart = vi.fn();
        mount({ index: 3, role: 'assistant', content: FENCE }, { onEditStart });
        const button = screen.getByTestId('copy-code-3-0');
        const source = 'const a = 1;\nconst b = 2;';

        // The delegated click consumes its own event before `openEditor` can run.
        fireEvent.click(button);
        await settle();
        expect(writeText).toHaveBeenLastCalledWith(source);
        expect(onEditStart).not.toHaveBeenCalled();

        // Enter and Space really invoke the copy. The Markdown wrapper's delegated
        // key handler preventDefaults them (so a real browser cannot synthesize a
        // second, native click); `false` is the dispatch result proving the default
        // was cancelled.
        expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(false);
        await settle();
        expect(writeText).toHaveBeenCalledTimes(2);
        expect(writeText).toHaveBeenLastCalledWith(source);

        expect(fireEvent.keyDown(button, { key: ' ' })).toBe(false);
        await settle();
        expect(writeText).toHaveBeenCalledTimes(3);
        expect(writeText).toHaveBeenLastCalledWith(source);

        // R2: copying never opens the editor on either input path.
        expect(onEditStart).not.toHaveBeenCalled();
    });
});

// ——— T2b: accessibility structure of the editable bubble ————————————————————
//
// ARIA `button` makes every descendant presentational: the injected Copy code
// buttons (and Markdown links / GFM task checkboxes) disappear from the a11y tree.
// The bubble is a labelled, focusable group instead, so these roles must remain
// queryable THROUGH the bubble.
describe('bubble accessibility structure (no nested ARIA button)', () => {
    const CONTENT = '[docs](https://example.com)\n\n- [ ] pending task\n\n```ts\nconst x = 1;\n```';

    it('exposes copy buttons, links and task checkboxes instead of hiding them in a button', () => {
        // `onEditStart` is what makes the body editable; without it the keyboard
        // shortcut/tab stop are intentionally absent.
        mount({ index: 0, role: 'assistant', content: CONTENT }, { onEditStart: vi.fn() });
        const body = screen.getByTestId('message-content-0');

        expect(body.getAttribute('role')).toBe('group');
        expect(body.getAttribute('aria-label')).toBe('Message body');
        expect(body.getAttribute('aria-keyshortcuts')).toBe('Enter Space');
        expect(body.tabIndex).toBe(0);
        // No ARIA-button ancestor anywhere over the injected controls.
        expect(body.closest('[role="button"]')).toBeNull();

        expect(within(body).getByRole('button', { name: 'Copy code' })).toBe(
            screen.getByTestId('copy-code-0-0')
        );
        const link = within(body).getByRole('link', { name: 'docs' });
        expect(link.getAttribute('href')).toBe('https://example.com');
        const checkbox = within(body).getByRole('checkbox') as HTMLInputElement;
        expect(checkbox.disabled).toBe(true);
        expect(checkbox.checked).toBe(false);
    });

    it('keeps Enter/Space editing on the body but leaves descendant keys to the descendant', () => {
        const onEditStart = vi.fn();
        mount({ index: 4, role: 'assistant', content: CONTENT }, { onEditStart });
        const body = screen.getByTestId('message-content-4');

        // The container itself is still the keyboard edit affordance.
        fireEvent.keyDown(body, { key: 'Enter' });
        fireEvent.keyDown(body, { key: ' ' });
        expect(onEditStart.mock.calls).toEqual([
            [4, null],
            [4, null]
        ]);

        onEditStart.mockClear();
        // A link's Enter must keep its native activation (not be preventDefault-ed
        // into the editor); the copy button consumes its own key and never edits.
        const link = within(body).getByRole('link', { name: 'docs' });
        expect(fireEvent.keyDown(link, { key: 'Enter' })).toBe(true);
        const copy = within(body).getByRole('button', { name: 'Copy code' });
        expect(fireEvent.keyDown(copy, { key: 'Enter' })).toBe(false);
        // The click a browser synthesizes after a link's Enter (and a direct click)
        // belongs to the link: it must not remount the bubble into the editor.
        fireEvent.click(link);
        fireEvent.click(copy);
        expect(onEditStart).not.toHaveBeenCalled();
    });
});

// ——— T2: message copy feedback (R3) —————————————————————————————————————————

describe('message copy feedback (R3)', () => {
    it('ticks only on a successful copy, holds 1000 ms, then reverts to the copy glyph', async () => {
        vi.useFakeTimers();
        mount({ index: 5, role: 'assistant', content: 'reply' }, {}, { copyResult: true });
        const button = screen.getByTestId('copy-message-5');
        expect(button.dataset.copied).toBe('false');

        fireEvent.click(button);
        await settle();
        expect(button.dataset.copied).toBe('true');
        expect(button.getAttribute('aria-label')).toBe('Copied');
        expect(button.querySelector('svg[data-icon="check"]')).not.toBeNull();

        act(() => {
            vi.advanceTimersByTime(COPY_FEEDBACK_MS - 1);
        });
        expect(button.dataset.copied).toBe('true');

        act(() => {
            vi.advanceTimersByTime(1);
        });
        expect(button.dataset.copied).toBe('false');
        expect(button.getAttribute('aria-label')).toBe('Copy message');
        expect(button.querySelector('svg[data-icon="copy"]')).not.toBeNull();
    });

    it('stays on the copy glyph when the command reports a failed copy', async () => {
        mount({ index: 5, role: 'assistant', content: 'reply' }, {}, { copyResult: false });
        const button = screen.getByTestId('copy-message-5');

        fireEvent.click(button);
        await settle();

        expect(button.dataset.copied).toBe('false');
        expect(button.getAttribute('aria-label')).toBe('Copy message');
    });
});
