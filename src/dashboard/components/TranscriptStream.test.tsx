// TranscriptStream: what the log paints, in which order, and with which ids.
//
// Coverage comes from the oracle's render sites (src/components/ChatAssistantApp.tsx
// 4900-5073): the system-prompt draft row that leads an unstarted chat, the
// persisted turns, the pending user bubble, the streaming assistant row (three
// dots until the FIRST token), and the empty state. Every expectation is an exact
// value.
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    CHAT_COLLAPSED_TURNS_STATE,
    CHAT_EDITING_INDEX_STATE,
    CHAT_MESSAGE_ADD_COMMAND,
    CHAT_MESSAGE_COPY_COMMAND,
    CHAT_STATUS_STATE,
    CHAT_STREAMING_STATE,
    CHAT_STREAMING_TURN_SENTINEL,
    CHAT_SYSTEM_BEGIN_COMMAND,
    CHAT_SYSTEM_DRAFT_STATE,
    CHAT_SYSTEM_SAVE_COMMAND,
    CHAT_TURN_TOGGLE_COMMAND,
    CHAT_TURNS_STATE,
    type ChatStatus,
    type ChatTurn
} from '../contract';
import { COPY_FEEDBACK_MS } from '../copy';
import { TranscriptStream, SYSTEM_SAVE_FLASH_MS } from './TranscriptStream';
import { makeTurn, renderWithHarness } from './test-harness';

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

const CATALOG = ['vultr/coder', 'modal/glm-5.3-flash'];
const LABELS = ['coder (vultr)', 'glm-5.3-flash (modal)'];

/** Seed the provider pair every attribution goes through. */
const providerSeed = { models: CATALOG, providerCatalog: CATALOG, providerLabels: LABELS, model: 'vultr/coder' };

describe('the transcript container', () => {
    it('is a live region declared at mount, before any text arrives', () => {
        renderWithHarness(<TranscriptStream />, providerSeed);
        const list = screen.getByTestId('transcript');
        expect(list.tagName).toBe('OL');
        expect(list.getAttribute('role')).toBe('log');
        expect(list.getAttribute('aria-live')).toBe('polite');
        expect(list.getAttribute('aria-atomic')).toBe('false');
        expect(list.getAttribute('aria-relevant')).toBe('additions text');
    });
});

describe('empty state', () => {
    it('invites the first chat and still leads with the empty system prompt row', () => {
        renderWithHarness(<TranscriptStream />, providerSeed);
        expect(screen.getByTestId('empty-chat-state').textContent).toBe(
            'Start a conversationAsk the assistant anything to create your first chat.'
        );
        // The draft turn renders even with no text, showing the literal placeholder.
        expect(screen.getByTestId('system-prompt-turn')).not.toBeNull();
        expect(screen.getByTestId('system-prompt-value').textContent).toBe('no prompt');
        expect(screen.getByTestId('system-prompt-value').getAttribute('data-empty')).toBe('true');
        // Nothing to copy yet, so the draft strip is absent.
        expect(screen.queryByTestId('copy-system-prompt')).toBeNull();
    });

    it('shows the saved draft instead of the placeholder once text exists', () => {
        renderWithHarness(<TranscriptStream />, { ...providerSeed, systemDraft: 'Be terse.' });
        expect(screen.getByTestId('system-prompt-value').textContent).toBe('Be terse.');
        expect(screen.getByTestId('system-prompt-value').getAttribute('data-empty')).toBe('false');
        expect(screen.getByTestId('copy-system-prompt')).not.toBeNull();
    });

    it('copies the draft through the -1 sentinel and ticks only on success (R3)', async () => {
        vi.useFakeTimers();
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            systemDraft: 'Be terse.'
        });
        const button = screen.getByTestId('copy-system-prompt');

        fireEvent.click(button);
        await act(async () => {
            await Promise.resolve();
        });

        // The draft is the system-prompt DRAFT turn at the command's -1 sentinel,
        // and the tick comes from the command's truthful `true`.
        expect(view.callsOf(CHAT_MESSAGE_COPY_COMMAND)).toEqual([-1]);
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
        expect(button.getAttribute('aria-label')).toBe('Copy system prompt');
    });

    it('stays on the copy glyph when the draft copy reports failure', async () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            systemDraft: 'Be terse.',
            copyResult: false
        });
        const button = screen.getByTestId('copy-system-prompt');

        fireEvent.click(button);
        await act(async () => {
            await Promise.resolve();
        });

        expect(view.callsOf(CHAT_MESSAGE_COPY_COMMAND)).toEqual([-1]);
        expect(button.dataset.copied).toBe('false');
        expect(button.getAttribute('aria-label')).toBe('Copy system prompt');
    });

    it('yields the draft row to a persisted leading system turn', () => {
        const turns: ChatTurn[] = [makeTurn(0, 'system', 'You are helpful.')];
        renderWithHarness(<TranscriptStream />, { ...providerSeed, turns, systemDraft: 'You are helpful.' });
        expect(screen.queryByTestId('system-prompt-turn')).toBeNull();
        expect(screen.getByTestId('message-turn-0')).not.toBeNull();
    });

    it('opens the prompt editor through chat.system.begin', () => {
        const view = renderWithHarness(<TranscriptStream />, { ...providerSeed, systemDraft: 'Be terse.' });
        fireEvent.click(screen.getByTestId('system-prompt-value'));
        expect(view.callsOf(CHAT_SYSTEM_BEGIN_COMMAND)).toEqual([undefined]);
    });
});

// ——— issue 0001: the draft row folds through its own -1 sentinel ————————————
//
// The draft is NOT a `chat.turns` row (plugins/core.ts `buildTurns` excludes it),
// so its fold identity is the -1 sentinel inside `chat.collapsedTurns`
// (plugins/system-prompt.ts:14-19, contract.ts:483-492). The row must behave
// exactly like a settled folded turn: same label-button affordance, same one-line
// preview on the label line, same hidden body, same hidden copy strip.
describe('system prompt draft collapse (issue 0001)', () => {
    it('labels the draft with a real toggle control that folds once at -1', () => {
        const view = renderWithHarness(<TranscriptStream />, { ...providerSeed, systemDraft: 'Be terse.' });
        const row = screen.getByTestId('system-prompt-turn');
        const label = screen.getByTestId('collapse-system-prompt-message');

        expect(row.getAttribute('data-collapsed')).toBe('false');
        expect(label.tagName).toBe('BUTTON');
        expect(label.getAttribute('aria-expanded')).toBe('true');
        expect(label.getAttribute('aria-label')).toBe('Collapse system prompt');
        expect(label.getAttribute('title')).toBe('Collapse system prompt');

        fireEvent.click(label);
        // EXACTLY one dispatch: the label's own click must not be repeated by the
        // header's blank-space handler through bubbling (the `closest('button')`
        // guard StreamingTurn already uses).
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([-1]);
    });

    it('toggles from the blank header space too, exactly once', () => {
        const view = renderWithHarness(<TranscriptStream />, { ...providerSeed, systemDraft: 'Be terse.' });
        const head = screen.getByTestId('system-prompt-turn').querySelector('.msg__head') as HTMLElement;
        fireEvent.click(head);
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([-1]);
    });

    it('paints a seeded fold as label + first-line preview, with no body or copy strip', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            systemDraft: 'first line\nsecond line',
            collapsedTurns: [-1]
        });
        const row = screen.getByTestId('system-prompt-turn');

        expect(row.getAttribute('data-collapsed')).toBe('true');
        // The WHOLE body is gone, full text included: only the label + preview remain.
        expect(screen.queryByTestId('system-prompt-value')).toBeNull();
        expect(row.textContent).toBe('systemfirst line');
        expect(screen.getByTestId('system-prompt-preview').textContent).toBe('first line');
        const label = screen.getByTestId('collapse-system-prompt-message');
        expect(label.getAttribute('aria-expanded')).toBe('false');
        expect(label.getAttribute('aria-label')).toBe('Expand system prompt');
        expect(label.getAttribute('title')).toBe('Expand system prompt');
        // The preview is the same unfold control and carries the same name.
        expect(screen.getByTestId('system-prompt-preview').getAttribute('title')).toBe(
            'Expand system prompt'
        );
        // A settled folded row hides its copy/actions strip; the draft matches.
        expect(screen.queryByTestId('copy-system-prompt')).toBeNull();

        // The preview is the unfold control, exactly like a settled turn's.
        fireEvent.click(screen.getByTestId('system-prompt-preview'));
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([-1]);
    });

    it('keeps the no-prompt literal as the folded preview of an empty draft', () => {
        renderWithHarness(<TranscriptStream />, { ...providerSeed, collapsedTurns: [-1] });
        const row = screen.getByTestId('system-prompt-turn');
        expect(row.getAttribute('data-collapsed')).toBe('true');
        // The empty draft still fills the label line: the row keeps height and a
        // visible click target (the same trap issue 0002 fixes for blank turns).
        expect(row.textContent).toBe('systemno prompt');
        expect(screen.getByTestId('system-prompt-preview').textContent).toBe('no prompt');
        expect(screen.queryByTestId('system-prompt-value')).toBeNull();
    });

    it('previews the first NON-BLANK line, not a leading blank line', () => {
        // Issue 0001 polish (NIT): a prompt may open with a blank line (a formatting
        // habit, or a copied block). Blindly taking line 0 painted an EMPTY preview
        // button, the same invisible row issue 0002 fixes for blank turns.
        renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            systemDraft: '\n   \nSecond line wins\nthird line',
            collapsedTurns: [-1]
        });
        const row = screen.getByTestId('system-prompt-turn');
        expect(row.getAttribute('data-collapsed')).toBe('true');
        expect(screen.getByTestId('system-prompt-preview').textContent).toBe('Second line wins');
        expect(row.textContent).toBe('systemSecond line wins');
        expect(screen.queryByTestId('system-prompt-value')).toBeNull();
    });

    it('never folds the draft when its copy control is clicked', () => {
        const view = renderWithHarness(<TranscriptStream />, { ...providerSeed, systemDraft: 'Be terse.' });
        fireEvent.click(screen.getByTestId('copy-system-prompt'));
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([]);
    });

    it('unfolds to the body, and to the open editor while chat.editingSystem is true', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            systemDraft: 'Be terse.',
            editingSystem: true,
            collapsedTurns: [-1]
        });
        expect(screen.queryByTestId('system-prompt-value')).toBeNull();

        act(() => {
            view.write<readonly number[]>(CHAT_COLLAPSED_TURNS_STATE, []);
        });

        const editor = screen.getByTestId('system-prompt-value');
        expect(editor.getAttribute('contenteditable')).toBe('true');
        expect(editor.textContent).toBe('Be terse.');
        expect(screen.getByTestId('system-prompt-turn').getAttribute('data-collapsed')).toBe('false');
    });

    it('folds right after a blur commit without losing the typed prompt (F6)', () => {
        // The gap the issue's acceptance asks about: folding while the draft editor
        // is open. The blur shown here is the browser's real order for the click's
        // focus change (blur -> commit -> click -> toggle), so the save must carry
        // the TYPED text exactly once before the row collapses, and the collapsed
        // row must hide the editor while previewing that same text.
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            systemDraft: 'Be terse.',
            editingSystem: true
        });
        const editor = screen.getByTestId('system-prompt-value');
        expect(editor.getAttribute('contenteditable')).toBe('true');
        expect(editor.textContent).toBe('Be terse.');

        editor.textContent = 'Typed while editing.';
        fireEvent.blur(editor);
        // The blur commit published the DOM text and asked the plugin to save once.
        expect(view.callsOf(CHAT_SYSTEM_SAVE_COMMAND)).toEqual([undefined]);
        expect(view.read<string>(CHAT_SYSTEM_DRAFT_STATE)).toBe('Typed while editing.');

        fireEvent.click(screen.getByTestId('collapse-system-prompt-message'));

        // One toggle at the draft sentinel, one save, and the typed draft intact.
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([-1]);
        expect(view.callsOf(CHAT_SYSTEM_SAVE_COMMAND)).toEqual([undefined]);
        expect(view.read<string>(CHAT_SYSTEM_DRAFT_STATE)).toBe('Typed while editing.');

        // The row is folded: no editor/body, and the preview carries the typed text.
        const row = screen.getByTestId('system-prompt-turn');
        expect(row.getAttribute('data-collapsed')).toBe('true');
        expect(screen.queryByTestId('system-prompt-value')).toBeNull();
        expect(screen.getByTestId('system-prompt-preview').textContent).toBe(
            'Typed while editing.'
        );
    });
});

describe('system prompt save feedback', () => {
    it('pulses the system turn green after a successful save and clears the flag', async () => {
        vi.useFakeTimers();
        renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            systemDraft: 'Be terse.',
            editingSystem: true
        });
        const editor = screen.getByTestId('system-prompt-value');
        const list = screen.getByTestId('transcript');

        editor.textContent = 'Persisted prompt';
        fireEvent.blur(editor);
        // The save command resolves true (test-harness), which starts the pulse.
        await act(async () => {
            await Promise.resolve();
        });
        expect(list.getAttribute('data-saved')).toBe('true');

        act(() => {
            vi.advanceTimersByTime(SYSTEM_SAVE_FLASH_MS);
        });
        expect(list.getAttribute('data-saved')).toBe('false');
    });
});

describe('persisted turns', () => {
    it('renders every turn in order with its role rail and attribution', async () => {
        const turns = [
            makeTurn(0, 'system', 'You are helpful.'),
            makeTurn(1, 'user', 'What is 2+2?'),
            makeTurn(2, 'assistant', 'It is 4.')
        ];
        renderWithHarness(<TranscriptStream />, { ...providerSeed, turns });
        expect(screen.getByTestId('message-turn-0').className).toBe('msg msg--system');
        expect(screen.getByTestId('message-turn-1').className).toBe('msg msg--user');
        expect(screen.getByTestId('message-turn-2').className).toBe('msg msg--assistant');
        // The label resolves through the provider's aligned labels, not the raw id.
        await waitFor(() => expect(screen.getByTestId('message-model-2').textContent).toBe('coder (vultr)'));
        expect(screen.getByTestId('message-label-1').textContent).toBe('user');
        expect(screen.getByTestId('message-content-2').textContent).toBe('It is 4.');
    });

    it('folds a collapsed turn to its label plus the first line, and expands on the preview', () => {
        const turns = [makeTurn(0, 'assistant', 'first line\nsecond line', { collapsed: true })];
        const view = renderWithHarness(<TranscriptStream />, { ...providerSeed, turns });
        expect(screen.getByTestId('message-preview-0').textContent).toBe('first line');
        expect(screen.queryByTestId('message-content-0')).toBeNull();
        fireEvent.click(screen.getByTestId('message-preview-0'));
        expect(view.callsOf('chat.turn.toggle')).toEqual([0]);
    });

    // ——— issue 0002: a `+`-added blank row is pointer-reopenable ——————————————
    it('opens the editor of a blank added turn from its body click', () => {
        // The `+` command appends `{ content: '', included: false }` (transcript.ts
        // 307-317): the body paints no text, so the old zero-height box had no hit
        // area after the auto-opened editor closed. The marker + placeholder make
        // it a visible click target; jsdom cannot prove the painted box, but it can
        // prove the pointer path reaches the store cell.
        const turns = [makeTurn(0, 'user', '')];
        const view = renderWithHarness(<TranscriptStream />, { ...providerSeed, turns });
        const body = screen.getByTestId('message-content-0');
        expect(body.getAttribute('data-empty')).toBe('true');
        expect(body.getAttribute('data-editable')).toBe('true');

        fireEvent.click(body);
        expect(view.read<number | null>(CHAT_EDITING_INDEX_STATE)).toBe(0);
        // The mounted editor is seeded from the wire value: '' — never the hint.
        const editor = screen.getByTestId('message-content-0');
        expect(editor.getAttribute('contenteditable')).toBe('true');
        expect(editor.textContent).toBe('');
    });

    it('keeps one editor across the whole list and routes the commit to chat.message.update', async () => {
        const turns = [
            makeTurn(0, 'user', 'question one'),
            makeTurn(1, 'user', 'question two')
        ];
        const view = renderWithHarness(<TranscriptStream />, { ...providerSeed, turns });

        fireEvent.click(screen.getByTestId('message-content-1'));
        // The one-editor rule is store state, not row state.
        expect(view.read<number | null>(CHAT_EDITING_INDEX_STATE)).toBe(1);
        const editor = screen.getByTestId('message-content-1');
        expect(editor.getAttribute('contenteditable')).toBe('true');
        // Every OTHER row's mutation chrome is greyed but still rendered.
        expect((screen.getByTestId('copy-message-0') as HTMLButtonElement).disabled).toBe(true);

        editor.textContent = 'edited question';
        fireEvent.blur(editor);
        await waitFor(() =>
            expect(view.callsOf('chat.message.update')).toEqual([{ index: 1, content: 'edited question' }])
        );
        expect(view.read<number | null>(CHAT_EDITING_INDEX_STATE)).toBeNull();
        expect(screen.getByTestId('message-content-1').getAttribute('contenteditable')).toBeNull();
    });

    it('cancels an abandoned edit on Escape without any history rewrite', async () => {
        const turns = [makeTurn(0, 'user', 'persisted')];
        const view = renderWithHarness(<TranscriptStream />, { ...providerSeed, turns });
        fireEvent.click(screen.getByTestId('message-content-0'));
        const editor = screen.getByTestId('message-content-0');
        editor.textContent = 'half typed junk';
        fireEvent.keyDown(editor, { key: 'Escape' });
        expect(view.callsOf('chat.message.update')).toEqual([]);
        expect(view.read<number | null>(CHAT_EDITING_INDEX_STATE)).toBeNull();
        // The keyed remount restored the persisted text (React cannot un-mutate a
        // contentEditable node, so this is the only reliable revert).
        await waitFor(() =>
            expect(screen.getByTestId('message-content-0').textContent).toBe('persisted')
        );
    });
});

describe('in-flight turns', () => {
    it('renders the pending user bubble verbatim and no controls for it', () => {
        renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            pending: { text: 'What is 2+2?', at: 1767225600000 }
        });
        expect(screen.getByTestId('pending-user-message').textContent).toBe('What is 2+2?');
        // In-flight turns carry no controls panel, hence no chevrons either.
        expect(screen.queryAllByTestId(/turn-controls-/)).toHaveLength(0);
        // And the empty-state card is gone: something IS happening.
        expect(screen.queryByTestId('empty-chat-state')).toBeNull();
    });

    it('shows the three-dot loading state until the first streamed token', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            status: 'sending',
            streaming: '',
            pending: { text: 'What is 2+2?', at: 1767225600000 }
        });
        const loading = screen.getByTestId('streaming-loading');
        expect(loading.getAttribute('role')).toBe('status');
        expect(loading.querySelectorAll('.msg__dot')).toHaveLength(3);
        expect(screen.queryByTestId('streaming-message')).toBeNull();

        act(() => {
            view.write<string>(CHAT_STREAMING_STATE, 'It is');
        });
        // The first token REPLACES the dots; the two states never coexist.
        expect(screen.queryByTestId('streaming-loading')).toBeNull();
        expect(screen.getByTestId('streaming-message').textContent).toBe('It is');
    });

    it('streams plain text, with no markdown interpretation', () => {
        renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            status: 'streaming',
            streaming: '**four**\n\n`2 + 2`',
            // A send owns its pending bubble for the whole stream; the tail row is
            // surface-local and proves the stream started here through it.
            pending: { text: 'What is 2+2?', at: 1767225600000 }
        });
        const bubble = screen.getByTestId('streaming-message');
        expect(bubble.textContent).toBe('**four**\n\n`2 + 2`');
        expect(bubble.childNodes).toHaveLength(1);
    });

    it('attributes the streaming row with the producing model', async () => {
        renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            status: 'sending',
            streaming: '',
            pending: { text: 'What is 2+2?', at: 1767225600000 }
        });
        await waitFor(() => expect(screen.getByTestId('streaming-message-model').textContent).toBe('coder (vultr)'));
    });

    it('offers collapse WHILE the reply is still arriving', () => {
        // No generation-time restriction: the streaming row's label is a real
        // toggle, addressed by the live sentinel because the turn has no index yet.
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            status: 'streaming',
            streaming: 'partial answer',
            pending: { text: 'What is 2+2?', at: 1767225600000 }
        });
        const toggle = screen.getByTestId('collapse-streaming-message');
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        fireEvent.click(toggle);
        expect(view.callsOf('chat.turn.toggle')).toEqual([CHAT_STREAMING_TURN_SENTINEL]);
    });

    it('folds the live reply to its label plus a one-line preview', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            status: 'streaming',
            streaming: 'first line\nsecond line',
            pending: { text: 'What is 2+2?', at: 1767225600000 },
            collapsedTurns: [CHAT_STREAMING_TURN_SENTINEL]
        });
        expect(screen.queryByTestId('streaming-message')).toBeNull();
        expect(screen.queryByTestId('streaming-loading')).toBeNull();
        expect(screen.getByTestId('streaming-message-preview').textContent).toBe('first line');
        expect(screen.getByTestId('collapse-streaming-message').getAttribute('aria-expanded')).toBe('false');
        // The preview expands it again, exactly like a settled folded turn.
        fireEvent.click(screen.getByTestId('streaming-message-preview'));
        expect(view.callsOf('chat.turn.toggle')).toEqual([CHAT_STREAMING_TURN_SENTINEL]);
    });

    it('renders neither pending nor streaming row when nothing is in flight', () => {
        renderWithHarness(<TranscriptStream />, providerSeed);
        expect(screen.queryByTestId('pending-user-turn')).toBeNull();
        expect(screen.queryByTestId('streaming-turn')).toBeNull();
    });
});

describe('control suppression while the record is being rewritten', () => {
    it('hides mutation controls while chat.status is saving, but keeps the rows', () => {
        const turns = [makeTurn(0, 'user', 'question')];
        renderWithHarness(<TranscriptStream />, { ...providerSeed, turns, status: 'saving' });
        expect(screen.getByTestId('message-turn-0')).not.toBeNull();
        expect(screen.getByTestId('message-content-0')).not.toBeNull();
        expect(screen.queryByTestId('copy-message-0')).toBeNull();
        expect(screen.queryByTestId('delete-message-0')).toBeNull();
    });

    it('hides the chrome of every non-target row while a regeneration owns the record', () => {
        // The regeneration will write the snapshot it captured at the start, so the
        // visible surface must not offer a delete/edit/role/add that would be
        // reverted. The target itself is the live row, which carries no chrome.
        const turns = [
            makeTurn(0, 'user', 'question'),
            makeTurn(1, 'assistant', 'old answer')
        ];
        renderWithHarness(
            // ChatStage passes `showControls={status !== 'saving'}`, which is true
            // while a regeneration streams; the transcript must still hide the
            // mutating chrome, so the regeneration gate overrides that prop.
            <TranscriptStream showControls />,
            {
                ...providerSeed,
                turns,
                status: 'sending',
                streaming: 'NEW ANSWER',
                regeneratingIndex: 1
            }
        );
        expect(screen.getByTestId('regenerating-turn')).not.toBeNull();
        expect(screen.getByTestId('message-content-0')).not.toBeNull();
        expect(screen.queryByTestId('copy-message-0')).toBeNull();
        expect(screen.queryByTestId('delete-message-0')).toBeNull();
        expect(screen.queryByTestId('switch-message-0')).toBeNull();
    });
});

describe('in-place regeneration (W3)', () => {
    const turns: readonly ChatTurn[] = [
        makeTurn(0, 'user', 'question one'),
        makeTurn(1, 'assistant', 'old answer'),
        makeTurn(2, 'user', 'question two'),
        makeTurn(3, 'assistant', 'later answer')
    ];

    it('paints the live replacement at the target index and keeps later turns mounted', async () => {
        renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            turns,
            status: 'sending',
            streaming: 'NEW ANSWER',
            regeneratingIndex: 1
        });

        // DOM order: the target position holds the regeneration row; the tail row
        // is suppressed and the two later turns are still there, unchanged.
        const ordered = screen
            .getAllByTestId(/^(?:message-turn-\d+|regenerating-turn)$/)
            .map((element) => element.getAttribute('data-testid'));
        expect(ordered).toEqual([
            'message-turn-0',
            'regenerating-turn',
            'message-turn-2',
            'message-turn-3'
        ]);
        const live = screen.getByTestId('regenerating-turn');
        expect(live.className).toBe('msg msg--assistant');
        expect(live.getAttribute('data-index')).toBe('1');
        expect(live.getAttribute('data-phase')).toBe('regenerating');
        expect(screen.getByTestId('regenerating-message').textContent).toBe('NEW ANSWER');
        // The provider labels resolve asynchronously (useModelLabels); the live row
        // must end on the same "base (provider)" label a persisted turn prints.
        await waitFor(() =>
            expect(screen.getByTestId('regenerating-message-model').textContent).toBe(
                'coder (vultr)'
            )
        );
        expect(screen.queryByTestId('message-turn-1')).toBeNull();
        expect(screen.queryByTestId('streaming-turn')).toBeNull();
        expect(screen.queryByTestId('pending-user-turn')).toBeNull();
        expect(screen.getByTestId('message-content-2').textContent).toBe('question two');
        expect(screen.getByTestId('message-content-3').textContent).toBe('later answer');
    });

    it('shows the three-dot loading state until the first regenerated token', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            turns,
            status: 'sending',
            streaming: '',
            regeneratingIndex: 1
        });
        expect(screen.getByTestId('regenerating-loading').getAttribute('role')).toBe('status');
        expect(screen.getByTestId('regenerating-loading').querySelectorAll('.msg__dot')).toHaveLength(3);
        expect(screen.queryByTestId('regenerating-message')).toBeNull();
        expect(screen.queryByTestId('streaming-loading')).toBeNull();

        act(() => {
            view.write<string>(CHAT_STREAMING_STATE, 'first token');
        });
        expect(screen.queryByTestId('regenerating-loading')).toBeNull();
        expect(screen.getByTestId('regenerating-message').textContent).toBe('first token');
    });

    it('folds the live replacement through the REAL target index, not the tail sentinel', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            turns,
            status: 'sending',
            streaming: 'NEW ANSWER',
            regeneratingIndex: 1
        });

        fireEvent.click(screen.getByTestId('collapse-regenerating-message'));
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([1]);
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).not.toContain(
            CHAT_STREAMING_TURN_SENTINEL
        );
    });

    it('folds to a one-line preview while regenerating', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            turns,
            status: 'sending',
            streaming: 'first line\nsecond line',
            regeneratingIndex: 1,
            collapsedTurns: [1]
        });
        expect(screen.queryByTestId('regenerating-message')).toBeNull();
        expect(screen.getByTestId('regenerating-message-preview').textContent).toBe('first line');
        expect(screen.getByTestId('collapse-regenerating-message').getAttribute('aria-expanded')).toBe(
            'false'
        );
        fireEvent.click(screen.getByTestId('regenerating-message-preview'));
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([1]);
    });

    it('keeps the tail streaming row for a send that started on this surface', () => {
        renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            turns,
            status: 'sending',
            streaming: 'partial reply',
            pending: { text: 'What is 2+2?', at: 1767225600000 }
        });
        expect(screen.getByTestId('streaming-turn')).not.toBeNull();
        expect(screen.getByTestId('streaming-message').textContent).toBe('partial reply');
        expect(screen.queryByTestId('regenerating-turn')).toBeNull();
    });

    it('does not paint a phantom tail row when a background generation outlives its surface', () => {
        // Session switch: core clears pending/streaming/regeneratingIndex, but the
        // background generation keeps `chat.status` at 'sending' until it settles.
        // The newly opened chat must not show a blank three-dot assistant row.
        renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            turns,
            status: 'sending',
            pending: null,
            regeneratingIndex: null
        });
        expect(screen.queryByTestId('streaming-turn')).toBeNull();
        expect(screen.queryByTestId('streaming-loading')).toBeNull();
        expect(screen.queryByTestId('regenerating-turn')).toBeNull();
    });

    it('regenerates the last block without adding a tail row', () => {
        renderWithHarness(<TranscriptStream />, {
            ...providerSeed,
            turns,
            status: 'sending',
            streaming: 'NEW LAST',
            regeneratingIndex: 3
        });
        expect(screen.getByTestId('regenerating-turn').getAttribute('data-index')).toBe('3');
        expect(screen.queryByTestId('message-turn-3')).toBeNull();
        expect(screen.queryByTestId('streaming-turn')).toBeNull();
        expect(screen.getByTestId('regenerating-message').textContent).toBe('NEW LAST');
    });
});

describe('the add-turn control', () => {
    const active = { ...providerSeed, activeSessionId: 'conv-1' };

    it('is the final row, labels the alternating role and dispatches chat.message.add', () => {
        const turns = [makeTurn(1, 'assistant', 'An answer')];
        const view = renderWithHarness(<TranscriptStream />, { ...active, turns });
        const button = screen.getByTestId('add-message');

        // The control is the LAST child of the log; the button inside it carries
        // the accessible name the current transcript implies.
        expect(screen.getByTestId('transcript').lastElementChild?.className).toBe('stream__add');
        expect(screen.getByTestId('transcript').lastElementChild?.contains(button)).toBe(true);
        expect(button.getAttribute('aria-label')).toBe('Add user message');
        expect(button.getAttribute('title')).toBe('Add user message');
        expect(button.querySelector('svg[data-icon="plus"]')).not.toBeNull();

        fireEvent.click(button);
        expect(view.callsOf(CHAT_MESSAGE_ADD_COMMAND)).toEqual([undefined]);
    });

    it('alternates the label after a user turn and starts with user on an empty transcript', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...active,
            turns: [makeTurn(0, 'user', 'A question')]
        });
        expect(screen.getByTestId('add-message').getAttribute('aria-label')).toBe(
            'Add assistant message'
        );

        act(() => {
            view.write<readonly ChatTurn[]>(CHAT_TURNS_STATE, []);
        });
        expect(screen.getByTestId('add-message').getAttribute('aria-label')).toBe(
            'Add user message'
        );
    });

    it('is absent on the new-chat surface', () => {
        renderWithHarness(<TranscriptStream />, { ...providerSeed, activeSessionId: null });
        expect(screen.queryByTestId('add-message')).toBeNull();
    });

    it('is absent while saving or sending/streaming, but stays while a row editor is open', () => {
        const turns = [makeTurn(0, 'user', 'question')];
        const saving = renderWithHarness(<TranscriptStream />, {
            ...active,
            turns,
            status: 'saving'
        });
        expect(saving.queryByTestId('add-message')).toBeNull();
        cleanup();

        const sending = renderWithHarness(<TranscriptStream />, {
            ...active,
            turns,
            status: 'sending',
            streaming: ''
        });
        expect(sending.queryByTestId('add-message')).toBeNull();
        cleanup();

        const streaming = renderWithHarness(<TranscriptStream />, {
            ...active,
            turns,
            status: 'streaming',
            streaming: 'partial'
        });
        expect(streaming.queryByTestId('add-message')).toBeNull();
        cleanup();

        const editing = renderWithHarness(<TranscriptStream />, {
            ...active,
            turns,
            editingIndex: 0
        });
        // The open editor belongs to the row the previous `+` just appended; it
        // must not hide the control that appends the next one.
        expect(editing.getByTestId('add-message')).not.toBeNull();
    });

    it('can be clicked repeatedly while an added row is still being edited', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...active,
            turns: [makeTurn(0, 'user', 'question')],
            editingIndex: 0
        });

        fireEvent.click(screen.getByTestId('add-message'));
        fireEvent.click(screen.getByTestId('add-message'));
        fireEvent.click(screen.getByTestId('add-message'));

        expect(view.callsOf(CHAT_MESSAGE_ADD_COMMAND)).toEqual([
            undefined,
            undefined,
            undefined
        ]);
    });

    it('appears again when the surface returns to idle', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...active,
            turns: [makeTurn(0, 'user', 'question')],
            status: 'saving'
        });
        expect(view.queryByTestId('add-message')).toBeNull();

        act(() => {
            view.write<ChatStatus>(CHAT_STATUS_STATE, 'idle');
        });
        expect(screen.getByTestId('add-message').getAttribute('aria-label')).toBe(
            'Add assistant message'
        );
    });
});
