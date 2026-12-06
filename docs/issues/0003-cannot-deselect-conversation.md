# 0003 - An open conversation cannot be deselected, so the overview is unreachable

> **Status:** Open
> **Severity:** Significant
> **Area:** Sessions / navigation (`src/dashboard/plugins/sessions.ts`, `src/dashboard/components/SessionsBoard.tsx`)
> **Date opened:** 2026-12-06

## Context

`chat.activeSessionId` is `string | null`; `null` means the new-chat surface
(`src/dashboard/contract.ts:254`, `:405-406`), and the core plugin initializes it
to `null` (`src/dashboard/plugins/core.ts:373-376`). The null surface is also the
overview: the inspector prints "No conversation"
(`src/dashboard/components/ConversationInspector.tsx:92`, `:182-198`) and the
stage shows its empty state (`TranscriptStream.tsx:428-433`).

Selecting a conversation works. There is no **non-destructive** way back: the
session controls open, rename, create or destroy records. Deleting the active
record does reset to the null surface (`sessions.ts:365-370`), but it destroys
the conversation. That leaves the user stuck on a selected conversation,
unable to return to the blank overview without destroying the record or
switching modes.

## Gap

- **There is no clear/deselect command.** The session command set is
  create/select/delete/rename only (`contract.ts:567-570`, constants `:617-620`,
  registration `src/dashboard/plugins/sessions.ts:436-448`).
  `chat.session.select` is `string -> void`, and `selectSession` requires a real
  id: it calls `store.read(sessionId)` (`sessions.ts:253-275`), and the
  rejection is surfaced into `chat.error` by the catch at `:333-341`.
  `ConversationStore.read` takes `id: string`
  (`src/dashboard/services/conversations.ts:111`, wired as `read: readRecord`
  at `:239`, implementation `:170-174`), so passing `''` is a failed read, not
  a reset.
- **Clicking the selected sidebar row re-selects it.** The row's click handler
  is unconditional (`src/dashboard/components/SessionsBoard.tsx:163-188`, click
  at `:184`), so the obvious toggle gesture does the same thing again instead of
  closing.
- **"New chat" creates a record instead of returning to the overview.** The
  button (`data-testid="new-chat-button"`,
  `src/dashboard/components/ChatSidebar.tsx:190-203`) executes
  `chat.session.create` (`:197`), which creates a new conversation record and
  auto-selects it (`sessions.ts:208-251`, `adoptRecord` at `:232`). It never
  clears the selection, and each press can add another empty "New conversation"
  row to the sidebar (the default `'New conversation'` title survives until a
  user turn contributes one: `src/api/conversation.ts:316-325`,
  `src/api/offline.ts:230-241`; the harness fallback derives it at
  `src/api/harness.ts:180-183`).
- **The only existing routes to `null` are destructive or indirect.** Deleting
  the active conversation resets to the null surface
  (`sessions.ts:347-381`, reset at `:365-370`); switching mode/namespace also
  writes `null` (`core.ts:548-572`, last write at `:571`) but reloads the other
  namespace and is not a navigation gesture.
- **There is no other escape.** The station title is static
  (`src/dashboard/WorkstationShell.tsx:201-203`); the inspector is deliberately
  read-only (`ConversationInspector.tsx:14-20`); Escape only settles an inline
  editor (`InlineEdit.tsx:229-233`) or closes the settings dialog
  (`SettingsDialog.tsx:127-130`), never the conversation.
- **The trap is invisible.** The centre empty state is gated on
  `turns.length === 0 && pendingText === '' && streaming === ''`
  (`TranscriptStream.tsx:428`), not on the selection, while only the `+` is
  gated on `activeSessionId !== null` (`:153-154`). A
  selected empty conversation therefore looks almost identical to the overview,
  so users may believe they are on the overview while a record is open.

## Why it is the way it is

`null` was designed as "a new chat that will be created lazily", not as a
persistent overview. Both send and prompt-save already create from it: the send
flow snapshots `startSessionId` and creates a record when it is `null`
(`src/dashboard/plugins/source.ts:597`, `:675-681`, `:784-793`, `:889`), and a
prompt save creates one too (`src/dashboard/plugins/system-prompt.ts:126-155`).
The state layer supports the reset: `adoptRecord` accepts
`sessionId: string | null` and resets transcript, collapse set, usage, draft,
editors, autoscroll, drawer and error before writing the id
(`sessions.ts:80-102`, write at `:101`), and delete-active already calls it
with `null`.

What is missing is the command surface and a user affordance. The rebuilt
sidebar interpreted "New chat" as "create a record now"
(`sessions.ts:208-251`) rather than the pre-rebuild `startNewChat` reset that
the delete path's own comment still cites (`sessions.ts:366-368`). The result is
a model that can represent the overview but no gesture that returns to it.

## Evidence

- `src/dashboard/contract.ts:254` — `activeSessionId: DashboardState<string | null>`.
- `:405-406` — state id comment: `null` = the new-chat surface.
- `src/dashboard/plugins/core.ts:373-376` — initialized to `null`.
- `src/dashboard/plugins/sessions.ts:80-102` — `adoptRecord` takes
  `string | null`; `:101` writes it last.
- `:253-275` — `selectSession` requires an id and reads the record; there is no
  null branch. `:333-341` — the catch that surfaces the read failure into
  `chat.error` and the error event.
- `src/dashboard/services/conversations.ts:111` — `read(id: string)`; `:239`
  wires `read: readRecord`; `:170-174` — the read implementation.
- `src/dashboard/plugins/sessions.ts:436-448` — only create/select/delete/rename
  are registered.
- `src/dashboard/contract.ts:567-570` and `:617-620` — the documented session
  command ids and their signatures.
- `src/dashboard/components/SessionsBoard.tsx:163-188` and `:184` — the
  sidebar row's unconditional `onClick={() => onSelect(entry.id)}`.
- `src/dashboard/components/ChatSidebar.tsx:190-203` and `:197` — "New chat"
  executes `chat.session.create`.
- `src/dashboard/plugins/sessions.ts:208-251` and `:232` — create persists a
  record and selects it via `adoptRecord`.
- `src/api/conversation.ts:316-325` — the title rule and
  `DEFAULT_CONVERSATION_TITLE = 'New conversation'`;
  `src/api/offline.ts:230-241` — the offline mirror (a blank user placeholder is
  skipped, so an added-but-untyped turn cannot rename the chat);
  `src/api/harness.ts:180-183` — the harness session row falls back to
  `deriveConversationTitle([])` when its title is unset.
- `src/dashboard/plugins/sessions.ts:347-381` and `:365-370` — delete-active is
  the only user-facing path that calls `adoptRecord(cells, null, [], null)`.
- `src/dashboard/plugins/core.ts:548-572` and `:571` — the mode/namespace reset
  writes `null` internally.
- `src/dashboard/components/ConversationInspector.tsx:92`, `:182-198` — the
  "No conversation" overview readout; `:14-20` — the column is read-only on
  purpose.
- `src/dashboard/components/TranscriptStream.tsx:428-433` — the empty-state
  condition is `turns.length === 0 && pendingText === '' && streaming === ''`,
  not a selection check; `:153-154` — only the `+` is.
- `src/dashboard/WorkstationShell.tsx:201-203` — the title is a static brand
  node.
- `src/dashboard/components/InlineEdit.tsx:229-233` and
  `src/dashboard/components/SettingsDialog.tsx:127-130` — Escape settles an
  editor or closes the dialog; neither touches `chat.activeSessionId`.
- `src/dashboard/plugins/source.ts:597`, `:675-681`, `:784-793`, `:889` — the
  send flow creates a conversation lazily when it starts from `null`.
- `src/dashboard/plugins/system-prompt.ts:126-155` — an online prompt save also
  creates and selects a conversation from `null`.
- `src/dashboard/plugins/sessions.ts:366-368` — the delete comment cites the
  pre-rebuild `startNewChat` reset.
- `src/dashboard/contract.ts:703` — `SessionSelectedEvent` is
  `{ sessionId: string }`, which matters for how a clear is announced.
- Existing tests: `src/dashboard/components/ChatSidebar.test.tsx:103-107`
  (select dispatches `chat.session.select`) and `:161-165` (New chat dispatches
  create); `src/dashboard/plugins/sessions.test.ts:605-652` (delete-active
  clears to null) and `:654-687` (delete-other keeps the open chat);
  `src/dashboard/plugins/settings.test.ts:197-233` (mode switch writes null);
  `src/dashboard/WorkstationShell.test.tsx:89-114` (the pinned `REQUIRED_IDS`
  list that every new command id must update). No test covers a deliberate
  deselect/overview return.

Line numbers verified against the working tree on 2026-12-06.

## Proposal

Add the missing state transition and one non-destructive affordance.

1. Add `CHAT_SESSION_CLEAR_COMMAND = 'chat.session.clear'` (`void -> void`) to
   the command catalogue and constants (`contract.ts:567-570`, `:617-620`), and
   register it beside the other four commands (`sessions.ts:436-448`) with
   `adoptRecord(cells, null, [], null)`. That reuses the exact reset the delete
   path already proves (`:365-370`). Decide the activity guard explicitly:
   mirror delete's `saving` guard, and refuse while a reply is in flight if
   abandoning a stream is not wanted.
2. Do **not** emit `chat.session.selected` for a clear unless the event type is
   widened: its payload is `{ sessionId: string }` (`contract.ts:703`). The
   cells are authoritative for every surface (sidebar `aria-current`, stage,
   inspector), so emitting nothing is the smaller change; add a dedicated
   `chat.session.cleared` event only if a real consumer needs it.
3. Add the user affordance, using the new command:
   - **Recommended:** make the already-selected sidebar row a toggle — execute
     clear instead of re-selecting when `entry.id === activeSessionId` — and
     announce the selected row through the existing `aria-current`
     (`SessionsBoard.tsx:166-168`) so the toggle is discoverable. This costs no
     layout and gives the gesture users already try.
   - Alternative: an explicit "Back to overview"/close control in the stage
     header. More discoverable, but it needs a new button and placement.
   Either way the command is the same and both are non-destructive.
4. Separate product decision: wire "New chat" to clear when a conversation is
   open instead of creating one. That matches the `startNewChat` reset the
   delete comment cites, and it is safe because the null surface already
   creates lazily on the first send or prompt save (`source.ts:597`,
   `:675-681`, `:784-793`; `system-prompt.ts:126-155`). It also stops the
   accumulation of empty "New conversation" rows. If the create-immediately
   behavior is intentional, keep it and rely on the toggle above; the clear
   command remains the fix for "stuck selecting one".

Alternative considered and rejected: a second `select(null)` overload. The
signature is consumed by the sidebar and tests as `string -> void`, and a
sentinel `''` would collide with the real read guard; a named clear command is
explicit and type-safe.

## Acceptance criteria

- From an open conversation, the chosen affordance executes
  `chat.session.clear`; `chat.activeSessionId` becomes `null`, the transcript
  and usage are empty, `chat.systemDraft` is `''`, both editor flags are off,
  and the sidebar list is unchanged.
- No store request is issued by a clear (no DELETE, no PUT, no POST).
- After clearing, the inspector shows "No conversation", the sidebar marks no
  row `aria-current`, the stage shows the empty state, and the `+` is hidden.
- Clicking the selected row toggles to clear; clicking a different row still
  selects it; pressing clear again on the null surface is a no-op.
- Lazy creation still works: sending from the cleared surface or saving a
  prompt from it creates and selects exactly one conversation.
- Existing delete-active behavior (delete returns to null) is unchanged.
- If "New chat" is changed to clear, pressing it from an open chat leaves the
  sidebar length unchanged; from the null surface it is a no-op (or starts the
  blank composer).

## Tests to add

- `src/dashboard/plugins/sessions.test.ts` — a new `chat.session.clear` case
  modelled on the delete-active test (`:605-652`), but asserting: active id
  `null`, transcript `[]`, usage `null`, draft `''`, editors off, session list
  untouched, and `double.calls()` empty after a `double.reset()` (proves the
  reset is client-only). Keeping `:654-687` proves delete-other still leaves the
  open chat alone.
- `src/dashboard/components/ChatSidebar.test.tsx` — a selected-row click
  dispatches `chat.session.clear` and not `chat.session.select`; a
  non-selected-row click still dispatches select (`:103-107`). Update
  `:161-165` only if "New chat" semantics change.
- `src/dashboard/WorkstationShell.test.tsx:89-114` — add `chat.session.clear`
  to the pinned `REQUIRED_IDS` command list; this test is the guard that the
  contract keeps the id.
- `src/dashboard/plugins/system-prompt.test.ts` — a save from the null surface
  still creates and selects one record (existing coverage; re-run to prove the
  clear command did not change the lazy path).
- `src/dashboard/plugins/source.test.ts` — sending from a cleared surface still
  creates and selects one record (existing null-start coverage; re-run).

## Out of scope

- A server-side "close session" endpoint; clearing is a client surface state.
- Changing what `null` means for the send/prompt flows (it stays "create
  lazily").
- Persisting the selection or the overview across reloads.
- Automatically deleting empty conversations or changing delete semantics.
- Undoing a clear (`chat.session.selected` history) or a conversation picker
  modal.
