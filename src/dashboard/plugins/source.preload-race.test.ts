// T2-C1 F6 / T2-C2 — the OFFLINE send/regenerate surface guards around the
// source read.
//
// The hidden preload adds ONE new await to the offline turn: reading the bound
// source conversation. This file forces that read to stay genuinely in flight
// (the real offline store is wrapped through `vi.mock`, not a fake store) while
// the operator navigates to another conversation, and pins both post-await rules:
// a SUCCESSFUL stale read must abort before the composer/pending/live-row writes
// and the provider request, and a FAILED stale read (a missing/deleted source)
// must not paint its refusal on the new chat either. The original-target
// controls prove a still-current failure keeps its specific banner. Without the
// guards the stale turn would clear the new conversation's draft, mount its
// pending bubble (or regenerating row), persist against the wrong record, or
// blame the new chat for a source it never bound.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Dashboard } from '@rightless/dashboards';
import {
    CHAT_CELLS_SERVICE,
    CHAT_MESSAGE_REGENERATE_COMMAND,
    CHAT_MESSAGE_SEND_COMMAND,
    CHAT_RUNTIME_SERVICE,
    CHAT_SESSION_SELECT_COMMAND,
    type ChatCells
} from '../contract';
import type { ChatRuntime } from '../runtime';
import { PRELOAD_SOURCE_MISSING_MESSAGE } from '../preload';
import { getLocalConversation, upsertLocalConversation } from '../../api/offline';
import {
    TEST_PROVIDER_URL,
    createTestChat,
    installHarness,
    recordFixture,
    resetStorage,
    seedModel,
    seedPreloadBindings,
    seedSettings,
    type HarnessTransport
} from './harness';

const COMPLETIONS = `${TEST_PROVIDER_URL}/chat/completions`;

// The gate wraps ONLY the mocked offline read of the preload source. It is
// hoisted because `vi.mock`'s factory runs before the module body.
const sourceGate = vi.hoisted(() => {
    const state: {
        active: boolean;
        entered: number;
        sessionId: string;
        release: () => void;
    } = {
        active: false,
        entered: 0,
        sessionId: '',
        release: () => undefined
    };
    let pending: Promise<void> = Promise.resolve();

    return {
        state,
        arm(sessionId: string): void {
            state.active = true;
            state.entered = 0;
            state.sessionId = sessionId;
            pending = new Promise<void>((resolve) => {
                state.release = resolve;
            });
        },
        finish(): void {
            state.active = false;
            state.release();
        },
        wait(sessionId: string): Promise<void> {
            if (!state.active || sessionId !== state.sessionId) return Promise.resolve();
            state.entered += 1;

            return pending;
        }
    };
});

// The REAL offline store stays in charge; only the one read is deferred. This is
// what makes the test a race against production code rather than against a stub
// store that the plugin could not actually use.
vi.mock('../../api/offline', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../api/offline')>();

    return {
        ...actual,
        getLocalConversation: async (sessionId: string) => {
            await sourceGate.wait(sessionId);

            return actual.getLocalConversation(sessionId);
        }
    };
});

const TARGET = recordFixture('conv-target', {
    title: 'Target',
    model: 'alpha/flash',
    messages: [
        { role: 'user', content: 'Target old question' },
        { role: 'assistant', content: 'Target old answer' }
    ]
});

const SOURCE = recordFixture('conv-source', {
    title: 'Source',
    model: 'alpha/flash',
    messages: [
        { role: 'system', content: 'Source prompt' },
        { role: 'user', content: 'Source old question' }
    ]
});

const OTHER = recordFixture('conv-other', {
    title: 'Other',
    model: 'alpha/flash',
    messages: [
        { role: 'user', content: 'Other old question' },
        { role: 'assistant', content: 'Other old answer' }
    ]
});

describe('chat source — the offline preload read cannot mutate a surface it outlived', () => {
    let instance: Dashboard | null = null;
    let transport: HarnessTransport | null = null;

    beforeEach(() => {
        resetStorage();
        seedSettings('offline', TEST_PROVIDER_URL);
        seedModel('alpha/flash');
        upsertLocalConversation(TARGET);
        upsertLocalConversation(SOURCE);
        upsertLocalConversation(OTHER);
        seedPreloadBindings({ offline: { 'conv-target': 'conv-source' } });
        transport = installHarness({ records: [], models: ['alpha/flash'], reply: 'Fresh answer' });
        instance = createTestChat({ pollIntervalMs: 5_000 });
    });

    afterEach(() => {
        sourceGate.finish();
        instance?.dispose();
        instance = null;
        transport = null;
        vi.unstubAllGlobals();
    });

    const openTarget = async (): Promise<{ cells: ChatCells; transport: HarnessTransport }> => {
        const cells = instance!.service<ChatCells>(CHAT_CELLS_SERVICE);
        await vi.waitFor(() => {
            expect(cells.model.get()).toBe('alpha/flash');
        });
        await vi.waitFor(() => {
            expect(cells.status.get()).toBe('idle');
        });
        await instance!.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-target');
        return { cells, transport: transport! };
    };

    it('a SEND whose source read outlives a navigation leaves the new surface alone', async () => {
        const chat = await openTarget();
        chat.cells.draft.set('New question');
        sourceGate.arm('conv-source');

        const sending = instance!.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() => {
            expect(sourceGate.state.entered).toBe(1);
        });
        // R3: the send OWNS its conversation while the source read is in flight,
        // so the keyed run already holds the sending phase even though no
        // composer/pending write or provider call has happened yet. The status is
        // per-key truth, not a global "a turn was accepted" label.
        const runtime = instance!.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        const originKey = runtime.keyFor('offline', runtime.sessionSurface('conv-target'));
        expect(chat.cells.status.get()).toBe('sending');
        expect(runtime.isBusy(originKey, 'sending')).toBe(true);
        expect(chat.cells.pending.get()).toBeNull();

        await instance!.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-other');
        expect(chat.cells.activeSessionId.get()).toBe('conv-other');
        // The draft belongs to the surface that started the turn; the newly
        // selected conversation never inherits it.
        expect(chat.cells.draft.get()).toBe('');
        // The run in the background does not make the visible surface busy.
        expect(chat.cells.status.get()).toBe('idle');

        // The stale source read now settles. It must abandon without touching the
        // new surface, its composer or the provider. The origin key keeps the
        // draft for the return trip.
        sourceGate.finish();
        await sending;

        expect(chat.cells.draft.get()).toBe('');
        expect(runtime.snapshot(originKey).draft).toBe('New question');
        expect(chat.cells.pending.get()).toBeNull();
        expect(chat.cells.streaming.get()).toBe('');
        expect(chat.cells.transcript.get()).toEqual(OTHER.messages);
        expect(chat.cells.status.get()).toBe('idle');
        expect(chat.transport.callsFor(COMPLETIONS)).toEqual([]);
        // Neither record was written: the turn never existed anywhere.
        expect((await getLocalConversation('conv-target')).conversation.messages).toEqual(
            TARGET.messages
        );
        expect((await getLocalConversation('conv-other')).conversation.messages).toEqual(
            OTHER.messages
        );
    });

    it('a missing-source SEND read that settles after same-mode navigation paints no banner', async () => {
        const chat = await openTarget();
        // The bound source is gone locally; the read is deferred so the operator
        // can navigate before its rejection is known.
        seedPreloadBindings({ offline: { 'conv-target': 'conv-gone' } });
        chat.cells.draft.set('New question');
        sourceGate.arm('conv-gone');

        const sending = instance!.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() => {
            expect(sourceGate.state.entered).toBe(1);
        });
        const runtime = instance!.service<ChatRuntime>(CHAT_RUNTIME_SERVICE);
        const originKey = runtime.keyFor('offline', runtime.sessionSurface('conv-target'));
        expect(chat.cells.status.get()).toBe('sending');
        expect(runtime.isBusy(originKey, 'sending')).toBe(true);

        await instance!.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-other');
        expect(chat.cells.error.get()).toBe('');
        expect(chat.cells.draft.get()).toBe('');

        sourceGate.finish();
        await sending;

        // The read failed, but the failure belongs to the conversation the turn
        // started in. The new chat keeps its banner, composer and transcript; the
        // origin key keeps the draft AND the specific keyed refusal.
        expect(chat.cells.activeSessionId.get()).toBe('conv-other');
        expect(chat.cells.error.get()).toBe('');
        expect(chat.cells.draft.get()).toBe('');
        expect(runtime.snapshot(originKey).draft).toBe('New question');
        expect(runtime.snapshot(originKey).error).toBe(PRELOAD_SOURCE_MISSING_MESSAGE);
        expect(chat.cells.pending.get()).toBeNull();
        expect(chat.cells.streaming.get()).toBe('');
        expect(chat.cells.transcript.get()).toEqual(OTHER.messages);
        expect(chat.cells.status.get()).toBe('idle');
        expect(chat.transport.callsFor(COMPLETIONS)).toEqual([]);
        expect((await getLocalConversation('conv-other')).conversation.messages).toEqual(
            OTHER.messages
        );
    });

    it('still surfaces a missing-source SEND failure on the original chat', async () => {
        const chat = await openTarget();
        seedPreloadBindings({ offline: { 'conv-target': 'conv-gone' } });
        chat.cells.draft.set('New question');
        sourceGate.arm('conv-gone');

        const sending = instance!.execute<void, Promise<void>>(CHAT_MESSAGE_SEND_COMMAND);
        await vi.waitFor(() => {
            expect(sourceGate.state.entered).toBe(1);
        });
        sourceGate.finish();
        await sending;

        // Control: while the surface is current the specific refusal is visible,
        // and the turn still aborts before any destructive write or provider call.
        expect(chat.cells.activeSessionId.get()).toBe('conv-target');
        expect(chat.cells.error.get()).toBe(PRELOAD_SOURCE_MISSING_MESSAGE);
        expect(chat.cells.draft.get()).toBe('New question');
        expect(chat.cells.pending.get()).toBeNull();
        expect(chat.cells.transcript.get()).toEqual(TARGET.messages);
        expect(chat.cells.status.get()).toBe('idle');
        expect(chat.transport.callsFor(COMPLETIONS)).toEqual([]);
    });

    it('a missing-source REGENERATE read that settles after same-mode navigation paints no banner', async () => {
        const chat = await openTarget();
        seedPreloadBindings({ offline: { 'conv-target': 'conv-gone' } });
        sourceGate.arm('conv-gone');

        // TARGET's assistant row is index 1 (user, assistant).
        const regenerating = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => {
            expect(sourceGate.state.entered).toBe(1);
        });
        await instance!.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-other');
        expect(chat.cells.error.get()).toBe('');

        sourceGate.finish();
        await regenerating;

        expect(chat.cells.activeSessionId.get()).toBe('conv-other');
        expect(chat.cells.error.get()).toBe('');
        expect(chat.cells.transcript.get()).toEqual(OTHER.messages);
        expect(chat.cells.regeneratingIndex.get()).toBeNull();
        expect(chat.cells.streaming.get()).toBe('');
        expect(chat.cells.status.get()).toBe('idle');
        expect(chat.transport.callsFor(COMPLETIONS)).toEqual([]);
    });

    it('still surfaces a missing-source REGENERATE failure on the original chat', async () => {
        const chat = await openTarget();
        seedPreloadBindings({ offline: { 'conv-target': 'conv-gone' } });
        sourceGate.arm('conv-gone');

        const regenerating = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => {
            expect(sourceGate.state.entered).toBe(1);
        });
        sourceGate.finish();
        await regenerating;

        expect(chat.cells.activeSessionId.get()).toBe('conv-target');
        expect(chat.cells.error.get()).toBe(PRELOAD_SOURCE_MISSING_MESSAGE);
        expect(chat.cells.transcript.get()).toEqual(TARGET.messages);
        expect(chat.cells.regeneratingIndex.get()).toBeNull();
        expect(chat.cells.streaming.get()).toBe('');
        expect(chat.cells.status.get()).toBe('idle');
        expect(chat.transport.callsFor(COMPLETIONS)).toEqual([]);
    });

    it('a REGENERATE whose source read outlives a navigation mounts no live row', async () => {
        const chat = await openTarget();
        sourceGate.arm('conv-source');

        // TARGET's assistant row is index 1 (user, assistant).
        const regenerating = instance!.execute<number, Promise<void>>(
            CHAT_MESSAGE_REGENERATE_COMMAND,
            1
        );
        await vi.waitFor(() => {
            expect(sourceGate.state.entered).toBe(1);
        });
        expect(chat.cells.regeneratingIndex.get()).toBeNull();

        await instance!.execute<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, 'conv-other');
        sourceGate.finish();
        await regenerating;

        expect(chat.cells.activeSessionId.get()).toBe('conv-other');
        expect(chat.cells.transcript.get()).toEqual(OTHER.messages);
        expect(chat.cells.regeneratingIndex.get()).toBeNull();
        expect(chat.cells.streaming.get()).toBe('');
        expect(chat.cells.status.get()).toBe('idle');
        expect(chat.transport.callsFor(COMPLETIONS)).toEqual([]);
        expect((await getLocalConversation('conv-target')).conversation.messages).toEqual(
            TARGET.messages
        );
    });
});
