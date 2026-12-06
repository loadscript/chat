# 0001 - The system-prompt draft row cannot be collapsed

> **Status:** Open
> **Severity:** Minor
> **Area:** Transcript / system prompt (`src/dashboard/components/TranscriptStream.tsx`, `src/dashboard/plugins/system-prompt.ts`)
> **Date opened:** 2026-12-06

## Context

The chat surface defaults to online mode: an absent or unreadable settings
object resolves to `{ mode: 'online', providerBase: '' }`
(`src/api/offline.ts:74-80`). A new chat's opening system prompt is represented
by a hand-written **draft row** (`src/dashboard/components/TranscriptStream.tsx:205-306`,
testid `system-prompt-turn`), rendered while the transcript has no leading
persisted system turn (`:201-205`). The row is not one of `chat.turns`:
`buildTurns` deliberately excludes it (`src/dashboard/plugins/core.ts:197-231`),
so its identity is the `-1` sentinel inside `chat.collapsedTurns`
(`src/dashboard/plugins/system-prompt.ts:14-19`,
`src/dashboard/contract.ts:483-485`).

Every persisted turn row has a fold control: the label button with
`aria-expanded` (`src/dashboard/components/MessageTurn.tsx:437-457`) and a
first-line collapse preview (`:476-492`), and the in-flight
assistant row has the same control on its streaming sentinel
(`src/dashboard/components/TranscriptStream.tsx:365-399`). The draft row does
not, even though the state layer already accepts a fold for it.

## Gap

- **The draft header is not a control.** The label is a plain `<span>` with no
  handler, preceded by the comment "Nothing to fold on a draft row, so the
  label is a plain span" (`TranscriptStream.tsx:215-223`, comment `:217-218`).
  There is no button, no `aria-expanded`, no `data-collapsed`, no
  collapsed-preview branch, and no read of `collapsedTurns` for `-1` in the
  file — its only `collapsedTurns` read is the streaming sentinel `-2`
  (`:90-92`; the sentinel value is `contract.ts:445`). Clicking the draft
  header does nothing.
- **The model exists but the wiring does not.** `chat.turn.toggle` accepts any
  number, including `-1`, and sorts it into the set
  (`src/dashboard/plugins/transcript.ts:509-522`, comment `:511-512`);
  `system-prompt.ts:14-19` says `chat.turn.toggle(-1)` folds the draft turn and
  `contract.ts:483-485` repeats the same rule. Tests pin the state
  (`src/dashboard/plugins/core.test.ts:312-320`,
  `src/dashboard/plugins/transcript.test.ts:1324-1350`), so the missing piece is
  only the row's UI branch.
- **The draft row cannot inherit the fix.** It is excluded from `chat.turns`
  (`core.ts:197-231`), so it never receives `MessageTurn`'s `collapsed` prop or
  its collapse implementation (header `MessageTurn.tsx:437-457`, preview
  `:476-492`).
- **The gap survives an online save.** After committing online, the draft row
  remains the prompt's representation by design (`system-prompt.ts:110-121`,
  `:162-165`), so the missing fold is still visible on the saved surface.
  Selecting the conversation again re-seeds the draft
  (`src/dashboard/plugins/sessions.ts:305-325`). Offline is different and
  already works: an offline save prepends a persisted leading system message
  (`system-prompt.ts:185-195`), which renders as a normal `MessageTurn` and is
  collapsible. This issue is therefore scoped to the draft row only.

## Why it is the way it is

The draft row was ported as a bespoke row from the oracle's
`startSystemPromptEdit`/`saveSystemPromptDraft` surface, with the oracle's own
comment that a draft has nothing to fold (`TranscriptStream.tsx:217-218`
references oracle `4900-4913`). That assumption predates the rebuilt state
model: the current plugins deliberately gave the draft an identity (`-1`) in
`chat.collapsedTurns` and documented `chat.turn.toggle(-1)` as valid
(`system-prompt.ts:14-19`, `contract.ts:483-485`). The state side was designed
for this fold; only the view was left unwired, and its comment now contradicts
the plugin documentation.

## Evidence

- `src/api/offline.ts:74-80` — online is the default mode.
- `src/dashboard/components/TranscriptStream.tsx:205-306` — the entire draft
  row, including the empty-draft placeholder and the copy strip.
- `:201-205` — the draft renders exactly while `turns.length === 0` or turn 0
  is not a `system` row.
- `:215-223` — the header: a plain `msg__role` span, no button and no handler.
- `:217-218` — "Nothing to fold on a draft row, so the label is a plain span".
- `:90-92` — the only `collapsedTurns` read in this file: the streaming
  sentinel `-2` (`contract.ts:445` defines the value), not the draft
  sentinel `-1`.
- `:365-399` — the contrast: the streaming row's label button, preview branch
  and `aria-expanded`.
- `src/dashboard/plugins/core.ts:197-231` — `buildTurns` covers transcript rows
  only; the draft is "its own surface ... with -1 as its sentinel inside
  `chat.collapsedTurns` only".
- `src/dashboard/components/MessageTurn.tsx:437-457` — the persisted
  header/label button with `aria-expanded`; `:476-492` — the collapsed
  first-line preview button. Neither is available to the draft row.
- `src/dashboard/plugins/system-prompt.ts:14-19` — `-1` is the draft turn's
  identity and `chat.turn.toggle(-1)` folds it.
- `src/dashboard/plugins/transcript.ts:509-522` — `chat.turn.toggle` accepts
  any number and updates the immutable collapse set.
- `src/dashboard/contract.ts:434-435` — `chat.collapsedTurns` is the
  `readonly number[]` cell; `:445` — the streaming `-2` sentinel value;
  `:483-485` — the draft `-1` sentinel named in the `chat.editingIndex` doc.
- `src/dashboard/plugins/system-prompt.ts:110-121` and `:162-165` — a saved
  online prompt intentionally stays in the draft bubble.
- `src/dashboard/plugins/sessions.ts:305-325` — selecting a conversation
  re-seeds the draft from the harness instruction.
- `src/dashboard/plugins/system-prompt.ts:185-195` — an offline save prepends a
  persisted leading system message instead, which is already collapsible.
- Existing tests: `src/dashboard/plugins/core.test.ts:312-320` (the `-1`
  sentinel does not touch `chat.turns`),
  `src/dashboard/plugins/transcript.test.ts:1324-1350` (toggle accepts `-1`),
  `src/dashboard/components/TranscriptStream.test.tsx:49-131` (draft row tests,
  none about collapse), and `:258-274` (the streaming row's collapse, for the
  pattern a draft test should follow).

Line numbers verified against the working tree on 2026-12-06.

## Proposal

Wire the existing `-1` sentinel into the draft row; no plugin or contract change
is needed.

1. In `TranscriptStream`, derive `draftCollapsed = collapsedTurns.includes(-1)`
   next to the existing streaming sentinel read (`:90-92`), and put
   `data-collapsed={draftCollapsed ? 'true' : 'false'}` on the draft `<li>`
   (`:206-212`).
2. Replace the label span (`:219-221`) with a button shaped like
   `MessageTurn`'s label (`MessageTurn.tsx:439-457`):
   `aria-expanded={!draftCollapsed}`, `aria-label`/`title` of
   "Expand message"/"Collapse message", a stable testid, and
   `onClick={() => instance.execute<number>(CHAT_TURN_TOGGLE_COMMAND, -1)}`.
   Make the blank header space the same toggle, using the
   `target.closest('button')` guard already applied to the streaming header
   (`TranscriptStream.tsx:136-142`).
3. When `draftCollapsed`, skip the view/editor body (`:228-259`) and render a
   one-line first-line preview on the label line, matching a settled folded row.
   For an empty draft, show the existing literal `'no prompt'` (`:257`) as the
   preview so the row keeps height and its click-to-edit target (the same trap
   as [0002](./0002-empty-added-turn-cannot-be-edited.md)).
4. Update the comment at `:217-218`; it currently documents the opposite of the
   plugin's rule. Keep the copy strip policy explicit: either hide it with the
   body or keep it (the copy command already resolves the draft text at `-1`,
   `transcript.ts:218-226`).

Alternative considered and rejected: adding the draft to `chat.turns` so it
inherits `MessageTurn`'s fold. That would change the index space every message
command uses (the draft is not a transcript row), break `chat.message.delete`
and role guards, and force a second representation onto the transcript.

## Acceptance criteria

- With `-1` in `chat.collapsedTurns`, the draft row carries
  `data-collapsed="true"`, hides its full body, and shows a one-line preview.
- The draft header control reports `aria-expanded="false"` when folded and
  `"true"` when open.
- Clicking the header control, or the blank header space, executes
  `chat.turn.toggle` with `-1` exactly once. Clicking the copy button does not
  toggle the row.
- Unfolding restores the full draft body, and the open editor when
  `chat.editingSystem` is true.
- An empty draft still renders `'no prompt'` and still opens the editor on
  click while expanded.
- Persisted system turns and the streaming row keep their current behavior.

## Tests to add

`src/dashboard/components/TranscriptStream.test.tsx` — draft-row cases do not
exist today (`:49-131` covers the placeholder, copy, editor opening and
yield-to-persisted; none about collapse):

- the draft header exposes a control with `aria-expanded="true"` and
  `data-testid`; clicking it calls `chat.turn.toggle` with `[-1]`.
- seeding `collapsedTurns: [-1]` paints `data-collapsed="true"`, omits the
  draft body (or its full text) and shows the first-line preview; the control
  reports `aria-expanded="false"`.
- an empty draft under `collapsedTurns: [-1]` still renders `'no prompt'` as
  the preview.
- a click on `copy-system-prompt` while the draft is expanded adds no
  `chat.turn.toggle` call (the new header handler must ignore button clicks,
  like the streaming header already does).

Keep `src/dashboard/plugins/transcript.test.ts:1324-1350` and
`src/dashboard/plugins/core.test.ts:312-320` unchanged — they already pin the
state contract. Re-run the full `TranscriptStream` suite to prove the streaming
collapse (`:258-274`) did not regress.

## Out of scope

- Making the draft row part of `chat.turns` or of the transcript record.
- Persisting fold state across reloads or conversation switches;
  `chat.collapsedTurns` is re-seeded per adopted record by design.
- Changing the default collapse set to fold the draft on load.
- The persisted leading system turn (offline saves): it is already collapsible
  through `MessageTurn`.
