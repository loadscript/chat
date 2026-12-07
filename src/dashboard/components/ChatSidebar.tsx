// ChatSidebar — the whole sidebar column of the workstation skin.
//
// It is the sidebar region's single owner (one component per region, see
// `pickRegionOwner` in src/dashboard/WorkstationShell.tsx), and it carries ONE
// registry: Chat (conversations). The Agent / Tool / Settings tabs are gone, so the
// rail paints no tab strip and reads nothing off `chat.sidebarTab` any more — that
// cell still drives the ASIDE column (components/ChatInspector.tsx), which
// `chat.agent.create` / `chat.tool.create` keep moving (plugins/agents.ts:177,
// plugins/tools.ts:279).
//
// BEHAVIOR ORACLE (read-only): src/components/ChatAssistantApp.tsx
//   - sidebar entries + overlaid delete sibling      4282-4317
//   - scrim BEFORE the rail so the drawer paints above it  4510-4512
//   - the drawer is static on md+ and fixed below md (the
//     `Sidebar` styledComponent, 406-427, and its z-index trap)
//   (the oracle's tab strip + tab content, 4508-4620, is the half this rail dropped)
//
// STATE / COMMAND USAGE — `chat.drawerOpen` is written DIRECTLY, and that is
// deliberate: contract.ts registers it as state but publishes NO `chat.drawer.set`
// command id, and the core throws `unknown-command` for anything unregistered (see
// packages/rightless/dashboards/src/extensions/registries.ts:77). Every other
// mutation in this file goes through `instance.execute(...)` with a contract id.
// The `writeCell` helper below is the single place to change when the core worker
// adds that command id.
//
// The list chrome is shared with the registries the board still serves, so it stays
// one presentational board (./SessionsBoard) rather than a copy per registry.
import { useEffect } from 'react';
import type { DashboardState } from '@rightless/dashboards';
import {
    CHAT_ACTIVE_SESSION_STATE,
    CHAT_DRAWER_OPEN_STATE,
    CHAT_PRELOAD_CANCEL_COMMAND,
    CHAT_PRELOAD_CLEAR_COMMAND,
    CHAT_PRELOAD_SERVICE,
    CHAT_PRELOAD_SET_COMMAND,
    CHAT_SESSION_CREATE_COMMAND,
    CHAT_SESSION_CLEAR_COMMAND,
    CHAT_SESSION_DELETE_COMMAND,
    CHAT_SESSION_RENAME_COMMAND,
    CHAT_SESSION_SELECT_COMMAND,
    CHAT_SESSIONS_STATE,
    type ChatPreloadClearInput,
    type ChatPreloadFeed,
    type ChatPreloadSetInput,
    type ChatPreloadState,
    type ChatSession
} from '../contract';
import { PRELOAD_APPLYING_MESSAGE } from '../preload';
import { useDashboardService, useDashboardState, useDashboardValue } from '../state-hooks';
import { useWorkbench } from '../workbench';
import { SessionsBoard, type BoardEntry } from './SessionsBoard';
// The viewport seam is owned by the chat core (src/dashboard/viewport.ts): it
// reports 'mobile' below the 900px md gate AND retracts `chat.drawerOpen` on the
// crossing back to desktop, which is exactly what the rail needs.
import { useViewport } from '../viewport';
import { MenuIcon } from '../../icons';

/** Sidebar chrome labels — kept together so the copy stays consistent. */
const COPY = {
    conversations: 'Conversations',
    emptyChats: 'No chats yet.',
    newChat: 'New chat',
    deleteConversation: 'Delete conversation'
} as const;

/**
 * One-line summary for a conversation row: "12 messages · complete" — exactly
 * the metadata the oracle puts under each sidebar title
 * (ChatAssistantApp.tsx:4300).
 */
const sessionMeta = (session: ChatSession): string => `${session.messageCount} messages · ${session.status}`;

/**
 * Write a view-owned state cell directly. See the header note: only the cell with
 * no command id uses this.
 */
function writeCell<T>(setter: DashboardState<T>, value: T): void {
    setter.set(value);
}

export function ChatSidebar() {
    const instance = useWorkbench();

    // ——— state ————————————————————————————————————————————————————————————
    const sessions = useDashboardValue<readonly ChatSession[]>(CHAT_SESSIONS_STATE);
    const activeSessionId = useDashboardValue<string | null>(CHAT_ACTIVE_SESSION_STATE);
    const drawerOpen = useDashboardValue<boolean>(CHAT_DRAWER_OPEN_STATE);
    // T3: the hidden preload feed is a SERVICE whose value is state-shaped, so it
    // is subscribed exactly like a cell (NoticeStrip's pattern). The feed is the one
    // truth shared with the System block's PreloadControl: arming there opens this
    // picker, and a committed set/clear here closes it again.
    const preloadFeed = useDashboardService<ChatPreloadFeed>(CHAT_PRELOAD_SERVICE);
    const preload = useDashboardState<ChatPreloadState>(preloadFeed);

    // ——— derived ——————————————————————————————————————————————————————————
    const viewport = useViewport();
    const mobile = viewport === 'mobile';
    // R3: the rail is NEVER greyed by the ACTIVE conversation's status. A save or
    // a run in A must not block opening/using B; the sessions/transcript/preload
    // commands guard the operations that are genuinely unsafe for their own
    // conversation. (Deleting a running record is refused by `chat.session.delete`.)
    // A non-null armed target means the sidebar is a SOURCE PICKER for that
    // conversation: row clicks dispatch `chat.preload.set` instead of navigation.
    const armedTargetId = preload.armedTargetId;
    const picking = armedTargetId !== null;
    // The picker is armed on the OPEN conversation (the plugin disarms whenever the
    // active surface changes), so the strip's binding and the sidebar badge both
    // resolve from the same target map. Titles always come from the live session
    // list — a title is never persisted in the binding document.
    const armedBinding = armedTargetId !== null ? preload.bindings[armedTargetId] : undefined;
    const pickerSourceId = armedBinding?.sourceId;
    const pickerSource =
        pickerSourceId === undefined
            ? undefined
            : sessions.find((session) => session.conversationId === pickerSourceId);
    // The row badge marks the source of the CURRENTLY OPEN target (R2's minimum).
    const preloadedSourceId =
        activeSessionId !== null ? preload.bindings[activeSessionId]?.sourceId : undefined;
    // F1/F2 applying state. `applying` means the durable server write is in flight
    // and CANNOT be aborted: rows, Remove and Cancel are disabled and the strip says
    // so. `mutating` also covers the pre-write READ phase (the pick has been made,
    // no write exists yet): rows/Remove are disabled, but Cancel stays ENABLED and
    // aborts the attempt.
    const applyingPhase =
        armedTargetId !== null && preload.applyingTargetId === armedTargetId
            ? preload.applyingPhase
            : 'idle';
    const applying = applyingPhase === 'applying';
    const mutating = applyingPhase !== 'idle';
    const pickerHint = applying
        ? PRELOAD_APPLYING_MESSAGE
        : pickerSourceId === undefined
          ? 'Pick a conversation row. The open conversation cannot be its own source.'
          : pickerSource === undefined
            ? 'The current source is no longer in this list. Remove it or pick another row.'
            : `Current source: ${pickerSource.title}. Pick another row to change it.`;

    const sessionEntries: BoardEntry[] = sessions.map((session) => ({
        id: session.conversationId,
        title: session.title,
        meta: sessionMeta(session),
        selected: session.conversationId === activeSessionId,
        // The armed TARGET is not a valid source. Native disabling is the primary
        // guard; `selectSession` below repeats the check so a programmatic click
        // (or a stale harness surface) can never dispatch a self binding.
        disabled: mutating || (picking && session.conversationId === armedTargetId),
        preloaded: session.conversationId === preloadedSourceId
    }));

    // ——— mutations ————————————————————————————————————————————————————————
    const closeDrawer = () => {
        if (!drawerOpen) return;
        writeCell(instance.state<boolean>(CHAT_DRAWER_OPEN_STATE), false);
    };

    // Cancel only disarms the picker; an existing binding survives (Remove is the
    // separate, explicit clear).
    const cancelPreloadPick = () => instance.execute<void>(CHAT_PRELOAD_CANCEL_COMMAND);

    // Clear the ARMED target's binding. The contract's clear never reads the
    // source, so this also works after the source conversation was deleted.
    const clearPreloadBinding = () => {
        if (armedTargetId === null) return;
        void instance.execute<ChatPreloadClearInput, Promise<boolean>>(CHAT_PRELOAD_CLEAR_COMMAND, {
            targetId: armedTargetId
        });
    };

    // Clicking the OPEN row again deselects it through `chat.session.clear` (the
    // client-only reset that leaves the record in the sidebar). Any other row is a
    // plain select. Double-click-to-rename and the row's Enter/F2 handlers ride the
    // same button (SessionsBoard.tsx:163-188).
    const selectSession = (sessionId: string) => {
        // T3 PICKER RULE: while armed, a row click is the SOURCE of the target's
        // preload. It must never select the row, clear the target, or touch either
        // transcript; `chat.preload.set` is the only dispatch. The target itself is
        // guarded here as well as disabled in the row.
        if (armedTargetId !== null) {
            if (sessionId === armedTargetId) return;
            void instance.execute<ChatPreloadSetInput, Promise<boolean>>(CHAT_PRELOAD_SET_COMMAND, {
                targetId: armedTargetId,
                sourceId: sessionId
            }).then((applied) => {
                // Close the phone drawer only on a SUCCESSFUL pick, matching the
                // ordinary row interaction; a refused set keeps the picker open so
                // the operator can choose again.
                if (applied) closeDrawer();
            });
            return;
        }

        if (sessionId === activeSessionId) {
            instance.execute<void>(CHAT_SESSION_CLEAR_COMMAND);
        } else {
            instance.execute<string>(CHAT_SESSION_SELECT_COMMAND, sessionId);
        }
        // Selecting a conversation on a phone dismisses the drawer (oracle
        // 3325: selectChat closes `sidebarOpen`), so the transcript (or the empty
        // state after a deselect) is what the tap lands on.
        closeDrawer();
    };

    // T3 MOBILE ENTRY: arming from the System block must reveal the left list that
    // the picker needs. The rail is off-canvas below the 900px seam, so without this
    // the operator would arm a mode whose strip and source rows are hidden. The
    // effect deliberately depends on the ARM TRANSITION (picking/mobile), not on
    // `drawerOpen`: dismissing the drawer while still armed leaves it dismissed
    // instead of snapping it back open on every render.
    useEffect(() => {
        if (!picking || !mobile) return;
        writeCell(instance.state<boolean>(CHAT_DRAWER_OPEN_STATE), true);
    }, [picking, mobile, instance]);

    return (
        /* THE MOBILE SHAPE (this column owns the sidebar region): the owner is a
           FRAGMENT — control, scrim, drawer — and that order is load-bearing. The
           toggle and the scrim are SIBLINGS of `.rail`, never children of it: the
           drawer carries `transform: translateX(-105%)` (sessions.css:353-378), and
           a transformed box is the containing block of every fixed descendant, so a
           control nested inside it would slide off-screen with the panel instead of
           staying pinned to the phone bar's corner. Below the 900px seam
           styles/base.css takes the whole region out of the grid flow, which is what
           anchors these three fixed boxes to the viewport. Above the seam the toggle
           is `display: none`, the scrim is never rendered, and the rail is a static
           column whose `data-open` is inert — the desktop tree is unchanged. */
        <>
            {/* The drawer toggle only appears below the md breakpoint
                (sessions.css hides it on desktop, where the rail is a static
                column and `data-open` is ignored). It is the top-left corner
                control of the one-line phone bar. */}
            <button
                type="button"
                className="rail__menu btn btn--ghost btn--icon"
                aria-expanded={drawerOpen}
                aria-controls="sidebar"
                aria-label="Toggle conversations"
                data-testid="sidebar-toggle"
                onClick={() => writeCell(instance.state<boolean>(CHAT_DRAWER_OPEN_STATE), !drawerOpen)}
            >
                <MenuIcon size={16} />
            </button>

            {/* Scrim BEFORE the rail in DOM order, exactly like the oracle
                (4510-4512): the drawer paints above its own scrim, and the
                scrim only exists to dismiss it. */}
            {mobile && drawerOpen ? (
                <button
                    type="button"
                    className="rail__scrim"
                    aria-label="Close conversations"
                    data-testid="sidebar-scrim"
                    onClick={closeDrawer}
                />
            ) : null}

            {/* `id="sidebar"` backs the toggle's `aria-controls` above; the testid
                stays the selector the suite uses. */}
            <div
                className="rail"
                id="sidebar"
                data-open={drawerOpen}
                data-mobile={mobile}
                data-testid="sidebar"
            >
                {/* T3 SELECTION-MODE STRIP. It is a sibling ABOVE the scrolling
                    board, so a long conversation list can never scroll the mode
                    away, and it reads the SAME feed as the System block's button —
                    no local copy of the armed flag exists to drift. A region, not
                    a status: it contains real controls (Cancel / Remove). */}
                {picking ? (
                    <div
                        className="rail__pick"
                        role="region"
                        aria-label="Choose a preload source"
                        data-applying={applying ? 'true' : 'false'}
                        data-mutating={mutating ? 'true' : 'false'}
                        data-testid="preload-picker"
                    >
                        <span className="rail__pick-title">Choose a conversation to preload</span>
                        <span className="rail__pick-hint">{pickerHint}</span>
                        <span className="rail__pick-actions">
                            {pickerSourceId !== undefined ? (
                                <button
                                    type="button"
                                    className="btn btn--ghost rail__pick-clear"
                                    disabled={mutating}
                                    aria-label="Remove preload"
                                    title={
                                        applying
                                            ? PRELOAD_APPLYING_MESSAGE
                                            : mutating
                                              ? 'Wait for the current preload change to finish.'
                                              : 'Remove preload'
                                    }
                                    data-testid="preload-picker-clear"
                                    onClick={clearPreloadBinding}
                                >
                                    Remove preload
                                </button>
                            ) : null}
                            <button
                                type="button"
                                className="btn btn--ghost"
                                disabled={applying}
                                aria-label={
                                    applying ? PRELOAD_APPLYING_MESSAGE : 'Cancel choosing a preload source'
                                }
                                title={
                                    applying ? PRELOAD_APPLYING_MESSAGE : 'Cancel choosing a preload source'
                                }
                                data-testid="preload-picker-cancel"
                                onClick={cancelPreloadPick}
                            >
                                Cancel
                            </button>
                        </span>
                    </div>
                ) : null}

                {/* NO HEAD LINE. The column used to open with a "Rail" caption — a label
                    naming the layout slot, not the content — above the board's own
                    "Conversations" heading; the caption and its `.rail__bar` row are gone
                    (sessions.css dropped both rules with it), so the panel starts at that
                    heading.
                    One registry, so no tab strip: the body below is the conversations
                    board with its "New chat" control in the heading. `role="region"`
                    replaces the `tabpanel` role the dropped strip used to make
                    meaningful, and it is what still names the panel now that no
                    caption element is left. */}
                <div className="rail__body" role="region" aria-label="Conversations">
                    <SessionsBoard
                        heading={COPY.conversations}
                        entries={sessionEntries}
                        emptyLabel={COPY.emptyChats}
                        emptyTestId="empty-chat-list"
                        listTestId="sidebar-list-chat"
                        deleteLabel={COPY.deleteConversation}
                        entryTestId={(entry) => `session-entry-${entry.id}`}
                        deleteTestId={(entry) => `session-delete-${entry.id}`}
                        renameTestId={(entry) => `session-rename-${entry.id}`}
                        selectLabel={(entry) => {
                            if (picking) {
                                return entry.id === armedTargetId
                                    ? 'The open conversation cannot be its own preload source'
                                    : `Use ${entry.title} as the preload source`;
                            }
                            // R2 low: the preloaded state is already announced by
                            // SessionsBoard's visually hidden badge, pointed at with
                            // `aria-describedby`. Repeating it in the accessible NAME
                            // ("Open X (preloaded), Preloaded") made a screen reader
                            // say it twice, so the label stays the plain action and
                            // the description carries the status.
                            return `Open ${entry.title}`;
                        }}
                        headingAction={
                            <button
                                type="button"
                                className="btn btn--accent rail__new"
                                aria-label={COPY.newChat}
                                data-testid="new-chat-button"
                                onClick={() => {
                                    instance.execute<void, string>(CHAT_SESSION_CREATE_COMMAND);
                                    closeDrawer();
                                }}
                            >
                                {COPY.newChat}
                            </button>
                        }
                        onSelect={selectSession}
                        // Picking removes the row actions so a rename/delete cannot be
                        // triggered by a double click or a mis-aimed cross.
                        onDelete={
                            picking
                                ? undefined
                                : (sessionId) =>
                                      instance.execute<string>(CHAT_SESSION_DELETE_COMMAND, sessionId)
                        }
                        onRename={
                            picking
                                ? undefined
                                : (sessionId, title) =>
                                      instance.execute(CHAT_SESSION_RENAME_COMMAND, { sessionId, title })
                        }
                    />
                </div>
            </div>
        </>
    );
}
