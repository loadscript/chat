// T3 — the preload-source UI: the System block's toggle, the sidebar picker and
// the readonly icon-only source marker.
//
// These tests pin the two halves against ONE harness feed: the icon arms/cancels
// `chat.preload.*`, an armed row click becomes a `chat.preload.set` (never a
// navigation), and the source row paints a NON-INTERACTIVE, icon-only preloaded
// marker on its title line (the words stay in the DOM, visually hidden). The
// harness registers the `chat.preloads` service and the four commands with their
// observable effects (see test-harness.tsx), so the assertions below cover what
// the operator sees, not only the dispatches.
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
    CHAT_DRAWER_OPEN_STATE,
    CHAT_PRELOAD_ARM_COMMAND,
    CHAT_PRELOAD_CANCEL_COMMAND,
    CHAT_PRELOAD_CLEAR_COMMAND,
    CHAT_PRELOAD_SET_COMMAND,
    CHAT_PRELOAD_SERVICE,
    CHAT_SESSION_CLEAR_COMMAND,
    CHAT_SESSION_SELECT_COMMAND,
    CHAT_SESSIONS_STATE,
    CHAT_TURN_TOGGLE_COMMAND,
    type ChatPreloadState,
    type ChatSession,
    type ChatTurn
} from '../contract';
import {
    PRELOAD_APPLYING_MESSAGE,
    PRELOAD_ARM_NO_SESSION_MESSAGE,
    PRELOAD_UNSUPPORTED_MESSAGE
} from '../preload';
import { PRELOAD_SAVING_MESSAGE } from './PreloadControl';
import { ChatSidebar } from './ChatSidebar';
import { SessionsBoard, type BoardEntry } from './SessionsBoard';
import { TranscriptStream } from './TranscriptStream';
import {
    makeSession,
    makeTurn,
    renderWithHarness,
    stubViewport,
    type HarnessSeed
} from './test-harness';

afterEach(() => {
    cleanup();
});

const SESSIONS: ChatSession[] = [
    makeSession('conv-1', 'Release notes', { messageCount: 4, status: 'complete' }),
    makeSession('conv-2', 'Draft ideas', { messageCount: 1, status: 'pending' }),
    makeSession('conv-3', 'Old thread', { messageCount: 7, status: 'complete' })
];

/** The open conversation, with the online-vs-offline support label made explicit. */
const OPEN: HarnessSeed = {
    sessions: SESSIONS,
    activeSessionId: 'conv-1',
    preload: { support: 'supported' }
};

/** Same surface, picker armed on the open conversation. */
const ARMED: HarnessSeed = {
    ...OPEN,
    preload: { support: 'supported', armedTargetId: 'conv-1' }
};

/** The preload feed snapshot the harness writes after a successful pick/clear. */
const BOUND: ChatPreloadState = {
    bindings: { 'conv-1': { sourceId: 'conv-2' } },
    armedTargetId: null,
    support: 'supported',
    hydratingTargetId: null,
    applyingTargetId: null,
    applyingPhase: 'idle'
};

describe('the System block preload toggle (R1)', () => {
    it('lives in the EMPTY draft header and arms/cancels without folding the row', () => {
        const view = renderWithHarness(<TranscriptStream />, OPEN);
        const row = screen.getByTestId('system-prompt-turn');
        const toggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;

        // Header placement, not footer placement: the copy strip does not exist for
        // an empty draft, and the toggle is still rendered.
        expect(row.querySelector('.msg__head')?.contains(toggle)).toBe(true);
        expect(screen.queryByTestId('copy-system-prompt')).toBeNull();
        expect(toggle.disabled).toBe(false);
        expect(toggle.getAttribute('aria-pressed')).toBe('false');
        expect(toggle.getAttribute('aria-label')).toBe('Choose a preload source');
        expect(toggle.getAttribute('title')).toBe('Choose a preload source');
        expect(toggle.querySelector('svg[data-icon="book"]')).not.toBeNull();

        fireEvent.click(toggle);
        expect(view.callsOf(CHAT_PRELOAD_ARM_COMMAND)).toEqual([undefined]);
        // The shared feed updated the button in place: armed is a real toggle, not
        // a fire-and-forget click.
        expect(toggle.getAttribute('aria-pressed')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('Cancel choosing a preload source');
        // The header's own fold handler must never see this click.
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([]);

        fireEvent.click(toggle);
        expect(view.callsOf(CHAT_PRELOAD_CANCEL_COMMAND)).toEqual([undefined]);
        expect(toggle.getAttribute('aria-pressed')).toBe('false');
        expect(toggle.getAttribute('aria-label')).toBe('Choose a preload source');
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([]);
    });

    it('survives a folded draft and never expands it as a side effect', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...OPEN,
            systemDraft: 'Be terse.',
            collapsedTurns: [-1]
        });
        const row = screen.getByTestId('system-prompt-turn');
        const toggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;

        expect(row.getAttribute('data-collapsed')).toBe('true');
        expect(row.querySelector('.msg__head')?.contains(toggle)).toBe(true);
        // The copy/actions strip is hidden while folded; the preload control is not
        // part of that gate.
        expect(screen.queryByTestId('copy-system-prompt')).toBeNull();

        fireEvent.click(toggle);
        expect(view.callsOf(CHAT_PRELOAD_ARM_COMMAND)).toEqual([undefined]);
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([]);
    });

    it('renders on the persisted leading system turn, folded or expanded', () => {
        const turns: ChatTurn[] = [
            makeTurn(0, 'system', 'You are helpful.', { collapsed: true }),
            makeTurn(1, 'user', 'hello')
        ];
        const view = renderWithHarness(<TranscriptStream />, { ...OPEN, turns });
        const row = screen.getByTestId('message-turn-0');
        const toggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;

        expect(row.getAttribute('data-collapsed')).toBe('true');
        expect(row.querySelector('.msg__head')?.contains(toggle)).toBe(true);
        expect(toggle.disabled).toBe(false);

        fireEvent.click(toggle);
        expect(view.callsOf(CHAT_PRELOAD_ARM_COMMAND)).toEqual([undefined]);
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([]);
    });

    it('is disabled with the plugin explanation on the null/new-chat surface', () => {
        renderWithHarness(<TranscriptStream />, { sessions: SESSIONS, activeSessionId: null });
        const toggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;
        expect(toggle.disabled).toBe(true);
        expect(toggle.getAttribute('aria-label')).toBe(PRELOAD_ARM_NO_SESSION_MESSAGE);
        expect(toggle.getAttribute('title')).toBe(PRELOAD_ARM_NO_SESSION_MESSAGE);
        expect(toggle.getAttribute('aria-pressed')).toBe('false');
    });

    it('is disabled with the unsupported-server explanation in known online state', () => {
        renderWithHarness(<TranscriptStream />, {
            ...OPEN,
            preload: { support: 'unsupported' }
        });
        const toggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;
        expect(toggle.disabled).toBe(true);
        expect(toggle.getAttribute('aria-label')).toBe(PRELOAD_UNSUPPORTED_MESSAGE);
        expect(toggle.getAttribute('title')).toBe(PRELOAD_UNSUPPORTED_MESSAGE);
    });

    it('disables arming while a save owns the record, but an armed cancel stays available', () => {
        const saving = renderWithHarness(<TranscriptStream />, { ...OPEN, status: 'saving' });
        const toggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;
        expect(toggle.disabled).toBe(true);
        expect(toggle.getAttribute('aria-label')).toBe(PRELOAD_SAVING_MESSAGE);
        expect(toggle.getAttribute('title')).toBe(PRELOAD_SAVING_MESSAGE);
        cleanup();

        // A reply/save starting after the picker was armed must not strand the
        // operator: the icon that armed it still cancels, with no fold side effect.
        const view = renderWithHarness(<TranscriptStream />, {
            ...OPEN,
            status: 'sending',
            preload: { support: 'supported', armedTargetId: 'conv-1' }
        });
        const armedToggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;
        expect(armedToggle.disabled).toBe(false);
        expect(armedToggle.getAttribute('aria-pressed')).toBe('true');
        expect(armedToggle.getAttribute('aria-label')).toBe('Cancel choosing a preload source');
        fireEvent.click(armedToggle);
        expect(view.callsOf(CHAT_PRELOAD_CANCEL_COMMAND)).toEqual([undefined]);
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([]);
    });

    it('paints the bound state and offers "change source" while preloaded', () => {
        renderWithHarness(<TranscriptStream />, { ...OPEN, preload: BOUND });
        const toggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;
        expect(toggle.disabled).toBe(false);
        expect(toggle.getAttribute('data-preloaded')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('Change preload source');
        expect(toggle.getAttribute('title')).toBe('Change preload source');
        // The binding is not armed: the active-state treatment stays off until the
        // operator clicks.
        expect(toggle.getAttribute('data-armed')).toBe('false');
        expect(toggle.getAttribute('aria-pressed')).toBe('false');
    });

    it('arms the picker from a successful preloaded icon and stays preloaded', () => {
        const view = renderWithHarness(<TranscriptStream />, { ...OPEN, preload: BOUND });
        const toggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;
        expect(toggle.getAttribute('data-preloaded')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('Change preload source');

        fireEvent.click(toggle);
        expect(view.callsOf(CHAT_PRELOAD_ARM_COMMAND)).toEqual([undefined]);
        // Arming changes the ACTION, not the binding: the icon still reports the
        // existing preload while it turns into the cancel affordance.
        expect(toggle.getAttribute('data-preloaded')).toBe('true');
        expect(toggle.getAttribute('data-armed')).toBe('true');
        expect(toggle.getAttribute('aria-pressed')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('Cancel choosing a preload source');
        expect(view.callsOf(CHAT_TURN_TOGGLE_COMMAND)).toEqual([]);
    });

    it('disables the toggle while the durable preload write is applying', () => {
        renderWithHarness(<TranscriptStream />, {
            ...OPEN,
            preload: {
                support: 'supported',
                armedTargetId: 'conv-1',
                applyingTargetId: 'conv-1',
                applyingPhase: 'applying'
            }
        });
        const toggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;
        expect(toggle.disabled).toBe(true);
        expect(toggle.getAttribute('data-applying')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe(PRELOAD_APPLYING_MESSAGE);
        expect(toggle.getAttribute('title')).toBe(PRELOAD_APPLYING_MESSAGE);
    });

    it('keeps the armed toggle cancellable while the source read is still running', () => {
        const view = renderWithHarness(<TranscriptStream />, {
            ...OPEN,
            preload: {
                support: 'supported',
                armedTargetId: 'conv-1',
                applyingTargetId: 'conv-1',
                applyingPhase: 'reading'
            }
        });
        const toggle = screen.getByTestId('preload-source-toggle') as HTMLButtonElement;
        // The write has not started: Cancel is the picker's exit and must work.
        expect(toggle.disabled).toBe(false);
        expect(toggle.getAttribute('data-applying')).toBe('false');
        expect(toggle.getAttribute('aria-pressed')).toBe('true');
        expect(toggle.getAttribute('aria-label')).toBe('Cancel choosing a preload source');

        fireEvent.click(toggle);
        expect(view.callsOf(CHAT_PRELOAD_CANCEL_COMMAND)).toEqual([undefined]);
        expect(view.callsOf(CHAT_PRELOAD_ARM_COMMAND)).toEqual([]);
    });

    it('keeps the header icon and the sidebar picker on the same feed', () => {
        renderWithHarness(
            <>
                <TranscriptStream />
                <ChatSidebar />
            </>,
            OPEN
        );
        expect(screen.queryByTestId('preload-picker')).toBeNull();

        fireEvent.click(screen.getByTestId('preload-source-toggle'));
        expect(screen.getByTestId('preload-picker')).not.toBeNull();
        expect(screen.getByTestId('preload-source-toggle').getAttribute('aria-pressed')).toBe('true');

        fireEvent.click(screen.getByTestId('preload-picker-cancel'));
        expect(screen.queryByTestId('preload-picker')).toBeNull();
        expect(screen.getByTestId('preload-source-toggle').getAttribute('aria-pressed')).toBe('false');
    });
    it('opens the mobile drawer when arming so the source list is reachable', () => {
        const restore = stubViewport('mobile');
        try {
            const view = renderWithHarness(
                <>
                    <TranscriptStream />
                    <ChatSidebar />
                </>,
                OPEN
            );
            expect(view.read<boolean>(CHAT_DRAWER_OPEN_STATE)).toBe(false);
            expect(screen.queryByTestId('preload-picker')).toBeNull();

            fireEvent.click(screen.getByTestId('preload-source-toggle'));
            // The rail is off-canvas on a phone; arming must reveal the picker it
            // just created. The icon and the strip stay on the same feed.
            expect(view.read<boolean>(CHAT_DRAWER_OPEN_STATE)).toBe(true);
            expect(screen.getByTestId('preload-picker')).not.toBeNull();
            expect(screen.getByTestId('sidebar').getAttribute('data-open')).toBe('true');
        } finally {
            restore();
        }
    });
});

describe('the sidebar source picker (R2)', () => {
    it('turns an armed candidate click into chat.preload.set only', async () => {
        const view = renderWithHarness(<ChatSidebar />, ARMED);
        const picker = screen.getByTestId('preload-picker');
        expect(picker.getAttribute('role')).toBe('region');
        expect(picker.getAttribute('aria-label')).toBe('Choose a preload source');
        expect(screen.getByText('Choose a conversation to preload').textContent).toBe(
            'Choose a conversation to preload'
        );

        // The armed TARGET is not a valid source: it is disabled, named with the
        // reason, and a direct click is guarded to a no-op.
        const target = screen
            .getByTestId('session-entry-conv-1')
            .querySelector('.rail__item') as HTMLButtonElement;
        expect(target.disabled).toBe(true);
        expect(target.getAttribute('aria-label')).toBe(
            'The open conversation cannot be its own preload source'
        );
        fireEvent.click(target);
        expect(view.callsOf(CHAT_PRELOAD_SET_COMMAND)).toEqual([]);

        const source = screen
            .getByTestId('session-entry-conv-2')
            .querySelector('.rail__item') as HTMLButtonElement;
        expect(source.disabled).toBe(false);
        expect(source.getAttribute('aria-label')).toBe('Use Draft ideas as the preload source');
        fireEvent.click(source);

        // The pick dispatches ONLY the binding command: it never opens the source,
        // clears the target, or changes the transcript.
        expect(view.callsOf(CHAT_PRELOAD_SET_COMMAND)).toEqual([
            { targetId: 'conv-1', sourceId: 'conv-2' }
        ]);
        expect(view.callsOf(CHAT_SESSION_SELECT_COMMAND)).toEqual([]);
        expect(view.callsOf(CHAT_SESSION_CLEAR_COMMAND)).toEqual([]);

        // The harness mirrors the plugin: a successful set disarms the picker and
        // publishes the binding, so the source row immediately carries the marker.
        await waitFor(() => expect(screen.queryByTestId('preload-picker')).toBeNull());
        const badge = screen.getByTestId('session-preload-badge-conv-2');
        // R2: the marker is the book glyph on the TITLE line; the word "Preloaded"
        // survives only as visually hidden text (still the span's textContent).
        expect(badge.textContent).toBe('Preloaded');
        expect(badge.querySelector('svg[data-icon="book"]')).not.toBeNull();
        expect(badge.querySelector('.rail__badge-text')?.textContent).toBe('Preloaded');
        expect(badge.getAttribute('title')).toBe('Preloaded');
        const sourceRow = screen.getByTestId('session-entry-conv-2');
        const sourceButton = sourceRow.querySelector('.rail__item') as HTMLElement;
        const titleRow = sourceRow.querySelector('.rail__title-row') as HTMLElement;
        expect(titleRow.querySelector('.rail__title')?.textContent).toBe('Draft ideas');
        expect(titleRow.contains(badge)).toBe(true);
        expect(sourceButton.contains(badge)).toBe(true);
        // The accessible DESCRIPTION is the only place the status is announced:
        // the sidebar's explicit aria-label stays the plain action, so a screen
        // reader no longer hears "(preloaded), Preloaded" twice.
        const describedBy = sourceButton.getAttribute('aria-describedby');
        expect(describedBy).not.toBeNull();
        expect(describedBy).toBe(badge.querySelector('.rail__badge-text')?.id);
        expect(document.getElementById(describedBy as string)?.textContent).toBe('Preloaded');
        expect(badge.tagName).toBe('SPAN');
        expect(badge.querySelector('button')).toBeNull();
        expect(sourceButton.querySelector('button')).toBeNull();
        // The established sibling structure is intact: select + rename + delete.
        expect(sourceRow.querySelectorAll('button')).toHaveLength(3);
        expect(sourceRow.querySelector('.rail__actions')?.parentElement).toBe(sourceRow);
        // The accessible name is the action alone; the description above carries
        // the preloaded state (R2 low dedup).
        expect(sourceButton.getAttribute('aria-label')).toBe('Open Draft ideas');
    });

    it('disables rename and delete while picking, and restores them after cancel', async () => {
        const view = renderWithHarness(<ChatSidebar />, ARMED);
        expect(screen.queryByTestId('session-rename-conv-2')).toBeNull();
        expect(screen.queryByTestId('session-delete-conv-2')).toBeNull();

        fireEvent.click(screen.getByTestId('preload-picker-cancel'));
        expect(view.callsOf(CHAT_PRELOAD_CANCEL_COMMAND)).toEqual([undefined]);
        await waitFor(() => expect(screen.queryByTestId('preload-picker')).toBeNull());
        expect(screen.getByTestId('session-rename-conv-2')).not.toBeNull();
        expect(screen.getByTestId('session-delete-conv-2')).not.toBeNull();
        expect(view.callsOf(CHAT_SESSION_SELECT_COMMAND)).toEqual([]);
        expect(view.callsOf(CHAT_SESSION_CLEAR_COMMAND)).toEqual([]);
    });

    it('cancels without clearing the existing binding', async () => {
        const view = renderWithHarness(<ChatSidebar />, {
            ...OPEN,
            preload: { ...BOUND, armedTargetId: 'conv-1' }
        });
        // The badge is visible in picking mode too, so the current source stays
        // identifiable while a replacement is chosen.
        expect(screen.getByTestId('session-preload-badge-conv-2')).not.toBeNull();

        fireEvent.click(screen.getByTestId('preload-picker-cancel'));
        expect(view.callsOf(CHAT_PRELOAD_CANCEL_COMMAND)).toEqual([undefined]);
        await waitFor(() => expect(screen.queryByTestId('preload-picker')).toBeNull());
        expect(screen.getByTestId('session-preload-badge-conv-2')).not.toBeNull();
        expect(view.callsOf(CHAT_PRELOAD_CLEAR_COMMAND)).toEqual([]);
    });

    it('resolves the picker hint from the LIVE session list', () => {
        const view = renderWithHarness(<ChatSidebar />, {
            ...OPEN,
            preload: { ...BOUND, armedTargetId: 'conv-1' }
        });
        expect(
            screen.getByText('Current source: Draft ideas. Pick another row to change it.')
        ).not.toBeNull();

        // A rename (another tab/device, or the inline editor) repaints the hint:
        // the title is resolved from the sessions cell at render time, never
        // copied into the preload feed.
        act(() =>
            view.write<readonly ChatSession[]>(CHAT_SESSIONS_STATE, [
                SESSIONS[0],
                { ...SESSIONS[1], title: 'Draft ideas (renamed)' },
                SESSIONS[2]
            ])
        );
        expect(
            screen.getByText(
                'Current source: Draft ideas (renamed). Pick another row to change it.'
            )
        ).not.toBeNull();
    });

    it('shows the applying phase and refuses a competing pick or cancel', async () => {
        const view = renderWithHarness(<ChatSidebar />, {
            ...OPEN,
            preload: {
                ...BOUND,
                armedTargetId: 'conv-1',
                applyingTargetId: 'conv-1',
                applyingPhase: 'applying'
            }
        });
        const picker = screen.getByTestId('preload-picker');
        expect(picker.getAttribute('data-applying')).toBe('true');
        expect(picker.getAttribute('data-mutating')).toBe('true');
        // The hint IS the explanation: no Cancel is offered for a durable write.
        expect(screen.getByText(PRELOAD_APPLYING_MESSAGE)).not.toBeNull();

        const cancel = screen.getByTestId('preload-picker-cancel') as HTMLButtonElement;
        expect(cancel.disabled).toBe(true);
        expect(cancel.getAttribute('title')).toBe(PRELOAD_APPLYING_MESSAGE);
        expect(cancel.getAttribute('aria-label')).toBe(PRELOAD_APPLYING_MESSAGE);

        const remove = screen.getByTestId('preload-picker-clear') as HTMLButtonElement;
        expect(remove.disabled).toBe(true);
        expect(remove.getAttribute('title')).toBe(PRELOAD_APPLYING_MESSAGE);

        // Every candidate row is disabled while the PATCH is in flight, and a
        // direct click cannot start a competing mutation.
        const row = screen
            .getByTestId('session-entry-conv-2')
            .querySelector('.rail__item') as HTMLButtonElement;
        expect(row.disabled).toBe(true);
        fireEvent.click(row);
        fireEvent.click(cancel);
        fireEvent.click(remove);
        expect(view.callsOf(CHAT_PRELOAD_SET_COMMAND)).toEqual([]);
        expect(view.callsOf(CHAT_PRELOAD_CANCEL_COMMAND)).toEqual([]);
        expect(view.callsOf(CHAT_PRELOAD_CLEAR_COMMAND)).toEqual([]);
        expect(view.callsOf(CHAT_SESSION_SELECT_COMMAND)).toEqual([]);
    });

    it('keeps Cancel available while the source read runs, but blocks competing picks', async () => {
        const view = renderWithHarness(<ChatSidebar />, {
            ...OPEN,
            preload: {
                ...BOUND,
                armedTargetId: 'conv-1',
                applyingTargetId: 'conv-1',
                applyingPhase: 'reading'
            }
        });
        const picker = screen.getByTestId('preload-picker');
        expect(picker.getAttribute('data-applying')).toBe('false');
        expect(picker.getAttribute('data-mutating')).toBe('true');
        // Reading is not applying: the ordinary hint still describes the binding.
        expect(
            screen.getByText('Current source: Draft ideas. Pick another row to change it.')
        ).not.toBeNull();

        const cancel = screen.getByTestId('preload-picker-cancel') as HTMLButtonElement;
        expect(cancel.disabled).toBe(false);
        expect(cancel.getAttribute('aria-label')).toBe('Cancel choosing a preload source');

        const remove = screen.getByTestId('preload-picker-clear') as HTMLButtonElement;
        expect(remove.disabled).toBe(true);

        const row = screen
            .getByTestId('session-entry-conv-2')
            .querySelector('.rail__item') as HTMLButtonElement;
        expect(row.disabled).toBe(true);
        fireEvent.click(row);
        expect(view.callsOf(CHAT_PRELOAD_SET_COMMAND)).toEqual([]);

        fireEvent.click(cancel);
        expect(view.callsOf(CHAT_PRELOAD_CANCEL_COMMAND)).toEqual([undefined]);
        // The harness mirrors the plugin: aborting the read disarms and drops the
        // applying phase without touching the binding.
        await waitFor(() => expect(screen.queryByTestId('preload-picker')).toBeNull());
        expect(screen.getByTestId('session-preload-badge-conv-2')).not.toBeNull();
        expect(view.callsOf(CHAT_PRELOAD_CLEAR_COMMAND)).toEqual([]);
    });

    it('offers Remove only when bound and clears the armed target', async () => {
        const unbound = renderWithHarness(<ChatSidebar />, ARMED);
        expect(unbound.queryByTestId('preload-picker-clear')).toBeNull();
        cleanup();

        const view = renderWithHarness(<ChatSidebar />, {
            ...OPEN,
            preload: { ...BOUND, armedTargetId: 'conv-1' }
        });
        const remove = screen.getByTestId('preload-picker-clear') as HTMLButtonElement;
        expect(remove.getAttribute('aria-label')).toBe('Remove preload');
        expect(remove.getAttribute('title')).toBe('Remove preload');

        fireEvent.click(remove);
        expect(view.callsOf(CHAT_PRELOAD_CLEAR_COMMAND)).toEqual([{ targetId: 'conv-1' }]);
        await waitFor(() => {
            expect(screen.queryByTestId('preload-picker')).toBeNull();
            expect(screen.queryByTestId('session-preload-badge-conv-2')).toBeNull();
        });
        expect(view.callsOf(CHAT_SESSION_SELECT_COMMAND)).toEqual([]);
        expect(view.callsOf(CHAT_SESSION_CLEAR_COMMAND)).toEqual([]);
    });

    it('still offers Remove when the bound source is no longer in the list', async () => {
        const view = renderWithHarness(<ChatSidebar />, {
            ...OPEN,
            preload: {
                support: 'supported',
                armedTargetId: 'conv-1',
                bindings: { 'conv-1': { sourceId: 'deleted-conversation' } }
            }
        });
        // The title is resolved from the live list; a missing source has no title
        // and must not make the Remove action disappear (clear never reads it).
        expect(
            screen.getByText(
                'The current source is no longer in this list. Remove it or pick another row.'
            )
        ).not.toBeNull();
        expect(screen.queryByTestId('session-preload-badge-deleted-conversation')).toBeNull();

        fireEvent.click(screen.getByTestId('preload-picker-clear'));
        expect(view.callsOf(CHAT_PRELOAD_CLEAR_COMMAND)).toEqual([{ targetId: 'conv-1' }]);
        await waitFor(() => expect(screen.queryByTestId('preload-picker')).toBeNull());
    });

    it('keeps ordinary row selection unchanged when not picking', () => {
        const view = renderWithHarness(<ChatSidebar />, OPEN);
        const source = screen
            .getByTestId('session-entry-conv-2')
            .querySelector('.rail__item') as HTMLElement;
        fireEvent.click(source);
        expect(view.callsOf(CHAT_SESSION_SELECT_COMMAND)).toEqual(['conv-2']);
        expect(view.callsOf(CHAT_PRELOAD_SET_COMMAND)).toEqual([]);
    });

    it('closes the mobile drawer after a successful pick, never on the click itself', async () => {
        const restore = stubViewport('mobile');
        try {
            const view = renderWithHarness(<ChatSidebar />, { ...ARMED, drawerOpen: true });
            expect(screen.getByTestId('sidebar-scrim')).not.toBeNull();
            fireEvent.click(
                screen.getByTestId('session-entry-conv-2').querySelector('.rail__item') as Element
            );
            await waitFor(() =>
                expect(view.read<boolean>(CHAT_DRAWER_OPEN_STATE)).toBe(false)
            );
        } finally {
            restore();
        }
    });
});

describe('the source marker on the shared board', () => {
    it('renders the BoardEntry.preloaded flag as an icon on the title line, with no new control', () => {
        const entries: BoardEntry[] = [
            {
                id: 'one',
                title: 'First row',
                meta: '2 messages · complete',
                preloaded: true
            }
        ];
        renderWithHarness(
            <SessionsBoard
                heading="Conversations"
                entries={entries}
                emptyLabel="No chats yet."
                listTestId="board-list"
                entryTestId={(entry) => `row-${entry.id}`}
                selectLabel={(entry) => `Open ${entry.title}`}
                onSelect={() => {}}
                onDelete={() => {}}
                onRename={() => {}}
                deleteTestId={(entry) => `row-delete-${entry.id}`}
                renameTestId={(entry) => `row-rename-${entry.id}`}
            />
        );

        const row = screen.getByTestId('row-one');
        const select = row.querySelector('.rail__item') as HTMLElement;
        const badge = screen.getByTestId('session-preload-badge-one');
        expect(row.getAttribute('data-preloaded')).toBe('true');
        // R2: title + book glyph share ONE line, and the glyph is the only visible
        // marker (the word is visually hidden text, not a pill label).
        const titleRow = row.querySelector('.rail__title-row') as HTMLElement;
        expect(titleRow.querySelector('.rail__title')?.textContent).toBe('First row');
        expect(titleRow.contains(badge)).toBe(true);
        expect(select.contains(badge)).toBe(true);
        expect(badge.tagName).toBe('SPAN');
        expect(badge.textContent).toBe('Preloaded');
        expect(badge.querySelector('svg[data-icon="book"]')).not.toBeNull();
        expect(badge.querySelector('.rail__badge-text')?.textContent).toBe('Preloaded');
        expect(badge.getAttribute('title')).toBe('Preloaded');
        // Standalone callers can pass a plain action label: aria-describedby still
        // exposes the preloaded status through the hidden text, so the icon is not
        // the only channel for assistive tech.
        const describedBy = select.getAttribute('aria-describedby');
        expect(describedBy).not.toBeNull();
        expect(describedBy).toBe(badge.querySelector('.rail__badge-text')?.id);
        expect(document.getElementById(describedBy as string)?.textContent).toBe('Preloaded');
        // Non-interactive: no button is added or nested, and the established
        // select + overlaid actions sibling structure is untouched.
        expect(badge.querySelector('button')).toBeNull();
        expect(select.querySelector('button')).toBeNull();
        expect(row.querySelectorAll('button')).toHaveLength(3);
        expect(row.querySelector('.rail__actions')?.parentElement).toBe(row);
    });

    it('leaves the row unchanged without the flag', () => {
        renderWithHarness(
            <SessionsBoard
                heading="Conversations"
                entries={[{ id: 'one', title: 'First row' }]}
                emptyLabel="No chats yet."
                entryTestId={(entry) => `row-${entry.id}`}
                selectLabel={(entry) => `Open ${entry.title}`}
                onSelect={() => {}}
            />
        );
        const row = screen.getByTestId('row-one');
        expect(row.getAttribute('data-preloaded')).toBe('false');
        expect(screen.queryByTestId('session-preload-badge-one')).toBeNull();
        expect(row.querySelector('.rail__badge')).toBeNull();
    });
});

describe('the preload service seed', () => {
    it('is readable and writable through the harness under the contract id', () => {
        const view = renderWithHarness(<ChatSidebar />, OPEN);
        expect(view.read<ChatPreloadState>(CHAT_PRELOAD_SERVICE)).toEqual({
            bindings: {},
            armedTargetId: null,
            support: 'supported',
            hydratingTargetId: null,
            applyingTargetId: null,
            applyingPhase: 'idle'
        });
        act(() => view.write<ChatPreloadState>(CHAT_PRELOAD_SERVICE, BOUND));
        expect(screen.getByTestId('session-preload-badge-conv-2')).not.toBeNull();
        expect(view.read<ChatPreloadState>(CHAT_PRELOAD_SERVICE)).toEqual(BOUND);
    });

    it('defaults the support label from the transport (unknown online, supported offline)', () => {
        const online = renderWithHarness(<ChatSidebar />, { sessions: SESSIONS });
        expect(online.read<ChatPreloadState>(CHAT_PRELOAD_SERVICE).support).toBe('unknown');
        cleanup();
        const offline = renderWithHarness(<ChatSidebar />, { sessions: SESSIONS, mode: 'offline' });
        expect(offline.read<ChatPreloadState>(CHAT_PRELOAD_SERVICE).support).toBe('supported');
    });
});
