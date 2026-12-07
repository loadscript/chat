// PreloadControl — the System block's ONE preload-source toggle.
//
// The hidden preload (contract.ts `ChatPreloadState`, plugins/preload.ts) lets a
// conversation use another conversation's leading system prompt + visible history
// as a hidden model prefix. This control is the TARGET side of that gesture:
//
//   1. idle click  -> `chat.preload.arm`  (the sidebar becomes a source picker);
//   2. armed click -> `chat.preload.cancel` (the binding, if any, is untouched);
//   3. the sidebar's "Remove preload" action is the only clear gesture.
//
// WHY ONE COMPONENT FOR BOTH SYSTEM ROWS: the draft prompt turn
// (TranscriptStream.tsx) and the leading persisted system turn (MessageTurn.tsx)
// are mutually exclusive shapes of the SAME block, so they must paint the same
// affordance and read the same feed. Keeping the behavior here means the two
// headers cannot drift apart.
//
// PLACEMENT IS A HEADER RULE, NOT A FOOTER RULE. The button lives beside the
// header row's label, never inside the copy/actions strip: an empty or folded
// System block hides that strip, and the preload control must survive both states
// (R1). The header's own fold handler ignores clicks that land on a button
// (`closest('button')` in TranscriptStream/MessageTurn), so this control can never
// fold the block as a side effect.
//
// DISABLED STATES carry the explanation in BOTH `aria-label` and `title`:
//   - no open conversation: there is no record to bind (exact plugin sentence);
//   - the durable server write is APPLYING: it cannot be aborted, so the control
//     shows the applying sentence and is disabled — a Cancel here would be a lie;
//   - online `unsupported`: the deployment has no `chat-preload` plugin row
//     (exact plugin sentence, not a raw 404);
//   - a save or a reply owns the record: `chat.preload.set` would refuse the pick
//     after arming, so the common flow is blocked up front with a truthful reason.
// 'unknown' online support deliberately stays ENABLED: the contract says arming is
// allowed there and the first set reports the truth. A mutation still READING its
// source keeps the armed control ENABLED: Cancel aborts that attempt before any
// durable write, so the picker always has an exit.
//
// VISUAL STATE is exposed twice: `aria-pressed` carries the armed toggle for
// assistive tech, while `data-armed` / `data-preloaded` give the skin stable hooks
// for its accent treatments (styles/transcript.css) and the sidebar's text badge
// carries the same binding in words. A binding means "change source"; the picker
// strip owns the discoverable Remove action.
import {
    CHAT_ACTIVE_SESSION_STATE,
    CHAT_PRELOAD_ARM_COMMAND,
    CHAT_PRELOAD_CANCEL_COMMAND,
    CHAT_PRELOAD_SERVICE,
    CHAT_STATUS_STATE,
    type ChatPreloadFeed,
    type ChatPreloadState,
    type ChatStatus
} from '../contract';
import { useDashboardService, useDashboardState, useDashboardValue } from '../state-hooks';
import { useWorkbench } from '../workbench';
import {
    PRELOAD_APPLYING_MESSAGE,
    PRELOAD_ARM_NO_SESSION_MESSAGE,
    PRELOAD_SENDING_MESSAGE,
    PRELOAD_UNSUPPORTED_MESSAGE
} from '../preload';
import { BookIcon } from '../../icons';

/**
 * The saving-phase refusal. `chat.preload.set` does not itself read `saving`, but
 * the transcript's mutation chrome is withdrawn in that phase and a preload edit is
 * the same class of history-adjacent mutation; refusing here keeps the convention
 * one rule instead of surfacing a later save/banner conflict.
 */
export const PRELOAD_SAVING_MESSAGE = 'A save is still in progress, so the preload cannot change yet.';

export type PreloadControlProps = {
    /**
     * One stable id across both System-row shapes: only one of the draft row and
     * the leading persisted system turn renders at a time, so the test surface is
     * unique without making the two components invent separate selectors.
     */
    testId?: string;
};

export function PreloadControl({ testId = 'preload-source-toggle' }: PreloadControlProps) {
    const instance = useWorkbench();
    const activeSessionId = useDashboardValue<string | null>(CHAT_ACTIVE_SESSION_STATE);
    const status = useDashboardValue<ChatStatus>(CHAT_STATUS_STATE);
    const feed = useDashboardService<ChatPreloadFeed>(CHAT_PRELOAD_SERVICE);
    const preload = useDashboardState<ChatPreloadState>(feed);

    // The toggle belongs to the OPEN conversation only. A different armed target
    // (a stale/harness surface) is not this row's state; the plugin disarms on a
    // selection change, so in production this is exactly the target row's flag.
    const armed = activeSessionId !== null && preload.armedTargetId === activeSessionId;
    // A binding for the open target is what the row badge mirrors. `preloaded`
    // only paints the icon differently; it never changes the action (arming means
    // "change source", and the picker strip offers Remove).
    const preloaded = activeSessionId !== null && preload.bindings[activeSessionId] !== undefined;
    // The mutation's phase is only this row's when it targets the open record.
    const applyingHere = activeSessionId !== null && preload.applyingTargetId === activeSessionId;
    const applying = applyingHere && preload.applyingPhase === 'applying';

    // The first applicable explanation becomes the control's name AND tooltip;
    // an enabled control uses the next-action label instead.
    //
    // AN ARMED CONTROL IS NEVER BUSY-DISABLED: cancelling is a pure client-side
    // disarm (`chat.preload.cancel`) and leaving the operator stuck in the picker
    // when a reply/save starts would be the exact "mode with no exit" trap. The
    // sidebar strip's Cancel is the second exit, but the icon that ARMED the picker
    // must always be able to cancel it too.
    let disabledReason = '';
    if (activeSessionId === null) {
        disabledReason = PRELOAD_ARM_NO_SESSION_MESSAGE;
    } else if (applying) {
        // The durable PATCH is in flight: no Cancel, no re-arm, no second pick.
        disabledReason = PRELOAD_APPLYING_MESSAGE;
    } else if (!armed && preload.support === 'unsupported') {
        disabledReason = PRELOAD_UNSUPPORTED_MESSAGE;
    } else if (!armed && status === 'saving') {
        disabledReason = PRELOAD_SAVING_MESSAGE;
    } else if (!armed && (status === 'sending' || status === 'streaming')) {
        // `chat.preload.set` refuses while the reply's context snapshot is fixed;
        // arming anyway would strand the operator in a picker whose set fails.
        disabledReason = PRELOAD_SENDING_MESSAGE;
    }

    const actionLabel = armed
        ? 'Cancel choosing a preload source'
        : preloaded
          ? 'Change preload source'
          : 'Choose a preload source';
    const label = disabledReason === '' ? actionLabel : disabledReason;
    const disabled = disabledReason !== '';

    // Idle -> arm; armed -> cancel. A disabled control never dispatches, matching
    // the native disabled state (`fireEvent`/assistive tech cannot bypass it).
    const toggle = () => {
        if (disabled) return;
        if (armed) {
            instance.execute<void>(CHAT_PRELOAD_CANCEL_COMMAND);
            return;
        }
        instance.execute<void, boolean>(CHAT_PRELOAD_ARM_COMMAND);
    };

    return (
        <button
            type="button"
            className="msg__ghost msg__preload"
            disabled={disabled}
            aria-label={label}
            title={label}
            aria-pressed={armed}
            data-armed={armed ? 'true' : 'false'}
            data-preloaded={preloaded ? 'true' : 'false'}
            data-hydrating={
                activeSessionId !== null && preload.hydratingTargetId === activeSessionId
                    ? 'true'
                    : 'false'
            }
            data-applying={applying ? 'true' : 'false'}
            data-testid={testId}
            onClick={toggle}
        >
            <BookIcon size={14} />
        </button>
    );
}
