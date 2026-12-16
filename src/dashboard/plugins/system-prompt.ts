// Chat SYSTEM-PROMPT plugin: the leading system turn and its draft.
//
// THE MODEL (ported from `startSystemPromptEdit` / `saveSystemPromptDraft` /
// `cancelSystemPromptDraft`, components/ChatAssistantApp.tsx:3202-3298):
//
//   A chat's opening system prompt has TWO representations, and exactly one is
//   live at a time:
//     - a PERSISTED leading system message (`chat.transcript[0].role === 'system'`),
//       rendered as a normal turn and editable through chat.message.update;
//     - a LOCAL DRAFT (`chat.systemDraft`), rendered as the draft turn at the TOP
//       of the list whenever the transcript has no leading system message. While
//       empty that turn shows the placeholder "no prompt"; a non-empty blur commit
//       is persisted immediately by chat.system.save.
//   The draft turn's identity is the index -1 SENTINEL — the same sentinel the
//   oracle used in its sticky/collapsed bookkeeping (:2541-2545, :3004-3007), so
//   `chat.collapsedTurns` may contain -1 and `chat.turn.toggle(-1)` folds the draft
//   turn. `chat.editingSystem` is the draft turn's own inline-editor flag; the
//   persisted turns use `chat.editingIndex` instead, and the two are never set at
//   the same time.
//
//   Persistence splits on whether a record already exists: an existing conversation
//   prepends the prompt with a whole-history PUT (an append could only attach it at
//   the END, and the leading block must stay at index 0), while a new-chat surface
//   creates a record of its OWN through POST `systemPrompt` — otherwise leaving the
//   page before the first user send loses the edit (:3243-3258).
//
//   The draft text, its editor and the collapse set are cleared on new chat, on
//   session switch and after a completed send; those resets live with the flows
//   that own them (plugins/sessions.ts, plugins/source.ts), not here.
import type { DashboardPlugin } from '@rightless/dashboards';
import type { ChatMessage } from '../../api/conversation';
import {
    CHAT_CELLS_SERVICE,
    CHAT_EPOCH_SERVICE,
    CHAT_ERROR_EVENT,
    CHAT_RUNTIME_SERVICE,
    CHAT_SESSION_CREATED_EVENT,
    CHAT_SYSTEM_BEGIN_COMMAND,
    CHAT_SYSTEM_CANCEL_COMMAND,
    CHAT_SYSTEM_DRAFT_SET_COMMAND,
    CHAT_SYSTEM_SAVE_COMMAND,
    CHAT_TRANSCRIPT_UPDATED_EVENT,
    PLUGIN_IDS,
    type ChatCells,
    type ChatEpoch,
    type ChatMode,
    type NoticeEvent,
    type SessionCreatedEvent,
    type TranscriptUpdatedEvent
} from '../contract';
import { isNewSurface, type ChatRuntime, type ChatRuntimeKey } from '../runtime';
import {
    defaultCollapsedIndices,
    isRegenerating,
    mergeSummary,
    summaryFromRecord
} from './core';
import { namespaceStore, readableFailure } from './source';
import { describeChatOptions, type ChatConfig, type ChatPluginOptions } from './options';

export function createSystemPromptPlugin(options: ChatPluginOptions = {}): DashboardPlugin {
    const config: ChatConfig = describeChatOptions(options);

    return {
        id: PLUGIN_IDS.chatSystemPrompt,
        // Reads `chat.cells` + the keyed runtime + the epoch guard during setup.
        requires: [PLUGIN_IDS.chatCore],
        setup(api) {
            const cells = api.getService<ChatCells>(CHAT_CELLS_SERVICE);
            const epoch = api.getService<ChatEpoch>(CHAT_EPOCH_SERVICE);
            const runtime = api.getService<ChatRuntime>(CHAT_RUNTIME_SERVICE);
            let alive = true;

            const storeFor = (mode: ChatMode) =>
                namespaceStore(config, mode, cells.providerBase.get());

            /**
             * Move the new-chat gesture onto the record a prompt save created.
             * A migrated-but-unselected first-send id (cell null, no live run) is
             * still the new-chat surface and migrates too; a live run never moves.
             */
            const adoptCreated = (sessionId: string): void => {
                if (
                    !isNewSurface(runtime.surface()) &&
                    cells.activeSessionId.get() === null &&
                    runtime.run() === null
                ) {
                    runtime.migrateSurface(runtime.surface(), runtime.sessionSurface(sessionId));
                    return;
                }
                runtime.adoptSession(sessionId);
            };

            /** Report a conversation-scoped failure (see CHAT_RUNTIME_SERVICE). */
            const report = (key: ChatRuntimeKey, message: string): void => {
                runtime.setError(key, message);
                api.emit(CHAT_ERROR_EVENT, { message, key } satisfies NoticeEvent);
            };

            /**
             * Commit the draft bubble's delivered text.
             *
             * The order below is the oracle's and it is load-bearing
             * (components/ChatAssistantApp.tsx:3223-3297): the editor flag closes
             * FIRST (a save that fails still leaves the operator out of the editor
             * with their text visible for a retry), the trimmed draft is written
             * next so a failed persist keeps it, and only then does the persist
             * branch run. A blank commit clears the draft and issues NO request
             * (the storage layer rejects an empty system message).
             *
             * Resolves true ONLY when the prompt was persisted for the surface
             * that committed it. The view uses that truthful result to pulse the
             * system turn green instead of raising a "saved" notice window.
             */
            const saveSystemPrompt = async (): Promise<boolean> => {
                if (!alive) return false;
                // The draft, its editor flag and its save lock are all keyed to the
                // conversation being edited (R3). A save in A never gates B.
                const key = runtime.activeKey();
                const selection = runtime.beginSelection();
                const entry = runtime.snapshot(key);
                const text = entry.systemDraft.trim();
                const sessionId = cells.activeSessionId.get();
                runtime.setEditingSystem(key, false);
                runtime.setSystemDraft(key, text);
                if (!text) return false;
                // A live regeneration owns the transcript: offline this save is a
                // whole-history PUT, so committing it now would be silently reverted
                // by the regeneration's completion write. The draft text stays for a
                // retry once the regeneration settles.
                if (isRegenerating(cells)) return false;
                // The prompt PUT/create owns ITS conversation until it settles.
                if (runtime.isBusy(key, 'saving')) return false;

                // EPOCH GUARD: the persist belongs to the namespace at COMMIT time.
                const guard = epoch.capture();
                const mode: ChatMode = cells.mode.get() === 'offline' ? 'offline' : 'online';
                const store = storeFor(mode);
                runtime.beginPhase(key, 'saving');

                // ─── ONLINE: the prompt is an AGENT INSTRUCTION, not a message ───
                // The harness conversation has no leading system entry to prepend:
                // its opening prompt is the ENTRY agent's `instruction` override
                // (`PATCH /sessions/{id}/agents/{id}`), which never appears in the
                // transcript. The draft bubble STAYS as its representation.
                let saved = false;
                if (mode === 'online') {
                    try {
                        let conversationId = sessionId;

                        if (conversationId === null) {
                            // A new-chat prompt needs a conversation of its own, or
                            // leaving the page loses the edit. It becomes the open
                            // surface ONLY while this save still owns the latest
                            // navigation intent.
                            const model = cells.model.get();
                            const created = await store.create(
                                model ? { model, systemPrompt: text } : { systemPrompt: text }
                            );

                            conversationId = created.conversationId;
                            if (!alive) return false;
                            if (!epoch.namespaceCurrent(guard)) return false;
                            cells.sessions.set((previous) =>
                                mergeSummary(previous, summaryFromRecord(created))
                            );
                            const createdEvent: SessionCreatedEvent = {
                                sessionId: created.conversationId,
                                title: created.title
                            };
                            api.emit(CHAT_SESSION_CREATED_EVENT, createdEvent);
                            if (!runtime.selectionCurrent(selection)) return false;
                            // Migrate the new-chat key onto the created record so the
                            // prompt draft and the composer draft travel with it.
                            adoptCreated(created.conversationId);
                            cells.activeSessionId.set(created.conversationId);
                        } else {
                            await store.setSystemPrompt?.(conversationId, text);
                            if (!alive) return false;
                            if (!epoch.namespaceCurrent(guard)) return false;
                        }

                        runtime.setError(key, '');
                        saved = true;
                    } catch (reason) {
                        if (alive && epoch.namespaceCurrent(guard)) {
                            report(key, readableFailure(reason));
                        }
                    } finally {
                        // NOT epoch-gated: the count belongs to THIS key, so a mode
                        // switch must not strand the old conversation 'saving' (see
                        // plugins/sessions.ts `releasePhase`).
                        if (alive) runtime.endPhase(key, 'saving');
                    }

                    return saved;
                }

                try {
                    let record;
                    if (sessionId !== null) {
                        // The draft only renders while the record has NO leading
                        // system message, so prepending is safe.
                        const history: ChatMessage[] = [
                            { role: 'system', content: text },
                            ...cells.transcript.get()
                        ];
                        record = await store.replace(sessionId, { messages: history });
                    } else {
                        // A new-chat prompt must have a record of its own in the
                        // active namespace, otherwise leaving loses the edit.
                        const model = cells.model.get();
                        record = await store.create(
                            model ? { model, systemPrompt: text } : { systemPrompt: text }
                        );
                    }
                    if (!alive) return false;
                    if (!epoch.namespaceCurrent(guard)) return false;

                    const frozen: readonly ChatMessage[] = Object.freeze([...record.messages]);
                    const summary = summaryFromRecord(record);
                    // The write can land after New chat or another pick, so the
                    // record applies only while the surface that committed the text
                    // still owns it — the same-surface rule, now including the latest
                    // navigation token (R3's selection race).
                    const sameSurface =
                        runtime.selectionCurrent(selection) &&
                        cells.activeSessionId.get() === sessionId &&
                        runtime.snapshot(key).systemDraft === text;
                    saved = sameSurface;
                    if (sameSurface) {
                        // A prompt-created conversation becomes the open surface,
                        // and the new-chat key migrates onto it so the composer draft
                        // and this prompt bubble are not lost.
                        if (sessionId === null) {
                            adoptCreated(record.conversationId);
                        }
                        cells.transcript.set(frozen);
                        cells.collapsedTurns.set(defaultCollapsedIndices(frozen));
                        cells.usage.set(record.usage ?? null);
                        runtime.setSystemDraft(key, '');
                        cells.editingIndex.set(null);
                        if (sessionId === null) {
                            cells.activeSessionId.set(record.conversationId);
                        }
                    }
                    // The sidebar row follows the write regardless of which surface
                    // is open, so the server write stays discoverable after navigation.
                    cells.sessions.set((previous) => mergeSummary(previous, summary));
                    runtime.setError(key, '');

                    const created: SessionCreatedEvent = {
                        sessionId: summary.conversationId,
                        title: summary.title
                    };
                    api.emit(CHAT_SESSION_CREATED_EVENT, created);
                    const updated: TranscriptUpdatedEvent = {
                        sessionId: record.conversationId,
                        turnCount: frozen.length
                    };
                    api.emit(CHAT_TRANSCRIPT_UPDATED_EVENT, updated);
                } catch (reason) {
                    // Keep the typed prompt visible for retry, but never overwrite a
                    // different surface's state after navigation.
                    if (alive && epoch.namespaceCurrent(guard)) {
                        report(key, readableFailure(reason));
                    }
                } finally {
                    // NOT epoch-gated: see the online branch above — the phase is
                    // keyed, so a stale settle still owns its own decrement.
                    if (alive) runtime.endPhase(key, 'saving');
                }

                return saved;
            };
            api.command<void, void>(CHAT_SYSTEM_BEGIN_COMMAND, () => {
                // Open the draft editor. There is NO textarea: the bubble IS the
                // contentEditable, its text lives in the DOM until blur commits it
                // into the keyed draft (or Escape cancels).
                runtime.setEditingSystem(runtime.activeKey(), true);
            });

            /**
             * Commit the DOM editor's text into the ACTIVE conversation's draft
             * (R3). The view used to write `chat.systemDraft` directly; that write
             * is now keyed so a switch between blur and save cannot carry the text
             * into another conversation.
             */
            api.command<string, void>(CHAT_SYSTEM_DRAFT_SET_COMMAND, (value) => {
                const key = runtime.activeKey();
                const next = typeof value === 'string' ? value : '';
                if (runtime.snapshot(key).systemDraft === next) return;
                runtime.setSystemDraft(key, next);
            });

            api.command<void, Promise<boolean>>(CHAT_SYSTEM_SAVE_COMMAND, () => saveSystemPrompt());

            api.command<void, void>(CHAT_SYSTEM_CANCEL_COMMAND, () => {
                // Abandon the EDITOR only. The saved draft text is untouched — the
                // keyed bubble remount reverts any half-typed DOM text on its own.
                runtime.setEditingSystem(runtime.activeKey(), false);
            });

            return () => {
                alive = false;
            };
        }
    };
}

/** The default-configured system-prompt plugin. */
export const systemPromptPlugin: DashboardPlugin = createSystemPromptPlugin();
