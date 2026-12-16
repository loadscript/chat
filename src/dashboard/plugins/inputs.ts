// Chat INPUTS plugin: the composer-facing commands that write keyed state.
//
// WHY THIS PLUGIN EXISTS (T6): `chat.draft.set` and `chat.model.set` are in the
// frozen contract and components/ComposerDeck.tsx + ModelPicker.tsx execute them
// on every keystroke and every model pick. Before R3 they were pure cell writes;
// R3 moves the composer draft (and the staged attachment list) into the
// conversation-keyed runtime, so a FileReader completion or a keystroke can never
// land on the wrong conversation.
//
// WHERE EACH WRITE GOES:
//   chat.draft.set        -> runtime, ACTIVE key. The core projects the entry
//                           back into `chat.draft`, so the composer keeps reading
//                           one cell while the truth is the key.
//   chat.attachments.set  -> runtime, ACTIVE key. Components use this command for
//                           ordinary chip removal/typing; a completion that was
//                           STARTED on another key uses the runtime API directly
//                           with the key captured at paste time.
//   chat.model.set        -> `chat.model` cell, unchanged. The model pick is a
//                           browser preference (persisted, mode-agnostic), not a
//                           per-conversation overlay; the brief keeps true global
//                           preferences global.
//
// NO EPOCH GUARD, NO ACTIVITY SLOT: these are synchronous local writes. The
// in-flight request already holds its own model/draft snapshot.
import type { DashboardPlugin } from '@rightless/dashboards';
import {
    CHAT_ATTACHMENTS_SET_COMMAND,
    CHAT_CELLS_SERVICE,
    CHAT_DRAFT_SET_COMMAND,
    CHAT_MODEL_SET_COMMAND,
    CHAT_RUNTIME_SERVICE,
    PLUGIN_IDS,
    type ChatCells,
    type ChatDraftAttachment
} from '../contract';
import type { ChatRuntime } from '../runtime';

/**
 * Plugin id. Like the agents/tools add-ons (plugins/agents.ts:51,
 * plugins/tools.ts:46) the add-on seam declares its own id: `PLUGIN_IDS` was
 * frozen by T1 and carries no inputs entry, and the id follows the same `chat.*`
 * vocabulary as the plugins it sits after.
 */
export const INPUTS_PLUGIN_ID = 'chat.inputs';

/**
 * Build the inputs plugin for one dashboard.
 * No options: none of the commands has configuration.
 */
export function createInputsPlugin(): DashboardPlugin {
    return {
        id: INPUTS_PLUGIN_ID,
        // The cells handle, the runtime and `chat.attachments` are resolved DURING
        // setup, so the edge is what makes the lookup defined rather than a lucky
        // coincidence (`requires` orders, it does not validate — composition.ts:9-16).
        requires: [PLUGIN_IDS.chatCore],
        setup(api) {
            const cells = api.getService<ChatCells>(CHAT_CELLS_SERVICE);
            const runtime = api.getService<ChatRuntime>(CHAT_RUNTIME_SERVICE);

            /**
             * `chat.draft.set` — the composer's value, verbatim.
             * NO trim: the oracle holds the raw typed string in state (monolith
             * :2517, and the send flow trims at submit time in plugins/source.ts),
             * so trailing spaces a writer typed survive to the next render instead
             * of jumping the caret. A non-string payload (an untyped caller)
             * degrades to the empty composer rather than throwing.
             */
            api.command<string, void>(CHAT_DRAFT_SET_COMMAND, (value) => {
                const next = typeof value === 'string' ? value : '';
                const key = runtime.activeKey();
                // SameValueZero on the keyed entry: an equal write notifies nobody,
                // so a re-typed identical value costs React nothing.
                if (next === runtime.snapshot(key).draft) return;
                runtime.setDraft(key, next);
            });

            /**
             * `chat.attachments.set` — replace the ACTIVE surface's staged files.
             * The component sends a frozen list; the runtime stores it by key and
             * the core projects it into `chat.attachments`.
             */
            api.command<readonly ChatDraftAttachment[], void>(
                CHAT_ATTACHMENTS_SET_COMMAND,
                (value) => {
                    const next = Object.freeze(Array.isArray(value) ? [...value] : []);
                    const key = runtime.activeKey();
                    if (next === runtime.snapshot(key).attachments) return;
                    runtime.setAttachments(key, next);
                }
            );

            /**
             * `chat.model.set` — the picker's value, verbatim.
             * NOT validated against `chat.models`: the oracle assigns whatever the
             * select answers, and three legitimate writers are outside the catalog
             * (a remembered model with an unreachable catalog, monolith :2741-2743;
             * a selected record's own model, :3172-3174; a fork record's model, :3722).
             * A blank id is legal too — it is what an empty catalog selects, and
             * `send()` refuses it (:436) rather than the setter inventing a default.
             */
            api.command<string, void>(CHAT_MODEL_SET_COMMAND, (value) => {
                const next = typeof value === 'string' ? value : '';
                if (next === cells.model.get()) return;
                // The write is the persistence: source.ts's subscription re-covers
                // MODEL_STORAGE_KEY for exactly this change.
                cells.model.set(next);
            });

            // Nothing to tear down: no subscription is opened and no timer runs here.
        }
    };
}

/** The inputs plugin (stateless, so one instance is reusable across builds). */
export const inputsPlugin: DashboardPlugin = createInputsPlugin();
