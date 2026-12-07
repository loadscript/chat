// CONVERSATION-KEYED RUNTIME (R3) — isolated unit tests.
//
// This file imports ONLY ../runtime and its contract types: no React, no test
// harness transport, no concurrently-written stream fake. It pins the two axes,
// the migration/alias rule, per-key runs/locks, the selection tokens and the
// object-URL ownership rule with EXACT values.
import { describe, expect, it, vi } from 'vitest';
import {
    createChatRuntime,
    isNewSurface,
    sessionSurface,
    type ChatRun
} from './runtime';
import type { ChatDraftAttachment } from './contract';

const draftOf = (id: string, previewUrl?: string): ChatDraftAttachment => ({
    id,
    kind: 'image',
    marker: `[Image 1]`,
    name: `${id}.png`,
    mime: 'image/png',
    size: 3,
    data: 'AAAA',
    ...(previewUrl === undefined ? {} : { previewUrl })
});

const runtimeWithSurface = () => {
    const runtime = createChatRuntime();
    const surface = runtime.mintSurface();
    runtime.activate('online', surface);

    return { runtime, surface };
};

const run = (
    runtime: ReturnType<typeof createChatRuntime>,
    requestId: string,
    sessionId: string | null = null
): ChatRun => {
    const created = runtime.beginRun(runtime.activeKey(), {
        requestId,
        kind: 'send',
        sessionId,
        mode: 'online',
        providerBase: '',
        controller: null
    });
    if (created === null) throw new Error('expected a run');

    return created;
};

describe('runtime — the surface axes and keys', () => {
    it('mints a distinct surface per gesture and activates only on request', () => {
        const runtime = createChatRuntime();
        const first = runtime.mintSurface();
        const second = runtime.mintSurface();
        expect([first, second]).toEqual(['new:1', 'new:2']);
        expect(isNewSurface(first)).toBe(true);
        expect(runtime.surface()).toBe('new:0');
        runtime.activate('online', second);
        expect(runtime.surface()).toBe('new:2');
        expect(runtime.activeKey()).toBe(`online\u0000${second}`);
        expect(runtime.keyFor('offline', sessionSurface('conv-1'))).toBe(
            'offline\u0000session:conv-1'
        );
    });

    it('keeps namespaces and surfaces isolated', () => {
        const runtime = createChatRuntime();
        const onlineSurface = runtime.mintSurface();
        runtime.activate('online', onlineSurface);
        runtime.setDraft(runtime.activeKey(), 'online draft');

        const offlineSurface = runtime.mintSurface();
        runtime.activate('offline', offlineSurface);
        expect(runtime.snapshot().draft).toBe('');

        runtime.activate('online', onlineSurface);
        expect(runtime.snapshot().draft).toBe('online draft');
    });
});

describe('runtime — per-key composer state and status', () => {
    it('stores drafts, attachments, errors and prompt drafts independently', () => {
        const runtime = createChatRuntime();
        runtime.activate('online', runtime.mintSurface());
        const a = runtime.activeKey();
        runtime.setDraft(a, 'draft A');
        runtime.setAttachments(a, Object.freeze([draftOf('a1', 'blob:a')]));
        runtime.setError(a, 'A failed');
        runtime.setSystemDraft(a, 'prompt A');
        runtime.setEditingSystem(a, true);

        const bSurface = runtime.mintSurface();
        runtime.activate('online', bSurface);
        const b = runtime.activeKey();
        expect(runtime.snapshot()).toMatchObject({
            draft: '',
            attachments: [],
            error: '',
            systemDraft: '',
            editingSystem: false,
            status: 'idle'
        });

        runtime.activate('online', a.slice('online\u0000'.length));
        expect(runtime.snapshot()).toMatchObject({
            draft: 'draft A',
            error: 'A failed',
            systemDraft: 'prompt A',
            editingSystem: true
        });
        expect(runtime.snapshot().attachments).toEqual([draftOf('a1', 'blob:a')]);
        expect(b).not.toBe(a);
    });

    it('derives status from the ACTIVE key phases only', () => {
        const runtime = createChatRuntime();
        runtime.activate('online', runtime.mintSurface());
        const a = runtime.activeKey();
        runtime.beginPhase(a, 'sending');
        expect(runtime.statusOf()).toBe('sending');

        const bSurface = runtime.mintSurface();
        runtime.activate('online', bSurface);
        expect(runtime.statusOf()).toBe('idle');
        expect(runtime.statusOf(a)).toBe('sending');

        runtime.beginPhase(a, 'saving');
        runtime.endPhase(a, 'sending');
        expect(runtime.statusOf(a)).toBe('saving');
        runtime.endPhase(a, 'saving');
        expect(runtime.statusOf(a)).toBe('idle');
    });
});

describe('runtime — migration and aliases', () => {
    it('moves a new-chat entry onto the created session id without losing state', () => {
        const runtime = createChatRuntime();
        const surface = runtime.mintSurface();
        runtime.activate('online', surface);
        const origin = runtime.activeKey();
        runtime.setDraft(origin, 'hello');
        runtime.setAttachments(origin, Object.freeze([draftOf('a1', 'blob:a')]));
        runtime.setSystemDraft(origin, 'be brief');
        const created = run(runtime, 'request-1');
        runtime.addressRun(created, 'conv-9');

        const migrated = runtime.migrateSurface(surface, sessionSurface('conv-9'));

        expect(migrated).toBe('online\u0000session:conv-9');
        expect(runtime.activeKey()).toBe(migrated);
        expect(runtime.surface()).toBe('session:conv-9');
        expect(runtime.snapshot()).toMatchObject({ draft: 'hello', systemDraft: 'be brief' });
        expect(runtime.snapshot().attachments).toEqual([draftOf('a1', 'blob:a')]);
        // The run followed its surface, and an old capture still resolves.
        expect(runtime.snapshot(origin).key).toBe(migrated);
        expect(runtime.run(origin)?.key).toBe(migrated);
        expect(runtime.runForSession('conv-9')).toBe(created);
    });

    it('adoptSession activates an existing session instead of merging a new surface', () => {
        const runtime = createChatRuntime();
        const surface = runtime.mintSurface();
        runtime.activate('online', surface);
        runtime.setDraft(runtime.keyFor('online', sessionSurface('existing')), 'session draft');
        const next = runtime.mintSurface();
        runtime.activate('online', next);
        runtime.setDraft(runtime.activeKey(), 'new draft');

        runtime.activate('online', sessionSurface('existing'));
        expect(runtime.activeKey()).toBe('online\u0000session:existing');
        expect(runtime.snapshot().draft).toBe('session draft');
        expect(runtime.snapshot(runtime.keyFor('online', 'new:2')).draft).toBe(
            'new draft'
        );
    });

    it('transferComposer moves the URL ownership to the new namespace', () => {
        const runtime = createChatRuntime();
        const online = runtime.mintSurface();
        runtime.activate('online', online);
        const from = runtime.activeKey();
        runtime.setDraft(from, 'draft');
        runtime.setAttachments(from, Object.freeze([draftOf('a1', 'blob:a')]));

        const offline = runtime.mintSurface();
        runtime.activate('offline', offline);
        const to = runtime.activeKey();
        runtime.transferComposer(from, to);

        expect(runtime.snapshot(from).draft).toBe('');
        expect(runtime.snapshot(from).attachments).toEqual([]);
        expect(runtime.snapshot(to).draft).toBe('draft');
        expect(runtime.snapshot(to).attachments).toEqual([draftOf('a1', 'blob:a')]);
    });
});

describe('runtime — runs are per conversation', () => {
    it('allows one run per key and independent runs across keys', () => {
        const runtime = createChatRuntime();
        runtime.activate('online', runtime.mintSurface());
        const a = runtime.activeKey();
        const aRun = run(runtime, 'request-1');

        expect(
            runtime.beginRun(a, {
                requestId: 'request-2',
                kind: 'send',
                sessionId: null,
                mode: 'online',
                providerBase: '',
                controller: null
            })
        ).toBeNull();

        const bSurface = runtime.mintSurface();
        runtime.activate('online', bSurface);
        const bRun = run(runtime, 'request-2');
        expect(bRun.requestId).toBe('request-2');
        expect(runtime.runCount()).toBe(2);
        expect(runtime.allRuns()).toEqual([aRun, bRun]);
    });

    it('finishRun clears only its own overlays and returns ownership', () => {
        const runtime = createChatRuntime();
        runtime.activate('online', runtime.mintSurface());
        const a = runtime.activeKey();
        const aRun = run(runtime, 'request-1');
        runtime.patch(a, {
            pending: { text: 'hello', at: 5 },
            streaming: 'partial',
            regeneratingIndex: 2
        });

        const bSurface = runtime.mintSurface();
        runtime.activate('online', bSurface);
        const b = runtime.activeKey();
        const bRun = run(runtime, 'request-2');
        runtime.patch(b, { pending: { text: 'B', at: 6 }, streaming: 'B partial' });

        expect(runtime.finishRun(aRun, 'completed')).toBe(true);
        expect(runtime.statusOf(a)).toBe('idle');
        expect(runtime.snapshot(a)).toMatchObject({
            pending: null,
            streaming: '',
            regeneratingIndex: null,
            run: null
        });
        // B is untouched.
        expect(runtime.snapshot(b)).toMatchObject({
            streaming: 'B partial',
            run: bRun,
            status: 'sending'
        });
    });

    it('cancelRun aborts only the run it is handed, and idle is a no-op', () => {
        const runtime = createChatRuntime();
        runtime.activate('online', runtime.mintSurface());
        const a = runtime.activeKey();
        const abortA = vi.fn();
        const aRun = runtime.beginRun(a, {
            requestId: 'request-1',
            kind: 'send',
            sessionId: null,
            mode: 'online',
            providerBase: '',
            controller: { abort: abortA } as unknown as AbortController
        });
        if (aRun === null) throw new Error('expected a run');

        const bSurface = runtime.mintSurface();
        runtime.activate('online', bSurface);
        expect(runtime.cancelRun(aRun)).toBe(true);
        expect(abortA).toHaveBeenCalledTimes(1);
        expect(runtime.cancelRun(aRun)).toBe(false);
        // A run in B cannot be reached by A's handle; and an idle key has none.
        expect(runtime.run(a)).toBe(aRun);
        const idleSurface = runtime.mintSurface();
        runtime.activate('online', idleSurface);
        expect(runtime.run()).toBeNull();
    });
});

describe('runtime — selection intents', () => {
    it('makes the latest navigation win', () => {
        const runtime = createChatRuntime();
        const first = runtime.beginSelection();
        const second = runtime.beginSelection();
        expect(runtime.selectionEpoch()).toBe(2);
        expect(runtime.selectionCurrent(first)).toBe(false);
        expect(runtime.selectionCurrent(second)).toBe(true);
    });
});

describe('runtime — object URL ownership', () => {
    it('detaches a URL from every entry that references it and reports whether any did', () => {
        const runtime = createChatRuntime();
        runtime.activate('online', runtime.mintSurface());
        const a = runtime.activeKey();
        runtime.setAttachments(a, Object.freeze([draftOf('a1', 'blob:shared')]));

        const bSurface = runtime.mintSurface();
        runtime.activate('online', bSurface);
        const b = runtime.activeKey();
        runtime.setAttachments(b, Object.freeze([draftOf('b1', 'blob:b')]));

        expect(runtime.detachPreview('blob:shared')).toBe(true);
        expect(runtime.snapshot(a).attachments).toEqual([draftOf('a1')]);
        expect(runtime.snapshot(b).attachments).toEqual([draftOf('b1', 'blob:b')]);
        // A URL no entry references (a send snapshot owns it) must not be stripped.
        expect(runtime.detachPreview('blob:gone')).toBe(false);

        // dispose revokes every URL still referenced by a draft, once each.
        const release = vi.fn();
        const owned = createChatRuntime({ releasePreview: release });
        owned.activate('online', owned.mintSurface());
        const c = owned.activeKey();
        owned.setAttachments(c, Object.freeze([draftOf('c1', 'blob:c')]));
        owned.dispose();
        expect(release.mock.calls).toEqual([['blob:c']]);
    });
});

describe('runtime — B1 recovery surface', () => {
    // A failed first send whose record creation never produced an id leaves its
    // draft on a `new:<n>` entry that the sidebar cannot list. The core asks for
    // this surface when it re-enters an empty composer, so the input becomes
    // reachable again. SESSION surfaces and the other namespace never qualify.
    it('returns the newest new-chat surface with input in the named namespace', () => {
        const runtime = createChatRuntime();
        runtime.activate('online', runtime.mintSurface());
        const first = runtime.activeKey();
        runtime.setDraft(first, 'lost once');

        const empty = runtime.mintSurface();
        runtime.activate('online', empty);
        expect(runtime.snapshot(runtime.activeKey()).draft).toBe('');

        // The draft belongs to the FIRST new surface, not the blank active one.
        expect(runtime.recoverySurface('online')).toBe('new:1');

        // Attachments alone are recoverable input too.
        runtime.setAttachments(empty, Object.freeze([draftOf('a1', 'blob:a')]));
        expect(runtime.recoverySurface('online')).toBe('new:2');

        // A session surface never becomes a recovery destination, and the other
        // namespace sees only its own entries.
        runtime.activate('online', sessionSurface('conv-1'));
        runtime.setDraft(runtime.activeKey(), 'session draft');
        expect(runtime.recoverySurface('online')).toBe('new:2');
        expect(runtime.recoverySurface('offline')).toBeNull();
    });
});

describe('runtime — B6 namespace-aware run lookup', () => {
    // Same-string online/offline ids are deliberately supported. A run in one
    // namespace must not be found (and therefore must not block delete, preload
    // or the poller) from the other.
    it('matches a session run only in its own namespace', () => {
        const runtime = createChatRuntime();
        runtime.activate('online', sessionSurface('shared-id'));
        const onlineRun = runtime.beginRun(runtime.activeKey(), {
            requestId: 'request-online',
            kind: 'send',
            sessionId: 'shared-id',
            mode: 'online',
            providerBase: '',
            controller: null
        });
        if (onlineRun === null) throw new Error('expected the online run');

        runtime.activate('offline', sessionSurface('shared-id'));
        const offlineRun = runtime.beginRun(runtime.activeKey(), {
            requestId: 'request-offline',
            kind: 'send',
            sessionId: 'shared-id',
            mode: 'offline',
            providerBase: 'http://provider.test/v1',
            controller: null
        });
        if (offlineRun === null) throw new Error('expected the offline run');

        expect(runtime.runForSession('shared-id', 'online')).toBe(onlineRun);
        expect(runtime.runForSession('shared-id', 'offline')).toBe(offlineRun);
        // The default is the ACTIVE namespace (offline right now).
        expect(runtime.runForSession('shared-id')).toBe(offlineRun);
    });

    it('reports no run when only the other namespace is busy', () => {
        const runtime = createChatRuntime();
        runtime.activate('online', sessionSurface('only-online'));
        const created = runtime.beginRun(runtime.activeKey(), {
            requestId: 'request-1',
            kind: 'send',
            sessionId: 'only-online',
            mode: 'online',
            providerBase: '',
            controller: null
        });
        if (created === null) throw new Error('expected the online run');

        expect(runtime.runForSession('only-online', 'offline')).toBeNull();
        expect(runtime.runForSession('only-online', 'online')).toBe(created);
    });
});

describe('runtime — forgetting a deleted conversation', () => {
    // The delete flow calls this after the store confirms the removal
    // (plugins/sessions.ts deleteSession). It must revoke the staged object URLs
    // AND leave no entry behind, so a later visit to the (recreated) id starts
    // empty instead of restoring a deleted chat's draft or error.
    it('revokes the staged previews and returns the key to its empty defaults', () => {
        const releasePreview = vi.fn();
        const runtime = createChatRuntime({ releasePreview });
        runtime.activate('online', runtime.mintSurface());
        const a = runtime.activeKey();
        runtime.setDraft(a, 'restored draft');
        runtime.setError(a, 'the failed send');
        runtime.setSystemDraft(a, 'be brief');
        runtime.setAttachments(
            a,
            Object.freeze([draftOf('a1', 'blob:a'), draftOf('a2', 'blob:b')])
        );

        runtime.forgetKey(a);

        // One release per staged URL, in attachment order and nothing else.
        expect(releasePreview.mock.calls).toEqual([['blob:a'], ['blob:b']]);
        expect(runtime.snapshot(a)).toEqual({
            key: a,
            namespace: 'online',
            surface: 'new:1',
            draft: '',
            attachments: [],
            pending: null,
            streaming: '',
            regeneratingIndex: null,
            error: '',
            systemDraft: '',
            editingSystem: false,
            phases: { sending: 0, saving: 0, loading: 0 },
            run: null,
            status: 'idle'
        });
    });

    // A first send migrates `new:<n>` onto `session:<id>` and keeps an alias so a
    // component that captured the old key still reaches the live entry. Once the
    // conversation is deleted, that alias must NOT resurrect the migrated entry —
    // otherwise deleting and recreating the same id would restore the old draft.
    // A second migration (a failed first turn followed by a retry) makes the alias
    // chain two links long; the whole chain must be dropped, not just the last hop.
    it('drops every migration alias that resolves to the forgotten key', () => {
        const releasePreview = vi.fn();
        const runtime = createChatRuntime({ releasePreview });
        const surface = runtime.mintSurface();
        runtime.activate('online', surface);
        const origin = runtime.activeKey();
        runtime.setDraft(origin, 'hello');
        runtime.setAttachments(origin, Object.freeze([draftOf('a1', 'blob:a')]));
        const migrated = runtime.migrateSurface(surface, sessionSurface('conv-1'));
        expect(migrated).toBe('online\u0000session:conv-1');
        const retried = runtime.migrateSurface('session:conv-1', sessionSurface('conv-2'));
        expect(retried).toBe('online\u0000session:conv-2');
        // Before the forget the whole chain still resolves to the live entry.
        expect(runtime.snapshot(origin).draft).toBe('hello');

        runtime.forgetKey(retried);

        // Both aliases are gone, so the old capture now reads its OWN empty entry —
        // assert it by exact value rather than only "not the old draft".
        expect(runtime.peek(migrated)).toBeUndefined();
        expect(runtime.peek(retried)).toBeUndefined();
        expect(runtime.snapshot(origin)).toEqual({
            key: origin,
            namespace: 'online',
            surface,
            draft: '',
            attachments: [],
            pending: null,
            streaming: '',
            regeneratingIndex: null,
            error: '',
            systemDraft: '',
            editingSystem: false,
            phases: { sending: 0, saving: 0, loading: 0 },
            run: null,
            status: 'idle'
        });
        expect(releasePreview.mock.calls).toEqual([['blob:a']]);
    });

    // A delete that races a conversation this runtime never opened must stay a
    // no-op: there is no entry to drop and no URL to revoke.
    it('does nothing for a key that was never created', () => {
        const releasePreview = vi.fn();
        const runtime = createChatRuntime({ releasePreview });
        const missing = runtime.keyFor('offline', runtime.sessionSurface('gone'));

        runtime.forgetKey(missing);

        expect(releasePreview.mock.calls).toEqual([]);
        expect(runtime.peek(missing)).toBeUndefined();
    });
});
