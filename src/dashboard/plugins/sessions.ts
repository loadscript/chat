// Chat SESSIONS plugin: the conversation lifecycle.
//
// Ports the four ping-pong flows of the pre-rebuild component, each of which is a
// tracked-id round trip against the ACTIVE mode's storage namespace:
//
//   list    <- the mount effect (components/ChatAssistantApp.tsx:2804-2831): ONLINE
//              asks the server for exactly the browser's TRACKED ids (the ones it
//              created) and prunes ids the server no longer returns; OFFLINE reads
//              the durable browser-local store. `services/conversations.ts` already
//              encodes both rules, so this file only moves the result into
//              `chat.sessions` and reports the failure.
//   select  <- `selectChat` (:3306-3348)
//   create  <- the tracked creation the send/prompt flows perform (:2487-2493 and
//              services/conversations.ts:157-164): POST -> track -> canonical GET.
//   delete  <- `deleteChat` (:3512-3548): DELETE -> untrack -> clear the selection
//              ONLY when the deleted row was the open chat.
//   rename  <- `saveTitle` (:3756-3789): the identified PUT with an explicit
//              `title`, which wins over the server's first-line derivation.
//   clear   <- NEW (issue 0003): the non-destructive DESELECT. CLIENT-ONLY — it
//              reuses the exact reset delete-active calls, with no store request and
//              no event, so an open chat can be closed without destroying its row.
//              SILENT (no `chat.session.selected`: its payload needs a real id),
//              a no-op on the null surface, and REFUSED while a save or a reply is
//              in flight (the record still owns the surface).
//
// EVERY flow pins its storage namespace with `namespaceStore()` BEFORE its first
// await and re-checks the epoch guard on every settle: the write always lands in
// the mode that started it (so a mid-flight switch loses no history), while the
// record / sidebar row / banner / busy flag are applied only while that mode and
// that surface are still current. That is the oracle's `modeEpoch` discipline
// (:3302-3347) with the session-switch half added, as the T3 brief requires.
//
// The commands return Promises (the contract's `-> void` / `-> string` describe
// the settled value). They NEVER reject: a failure becomes `chat.error` plus a
// `chat.error` event, matching the shipped banner behavior instead of throwing
// across the command boundary.
import type { DashboardPlugin } from '@rightless/dashboards';
import type { ChatMessage } from '../../api/conversation';
import {
    CHAT_CELLS_SERVICE,
    CHAT_EPOCH_SERVICE,
    CHAT_ERROR_EVENT,
    CHAT_RUNTIME_SERVICE,
    CHAT_SESSION_CLEAR_COMMAND,
    CHAT_SESSION_CREATE_COMMAND,
    CHAT_SESSION_DELETE_COMMAND,
    CHAT_SESSION_RENAME_COMMAND,
    CHAT_SESSION_SELECT_COMMAND,
    CHAT_SESSION_SELECTED_EVENT,
    CHAT_SESSION_CREATED_EVENT,
    CHAT_TRANSCRIPT_UPDATED_EVENT,
    PLUGIN_IDS,
    type ChatCells,
    type ChatEpoch,
    type ChatMode,
    type ChatPhase,
    type ChatSession,
    type ChatUsage,
    type NoticeEvent,
    type SessionCreatedEvent,
    type SessionRenameInput,
    type SessionSelectedEvent,
    type TranscriptUpdatedEvent
} from '../contract';
import { isNewSurface, type ChatRuntime, type ChatRuntimeKey } from '../runtime';
import {
    readStoredModel,
    storeStoredModel,
    defaultCollapsedIndices,
    mergeSummary,
    removeSummary,
    summaryFromRecord
} from './core';
import { namespaceStore, readableFailure } from './source';
import { forgetPreloadBindings } from '../preload';
import { describeChatOptions, type ChatConfig, type ChatPluginOptions } from './options';

/**
 * A conversation read is the boundary between two surfaces: the canonical
 * transcript, the collapse set and the open message editor all belong to the
 * record that was just opened. Written as ONE batch so no half-switched surface
 * is ever observable.
 *
 * R3: the composer draft, attachments, system-prompt draft/editor, pending/
 * streaming overlays and error are NOT reset here. They are conversation-keyed
 * (runtime.ts) and the core projects the target key's own entry when
 * `activeSessionId` changes, which is what makes switch-away/back lossless.
 * `activeSessionId` is written LAST: it is the cell the core watches to bump the
 * surface epoch and re-project the target key.
 */
const adoptRecord = (
    cells: ChatCells,
    sessionId: string | null,
    messages: readonly ChatMessage[],
    usage: ChatUsage | null | undefined
): void => {
    const frozen: readonly ChatMessage[] = Object.freeze([...messages]);
    cells.transcript.set(frozen);
    cells.collapsedTurns.set(defaultCollapsedIndices(frozen));
    cells.usage.set(usage ?? null);
    // The open inline editor belongs to the chat being left. The system-prompt
    // DRAFT does NOT reset here any more: it is conversation-keyed (R3), so
    // selecting a chat restores its own prompt draft and its own editor flag via
    // the core's projection. Closing the persisted-turn editor is surface-global
    // state and stays here.
    cells.editingIndex.set(null);
    // Explicit navigation always pins the opened chat to its latest turn
    // (the oracle's one-shot `selectionPin`, :3317-3320).
    cells.autoscroll.set(true);
    // Picking a chat closes the mobile drawer (md+ ignores it via CSS, :3323-3325).
    cells.drawerOpen.set(false);
    cells.activeSessionId.set(sessionId);
};

export function createSessionsPlugin(options: ChatPluginOptions = {}): DashboardPlugin {
    const config: ChatConfig = describeChatOptions(options);

    return {
        id: PLUGIN_IDS.chatSessions,
        // Reads `chat.cells` + the epoch guard during setup (the initial listing
        // subscribes to `chat.mode`), both registered by the core plugin.
        requires: [PLUGIN_IDS.chatCore],
        setup(api) {
            const cells = api.getService<ChatCells>(CHAT_CELLS_SERVICE);
            const epoch = api.getService<ChatEpoch>(CHAT_EPOCH_SERVICE);
            const runtime = api.getService<ChatRuntime>(CHAT_RUNTIME_SERVICE);
            let alive = true;

            /**
             * KEY-SCOPED BUSY RELEASE — the rule every flow's `finally` uses under
             * R3.
             *
             * The phase count belongs to the CONVERSATION that started the flow, so
             * saving A never greys B's composer. The release is deliberately NOT
             * epoch-gated: a mode switch makes the flow's surface writes stale, but
             * its key lives in the namespace that took the count, and a skipped
             * decrement would leave that conversation permanently 'saving'/'loading'
             * (and permanently unable to send) when the operator returns to it. The
             * old global tracker could be reset by the namespace switch; the keyed
             * counts cannot, so this `finally` must always settle its OWN key.
             */
            const releasePhase = (key: ChatRuntimeKey, phase: ChatPhase): void => {
                if (alive) runtime.endPhase(key, phase);
            };

            // The mode/provider options are per-dashboard; the live mode and base
            // are read from the cells, so a settings edit routes the next call.
            const storeFor = (mode: ChatMode): ReturnType<typeof namespaceStore> =>
                namespaceStore(config, mode, cells.providerBase.get());

            // A listing is a one-shot read, but its result still belongs to the
            // namespace that issued it: a mode switch during the GET must not drop
            // the OTHER mode's rows into the new sidebar.
            let listSequence = 0;
            /**
             * R2c: the sentence THIS listing path last reported, kept so a successful
             * listing can retire its OWN stale banner and nothing else.
             *
             * WHY OWNERSHIP-MATCHED RATHER THAN A BLANKET CLEAR: `chat.error` is one
             * shared cell, and every failing flow writes it (a failed send,
             * ./source.ts:878-887; a rejected rename, :424-429; the `chat.error` event
             * mirror in ./notices.ts:156-161). Clearing unconditionally here would wipe a
             * failure the operator has not seen yet, because this listing runs in the
             * background of every other flow (mount :460-462, mode switch :454-456). So
             * the success clears ONLY the exact text a previous listing emitted — which is
             * precisely the stale "the sidebar is down" banner the recovery must replace.
             *
             * No event is emitted for the clear: the banner renders from the STATE
             * (`components/ChatStage.tsx:320-324` reads `chat.error`), and this is the
             * same "a success retires the banner" move ./notices.ts:176-187 already makes
             * for a completed turn and a rewritten transcript.
             */
            let listError = '';
            /**
             * B4: a listing answers with the server's snapshot at REQUEST time, so a
             * `GET /sessions` that was slow enough to overlap a row mutation would
             * otherwise apply a snapshot that predates the mutation: a fresh create
             * disappears, a deleted row reappears, a rename reverts. `listSequence`
             * only orders listings against each other — it cannot see mutations.
             *
             * Every local row mutation records its kind and id here, under a monotonic
             * epoch. A listing captures the epoch at its start; if the epoch moved, it
             * reconciles the parked rows with the current local list instead of
             * replacing it. The journal is bounded (a listing is a seconds-long
             * window, and only user gestures append), and a listing whose entire
             * window has been trimmed simply applies nothing rather than trusting a
             * snapshot it knows is stale.
             */
            type SessionRowMutationKind = 'create' | 'delete' | 'rename';
            const ROW_MUTATION_JOURNAL_LIMIT = 512;
            let rowMutationEpoch = 0;
            // Epoch of the OLDEST entry the bounded journal has dropped. A listing
            // that started before it cannot reconstruct its window and must not
            // apply its snapshot.
            let rowMutationFloor = 0;
            const rowMutations: Array<{
                epoch: number;
                // The namespace whose VISIBLE row list the mutation changed. Same-
                // string ids may exist in both namespaces (B6), so a deletion in one
                // must never reconcile a listing of the other.
                mode: ChatMode;
                kind: SessionRowMutationKind;
                id: string;
            }> = [];
            const noteRowMutation = (
                mode: ChatMode,
                kind: SessionRowMutationKind,
                id: string
            ): void => {
                rowMutationEpoch += 1;
                rowMutations.push({ epoch: rowMutationEpoch, mode, kind, id });
                if (rowMutations.length > ROW_MUTATION_JOURNAL_LIMIT) {
                    const dropped = rowMutations.shift();
                    if (dropped !== undefined) rowMutationFloor = dropped.epoch;
                }
            };
            /**
             * Apply a parked listing WITHOUT undoing newer local row truth. For every
             * id touched since the list started, the local row is the authority:
             * a delete drops the fetched row, a create that the snapshot predates is
             * re-added at its local position (the sidebar's newest-first order), and a
             * rename keeps the local summary's title. Untouched ids follow the server.
             */
            const reconcileListedSessions = (
                fetched: readonly ChatSession[],
                changed: ReadonlyArray<{ kind: SessionRowMutationKind; id: string }>
            ): readonly ChatSession[] => {
                const kindOf = new Map<string, SessionRowMutationKind>();
                for (const mutation of changed) kindOf.set(mutation.id, mutation.kind);
                const local = cells.sessions.get();
                const localById = new Map(
                    local.map((row) => [row.conversationId, row] as const)
                );
                const fetchedIds = new Set(fetched.map((row) => row.conversationId));
                const reconciled: ChatSession[] = [];
                for (const row of fetched) {
                    const kind = kindOf.get(row.conversationId);
                    if (kind === 'delete') continue;
                    if (kind === 'create' || kind === 'rename') {
                        const newer = localById.get(row.conversationId);
                        if (newer !== undefined) reconciled.push(newer);
                        else if (kind === 'rename') reconciled.push(row);
                        continue;
                    }
                    reconciled.push(row);
                }
                // A create the parked snapshot predates has no fetched row; its
                // local summary is newer than the snapshot, so it survives — in the
                // sidebar's order (newest first, exactly `mergeSummary`'s prepend).
                const created = local.filter(
                    (row) =>
                        kindOf.get(row.conversationId) === 'create' &&
                        !fetchedIds.has(row.conversationId)
                );
                return Object.freeze([...created, ...reconciled]);
            };
            const refreshSessions = async (): Promise<void> => {
                const attempt = ++listSequence;
                // Row-mutation watermark: any create/delete/rename that lands while
                // this listing is in flight invalidates its full-replace semantics
                // (B4), even though the listing itself is still the latest attempt.
                const mutations = rowMutationEpoch;
                const guard = epoch.capture();
                const key = runtime.activeKey();
                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';
                const store = storeFor(mode);
                runtime.beginPhase(key, 'loading');

                try {
                    // ONLINE: the tracked-id cache is the sidebar's authority (the
                    // facade prunes ids the server no longer returns); OFFLINE: the
                    // local store is already browser-scoped, so the facade ignores
                    // the filter (services/conversations.ts:136-155).
                    //
                    // The requested set is ALSO the B4 watermark for ids this page
                    // cannot know about: every row tracked NOW but not requested was
                    // created after this listing started (a send's first-turn record
                    // or the New-chat command), so it is newer than the snapshot.
                    const requested = store.tracked();
                    const requestedIds = new Set(requested);
                    const rows = await store.list(requested);
                    if (!alive) return;
                    if (attempt !== listSequence) return;
                    if (!epoch.namespaceCurrent(guard)) return;
                    if (mutations < rowMutationFloor) {
                        // The journal no longer reaches back to this listing's start
                        // (hundreds of gestures inside one request): the exact
                        // mutations to reconcile are unknown, so a snapshot known to
                        // be stale is not applied at all. Local truth stays.
                    } else {
                        const changed = rowMutations.filter(
                            (mutation) => mutation.epoch > mutations && mutation.mode === mode
                        );
                        const applied =
                            changed.length === 0
                                ? Object.freeze([...rows])
                                : reconcileListedSessions(rows, changed);
                        // A row whose id was never requested cannot be in the page:
                        // it was created after the snapshot. If it is still tracked
                        // (a create tracks before its merge), it is newer truth and
                        // survives at the front, exactly where `mergeSummary` put it.
                        // A row deleted meanwhile is untracked, so it is not rescued.
                        const trackedNow = new Set(store.tracked());
                        const appliedIds = new Set(
                            applied.map((row) => row.conversationId)
                        );
                        const unseen = cells.sessions
                            .get()
                            .filter(
                                (row) =>
                                    !requestedIds.has(row.conversationId) &&
                                    trackedNow.has(row.conversationId) &&
                                    !appliedIds.has(row.conversationId)
                            );
                        cells.sessions.set(
                            unseen.length === 0
                                ? applied
                                : Object.freeze([...unseen, ...applied])
                        );
                    }
                    // R2c: the sidebar recovered, so the banner THIS path wrote goes with
                    // it. The ownership test is the text equality against `listError`
                    // (declared above); any other flow's sentence is left alone. A success
                    // does NOT forget `listError` — the banner can be re-stamped with the
                    // same sentence (the `chat.error` mirror writes it from the event a
                    // failing listing emitted), and only the next list FAILURE replaces it.
                    // The pre-rebuild effect only ever WROTE the banner (:2820-2822), which
                    // is why a failed listing stayed on screen even after the sidebar had
                    // visibly reloaded — the reported staleness.
                    if (listError.length > 0 && cells.error.get() === listError) cells.error.set('');
                } catch (reason) {
                    if (!alive) return;
                    if (attempt !== listSequence) return;
                    if (!epoch.namespaceCurrent(guard)) return;
                    const message = readableFailure(reason);
                    listError = message;
                    cells.error.set(message);
                    api.emit(CHAT_ERROR_EVENT, { message } satisfies NoticeEvent);
                } finally {
                    // Only the newest attempt may clear the busy label, and never
                    // into a namespace that has moved on (see releasePhase).
                    releasePhase(key, 'loading');
                }
            };

            const createSession = async (): Promise<string | null> => {
                if (!alive) return null;
                const guard = epoch.capture();
                const key = runtime.activeKey();
                // Navigation generation: a slower create must never steal a newer
                // selection (the reported race). The sidebar row is still merged; only
                // the surface adoption is skipped.
                const selection = runtime.beginSelection();
                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';
                const store = storeFor(mode);
                runtime.beginPhase(key, 'saving');
                runtime.setError(key, '');
                try {
                    // The record starts EMPTY (the server derives the title from the
                    // first completed pair). `model` is sent only when one is
                    // selected: both stores reject a blank model field
                    // (api/offline.ts:314-328), and a brand-new browser with no
                    // catalog yet has nothing to send.
                    const chosen = cells.model.get() || readStoredModel();
                    const request = chosen ? { model: chosen } : {};
                    const record = await store.create(request);
                    if (!alive) return record.conversationId;
                    if (!epoch.namespaceCurrent(guard)) return record.conversationId;
                    cells.sessions.set((previous) => mergeSummary(previous, summaryFromRecord(record)));
                    // B4: the row is newer than any listing already in flight.
                    noteRowMutation(mode, 'create', record.conversationId);
                    const created: SessionCreatedEvent = {
                        sessionId: record.conversationId,
                        title: record.title
                    };
                    api.emit(CHAT_SESSION_CREATED_EVENT, created);
                    if (!runtime.selectionCurrent(selection)) return record.conversationId;
                    // A create from a new-chat gesture carries that gesture's draft
                    // and attachments into the created conversation (the pre-R3
                    // draft survived a create globally); selecting an EXISTING row
                    // is the other path and never migrates. A migrated-but-unselected
                    // first-send id (cell null, no live run — e.g. after a failed first
                    // turn) is still the new-chat surface, so it migrates too.
                    if (
                        !isNewSurface(runtime.surface()) &&
                        cells.activeSessionId.get() === null &&
                        runtime.run() === null
                    ) {
                        runtime.migrateSurface(
                            runtime.surface(),
                            runtime.sessionSurface(record.conversationId)
                        );
                    } else {
                        runtime.adoptSession(record.conversationId);
                    }
                    adoptRecord(cells, record.conversationId, record.messages, record.usage);
                    const selected: SessionSelectedEvent = { sessionId: record.conversationId };
                    api.emit(CHAT_SESSION_SELECTED_EVENT, selected);
                    const updated: TranscriptUpdatedEvent = {
                        sessionId: record.conversationId,
                        turnCount: record.messages.length
                    };
                    api.emit(CHAT_TRANSCRIPT_UPDATED_EVENT, updated);
                    return record.conversationId;
                } catch (reason) {
                    if (alive && epoch.namespaceCurrent(guard) && runtime.selectionCurrent(selection)) {
                        const message = readableFailure(reason);
                        runtime.setError(runtime.activeKey(), message);
                        api.emit(CHAT_ERROR_EVENT, {
                            message,
                            key: runtime.activeKey()
                        } satisfies NoticeEvent);
                    }
                    return null;
                } finally {
                    releasePhase(key, 'saving');
                }
            };

            const selectSession = async (sessionId: string): Promise<void> => {
                if (!alive) return;
                const guard = epoch.capture();
                const key = runtime.activeKey();
                // Latest-intent token: slow A-then-B selection must settle B, and a
                // create/delete/prompt-create that started earlier must not override
                // the newer pick.
                const selection = runtime.beginSelection();
                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';
                const store = storeFor(mode);
                runtime.beginPhase(key, 'loading');
                try {
                    // A missing id rejects with the 404-equivalent message, which
                    // the catch below surfaces in the banner instead of loading a
                    // phantom surface (:3310-3312).
                    //
                    // ONLINE adds one more read beside the record: the editable
                    // system prompt, which the harness stores as the ENTRY agent's
                    // INSTRUCTION rather than as a transcript entry, so it
                    // has no place in `ConversationRecord`. It is issued in
                    // parallel (the record read owns the surface either way) and a
                    // failure degrades to "no override", never to a failed open:
                    // the prompt is a detail, the transcript is the chat.
                    const promptPromise: Promise<string | null> =
                        typeof store.systemPrompt === 'function'
                            ? store.systemPrompt(sessionId).catch(() => null)
                            : Promise.resolve(null);
                    const record = await store.read(sessionId);
                    if (!alive) return;
                    // Latest-intent gate: a slower read must never apply over a
                    // newer selection, and the mode must not have moved.
                    if (!runtime.selectionCurrent(selection)) return;
                    if (!epoch.namespaceCurrent(guard)) return;
                    // Inherit the conversation's recorded model ONLY when the
                    // browser has not remembered one yet; the inherited model then
                    // becomes the remembered one (`applyModelMemory`, :3169-3176).
                    // THE GATE IS THE STORED VALUE, NOT THE CELL: the catalog effect
                    // adopts a DEFAULT model into the cell without persisting it
                    // (plugins/source.ts:727-769 suppresses the subscription on purpose,
                    // :760-765), so a fresh browser's cell is already occupied by
                    // something the operator never chose. Gating on `!cells.model.get()`
                    // would then let that silent catalog default outrank the
                    // conversation's own recorded model — exactly the drift the oracle
                    // avoids by reading `readRememberedModel()`.
                    const hadRememberedModel = readStoredModel();
                    if (!hadRememberedModel && record.model) {
                        // Both halves, in the oracle's order (:3173-3174 writes the
                        // selection then remembers it). `storeStoredModel` first, so a
                        // record whose model the cell ALREADY carries still gets
                        // persisted (an equal cell write is a SameValueZero no-op and
                        // would notify the persistence subscription in source.ts not at
                        // all).
                        storeStoredModel(record.model);
                        cells.model.set(record.model);
                    }
                    adoptRecord(cells, record.conversationId, record.messages, record.usage);

                    // The draft bubble is the online prompt's surface: `adoptRecord`
                    // cleared it along with the previous chat's editors, and only
                    // now does this conversation's own override land. A transcript
                    // that already leads with a system message keeps the draft
                    // empty, so the persisted turn stays the single representation
                    // (the draft bubble only renders while there is no leading row).
                    const prompt = await promptPromise;

                    // `namespaceCurrent` + the opened id, NOT `surfaceCurrent`:
                    // `adoptRecord` has already written `chat.activeSessionId`, and
                    // that write is itself the surface switch the core counts, so a
                    // post-adopt surface check would fail on every real switch.
                    if (
                        alive &&
                        runtime.selectionCurrent(selection) &&
                        epoch.namespaceCurrent(guard) &&
                        cells.activeSessionId.get() === record.conversationId &&
                        prompt !== null &&
                        prompt.trim().length > 0 &&
                        record.messages[0]?.role !== 'system' &&
                        // R3: a draft already staged for THIS conversation is an
                        // unsaved edit the operator made before switching away.
                        // Re-seeding it from the persisted instruction would throw
                        // that edit away on the return trip; only an empty keyed
                        // draft adopts the server's current value.
                        runtime.snapshot(runtime.activeKey()).systemDraft.length === 0
                    ) {
                        // Conversation-keyed prompt draft: the core projects it to
                        // `chat.systemDraft` while this record is open.
                        runtime.setSystemDraft(runtime.activeKey(), prompt);
                    }
                    // B1: opening a conversation is NAVIGATION, not a successful
                    // retry. The transcript-updated event below is the notices
                    // rule's "a rewrite retires the banner", so a keyed failure
                    // that PREDATES this select (a background send that left a
                    // recoverable draft on this very conversation) would be erased
                    // exactly when the operator travels back to the input it
                    // explains. Capture the target's own sentence now and restore
                    // it after the success events; a select-generated failure comes
                    // from the catch below and is untouched.
                    const keyedFailure =
                        runtime.peek(
                            runtime.keyFor(mode, runtime.sessionSurface(record.conversationId))
                        )?.error ?? '';
                    const selected: SessionSelectedEvent = { sessionId: record.conversationId };
                    api.emit(CHAT_SESSION_SELECTED_EVENT, selected);
                    const updated: TranscriptUpdatedEvent = {
                        sessionId: record.conversationId,
                        turnCount: record.messages.length
                    };
                    api.emit(CHAT_TRANSCRIPT_UPDATED_EVENT, updated);
                    if (
                        keyedFailure !== '' &&
                        alive &&
                        runtime.selectionCurrent(selection) &&
                        epoch.namespaceCurrent(guard) &&
                        cells.activeSessionId.get() === record.conversationId
                    ) {
                        runtime.setError(runtime.activeKey(), keyedFailure);
                        cells.error.set(keyedFailure);
                    }
                } catch (reason) {
                    // A banner belonging to the previous namespace: the switch
                    // already cleared the new one, so a stale failure must not
                    // re-surface it (:3336-3342). A failure that loses the
                    // latest-intent race is dropped entirely.
                    if (alive && epoch.namespaceCurrent(guard) && runtime.selectionCurrent(selection)) {
                        const message = readableFailure(reason);
                        const target = runtime.activeKey();
                        runtime.setError(target, message);
                        api.emit(CHAT_ERROR_EVENT, {
                            message,
                            key: target
                        } satisfies NoticeEvent);
                    }
                } finally {
                    releasePhase(key, 'loading');
                }
            };

            /**
             * DESELECT (issue 0003) — the non-destructive twin of delete-active.
             *
             * Reuses the EXACT reset the delete path already proves
             * (`adoptRecord(cells, null, [], null)` in `deleteSession`): transcript,
             * collapse set, usage, system draft, both editor flags, autoscroll, drawer
             * and banner return to their empty values, and `chat.activeSessionId` is
             * written LAST to null (see `adoptRecord` above — the core plugin's epoch
             * bump then sees a finished batch).
             *
             * CLIENT-ONLY BY CONSTRUCTION: nothing is read, posted, put or deleted,
             * `chat.sessions` is never written (so the sidebar row and its title stay),
             * and the tracked-id cache is untouched — the conversation remains
             * reopenable. That is what separates this from `deleteSession`, and it is
             * why there is no epoch guard: there is no await that could go stale.
             *
             * NO EVENT: `chat.session.selected` is `{ sessionId: string }` (contract.ts),
             * and a clear has no id to announce. Every surface (sidebar `aria-current`,
             * stage empty state, inspector "No conversation", composer `+` visibility)
             * reads the cells, which are authoritative, so no `chat.session.cleared`
             * event was added.
             *
             * GUARDS (issue 0003 policy): the null surface is a strict NO-OP —
             * re-adopting would wipe a system-prompt draft that legitimately belongs
             * to that surface (plugins/system-prompt.ts edits it from `null`), and
             * "clear again" must stay harmless. While the open conversation is being
             * SAVED or a REPLY is in flight the command is REFUSED: the record still
             * owns the surface, and silently abandoning a stream would strand the
             * generation behind a null surface. The sidebar's already-selected row
             * is the gesture that dispatches this command; the command is the real
             * authority on both refusals.
             */
            const clearSession = (): void => {
                if (!alive) return;
                // Refuse while a run or a save owns the OPEN conversation. Both are
                // keyed to that conversation, so clearing an idle B while A streams or
                // saves is allowed (the R3 requirement); only the conversation being
                // abandoned is guarded.
                const key = runtime.activeKey();
                if (
                    runtime.run(key) !== null ||
                    runtime.isBusy(key, 'sending') ||
                    runtime.isBusy(key, 'saving')
                ) {
                    return;
                }
                if (cells.activeSessionId.get() === null) return;
                // Latest intent: a prompt auto-create or a slower select that began
                // earlier must not re-take the surface after this clear.
                runtime.beginSelection();
                adoptRecord(cells, null, [], null);
            };

            const deleteSession = async (sessionId: string): Promise<void> => {
                if (!alive) return;
                const activeNamespace = runtime.namespace();
                const targetKey = runtime.keyFor(
                    activeNamespace,
                    runtime.sessionSurface(sessionId)
                );
                // CONSERVATIVE: a conversation that is running or being saved is not
                // deletable. Deleting an idle B while A runs remains allowed — the
                // guard is per key, not the old shared `saving` label. B6: the run
                // lookup is scoped to THIS namespace, so a same-string run in the
                // other transport can neither block nor be deleted by this call.
                if (
                    runtime.runForSession(sessionId, activeNamespace) !== null ||
                    runtime.isBusy(targetKey, 'saving')
                ) {
                    return;
                }
                const guard = epoch.capture();
                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';
                const store = storeFor(mode);
                const wasActive = cells.activeSessionId.get() === sessionId;
                // Deleting the OPEN chat invalidates navigation commands that began
                // before it: their read may still resolve and try to re-open the id
                // that is now gone (latest-intent rule). A delete of an idle row
                // leaves navigation alone — the B5 fix below observes the LIVE id,
                // so a select of the deleted row that lands during the request is
                // cleared by the current-id check rather than by an epoch.
                if (wasActive) runtime.beginSelection();
                runtime.beginPhase(targetKey, 'saving');
                try {
                    // The facade untracks the id only AFTER the store confirms the
                    // removal, so a failed DELETE keeps the conversation tracked and
                    // restorable (services/conversations.ts:185-192).
                    await store.remove(sessionId);
                    // T2: a deleted conversation can neither keep a preload (target)
                    // nor serve as one (source), so BOTH directions of THIS mode's
                    // local binding document go with it. Cleanup runs before the
                    // epoch check because the record is really gone in its captured
                    // namespace even when this window has already moved on; the write
                    // is best-effort by contract (../preload.ts
                    // `forgetPreloadBindings`), so a full localStorage cannot fail a
                    // delete that already landed. Online references held by ANOTHER
                    // client are the server's to report — MISSING locally is exactly
                    // the documented orphaning case.
                    forgetPreloadBindings(mode, sessionId);
                    if (!alive) return;
                    if (!epoch.namespaceCurrent(guard)) {
                        // The removal landed in the CAPTURED namespace while this
                        // window moved to another one. Its key is not active here,
                        // so dropping it cannot resurrect anything on screen.
                        runtime.forgetKey(targetKey);
                        return;
                    }
                    cells.sessions.set((previous) => removeSummary(previous, sessionId));
                    // B4: the removal is newer than any listing already in flight.
                    noteRowMutation(mode, 'delete', sessionId);
                    // B5: the surface reset follows the CURRENT active id, not the id
                    // that was active when the DELETE started. Deleting an idle B and
                    // then selecting B while the request is in flight leaves the
                    // deleted record open unless this observes the newer choice; a
                    // different conversation selected meanwhile keeps the surface
                    // (the id check is what protects it, and the selection token is
                    // no longer consulted — selecting B itself advances the epoch).
                    if (cells.activeSessionId.get() === sessionId) {
                        // Deleting the OPEN chat returns to a fresh new-chat
                        // surface; the model selection survives either way
                        // (:3525-3535 and startNewChat, :3476-3496).
                        adoptRecord(cells, null, [], null);
                    }
                    // R3: the record is GONE, so its keyed buffers (draft,
                    // attachments and their object URLs, overlays, phases) must not
                    // linger and be restored by a later visit to a resurrected id
                    // (../runtime.ts:630 `forgetKey` drops aliases that target it,
                    // so a stale captured surface key cannot recreate the old
                    // entry either). Runs and in-flight saves were refused above,
                    // so no live flow still owns this key. ORDER MATTERS: the call
                    // is after the adoptRecord reset above, because a forget of the
                    // key the core is currently projecting would be immediately
                    // recreated empty by `applyRuntime`'s `snapshot()`.
                    runtime.forgetKey(targetKey);
                } catch (reason) {
                    if (alive && epoch.namespaceCurrent(guard)) {
                        const message = readableFailure(reason);
                        runtime.setError(targetKey, message);
                        api.emit(CHAT_ERROR_EVENT, {
                            message,
                            key: targetKey
                        } satisfies NoticeEvent);
                    }
                } finally {
                    releasePhase(targetKey, 'saving');
                }
            };

            const renameSession = async (input: SessionRenameInput): Promise<void> => {
                if (!alive) return;
                const sessionId = input?.sessionId ?? '';
                const title = (input?.title ?? '').trim();
                // Blank titles are forbidden (the server derives one from the first
                // user turn), and an unchanged title needs no request at all — both
                // guards of `saveTitle` (:3759-3761).
                if (!sessionId || !title) return;
                // The second half of that guard, which the comment above has always
                // claimed: the sidebar row IS the persisted title this editor was
                // seeded from, so an unchanged name means there is nothing to write.
                // Without it, every no-op blur/Enter in the title field re-PUTs the
                // WHOLE history (the rename rides the identified whole-history PUT) and
                // bumps `updatedAt` for nothing. A row that is not in the sidebar at all
                // (an add-on renaming an unknown id) still falls through and asks.
                const persistedTitle = cells.sessions
                    .get()
                    .find((candidate) => candidate.conversationId === sessionId)?.title;
                if (persistedTitle === title) return;
                const guard = epoch.capture();
                const targetKey = runtime.keyFor(
                    runtime.namespace(),
                    runtime.sessionSurface(sessionId)
                );
                // A rename owns the TARGET record only: renaming idle B while A saves
                // or streams is allowed.
                if (runtime.isBusy(targetKey, 'saving')) return;
                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';
                const store = storeFor(mode);
                runtime.beginPhase(targetKey, 'saving');
                try {
                    // The rename rides the whole-history PUT: the history
                    // round-trips unchanged while the explicit title wins over the
                    // server's first-line derivation. The active surface already
                    // holds its messages, so it needs no extra read; any other row
                    // is read first so its history is sent verbatim.
                    const isActive = cells.activeSessionId.get() === sessionId;
                    const messages: ChatMessage[] = isActive
                        ? [...cells.transcript.get()]
                        : (await store.read(sessionId)).messages;
                    if (!isActive && (!alive || !epoch.namespaceCurrent(guard))) return;
                    const record = await store.replace(sessionId, { messages, title });
                    if (!alive) return;
                    if (!epoch.namespaceCurrent(guard)) return;
                    cells.sessions.set((previous) => mergeSummary(previous, summaryFromRecord(record)));
                    // B4: the new title is newer than any listing already in flight.
                    noteRowMutation(mode, 'rename', sessionId);
                    // Apply the canonical record only while the same conversation is
                    // still open; a selection made during the PUT wins.
                    if (
                        isActive &&
                        cells.activeSessionId.get() === sessionId &&
                        runtime.isActive(targetKey) &&
                        epoch.namespaceCurrent(guard)
                    ) {
                        adoptRecord(cells, record.conversationId, record.messages, record.usage);
                    }
                    runtime.setError(targetKey, '');
                } catch (reason) {
                    if (alive && epoch.namespaceCurrent(guard)) {
                        const message = readableFailure(reason);
                        runtime.setError(targetKey, message);
                        api.emit(CHAT_ERROR_EVENT, {
                            message,
                            key: targetKey
                        } satisfies NoticeEvent);
                    }
                } finally {
                    releasePhase(targetKey, 'saving');
                }
            };

            // ——— commands ——————————————————————————————————————————————————————
            api.command<void, Promise<string | null>>(CHAT_SESSION_CREATE_COMMAND, () =>
                createSession()
            );
            api.command<string, Promise<void>>(CHAT_SESSION_SELECT_COMMAND, (sessionId) =>
                selectSession(sessionId)
            );
            // Deselect: no input, no settled output, no store call (issue 0003).
            api.command<void, void>(CHAT_SESSION_CLEAR_COMMAND, () => clearSession());
            api.command<string, Promise<void>>(CHAT_SESSION_DELETE_COMMAND, (sessionId) =>
                deleteSession(sessionId)
            );
            api.command<SessionRenameInput, Promise<void>>(CHAT_SESSION_RENAME_COMMAND, (input) =>
                renameSession(input)
            );

            // ——— tracked-id listing on mount, and on every mode switch ——————————
            // The two triggers of the oracle's list effect (deps [baseUrl, offline],
            // :2831): the first mount, and a mode change (each mode's sidebar owns
            // its own namespace, so the two histories never mix).
            const onModeChange = cells.mode.subscribe(() => {
                void refreshSessions();
            });

            // Deferred one microtask, so composition finishes (every plugin
            // registered, every service published) before the first request.
            queueMicrotask(() => {
                if (alive) void refreshSessions();
            });

            return () => {
                alive = false;
                onModeChange();
            };
        }
    };
}

/** The default-configured sessions plugin (deployment defaults; see ./chat.ts). */
export const sessionsPlugin: DashboardPlugin = createSessionsPlugin();
