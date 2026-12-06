# 0002 - An added blank turn cannot be reopened with the pointer

> **Status:** Open
> **Severity:** Significant
> **Area:** Transcript / inline editing (`src/dashboard/components/MessageTurn.tsx`, `src/dashboard/plugins/transcript.ts`)
> **Date opened:** 2026-12-06

## Context

The trailing `+` (`data-testid="add-message"`) appends one blank turn to an open,
idle conversation (`src/dashboard/components/TranscriptStream.tsx:146-157`,
button `:443-456`; visible only while `activeSessionId !== null`, the status is
`idle`, no reply is in flight and no editor is open, `:153-154`). The handler
dispatches `chat.message.add`.

The command appends `{ role: nextChatRole(transcript), content: '', included: false }`
and rewrites the whole history
(`src/dashboard/plugins/transcript.ts:307-317`). The blank row is a **durable
placeholder by design**, not a transient draft: `included: false` keeps it out
of model context until typed, and both transports preserve it on reload
(`src/api/conversation.ts:109-121`, `src/api/harness.ts:221-225`,
`src/api/offline.ts:248-290`).

The rewrite then force-expands the new row and opens its editor:
`applyRewrite` removes the focus index from the default collapse set and writes
`chat.editingIndex` (`transcript.ts:168-182`), which mounts `InlineEdit` and
focuses it (`src/dashboard/components/InlineEdit.tsx:199-208`). The first
interaction therefore works. The trap appears after the user leaves the editor
without typing.

## Gap

- **Leaving the editor commits nothing but the row stays.** On blur, `commit`
  dispatches no update when the editor text equals `message.content`
  (`src/dashboard/components/MessageTurn.tsx:398-405`); a blank or whitespace
  update also closes the editor without persisting
  (`transcript.ts:319-330`). The placeholder row therefore survives exactly as
  it was created.
- **The view body renders no hit area.** The body `<div>` carries the
  click-to-edit handler (`MessageTurn.tsx:517-578`, click at `:546`;
  `openEditor` at `:360-380`; `canEdit` at `:423`). For a user/system row its
  only child is the text node `{message.content}` — `''` here; an assistant row
  renders the empty `.msg__markdown` wrapper instead (`:565-575`). Both branches
  are blank. `.station .msg__text` has no `min-height`, padding, border or
  placeholder pseudo-element, and `[data-editable='true']` only adds
  `cursor: text` (`src/dashboard/styles/transcript.css:322-335`), so an empty
  body produces a zero-height box and the ordinary pointer target does not
  exist in either branch.
- **The row around the body has no handler.** Only the body `<div>` has
  `onClick={openEditor}`; the parent `<li>` does not. Clicking the blank space
  around the body either hits the header (which toggles collapse) or nothing.
- **Counter-example already in the tree.** The system-prompt draft renders the
  literal `'no prompt'` when its text is empty (`TranscriptStream.tsx:257`,
  with `systemEmpty` at `:168`), which is precisely what keeps that empty row
  clickable.

Honest caveat: the empty body is not literally unreachable. While expanded and
editable it is a focusable `role="group"` with `tabIndex={0}` and an Enter/Space
handler (`MessageTurn.tsx:536-557`, pinned by `MessageTurn.test.tsx:846-898`),
so a keyboard user can tab to it and open the editor. But the target paints
nothing, has no visible affordance, and no pointer path; the only mouse
workaround is the header delete cross (`MessageTurn.tsx:498-510`) to remove the
row. A user who does not know to Tab is stuck with a blank row that keeps
affecting `nextChatRole` and the context tree.

## Why it is the way it is

The durability is intentional. A blank excluded row is a real context-tree
operation: the user may want to reserve a turn, switch roles, or paste later,
so both transports keep `content: ''` + `included: false` across reload
(`conversation.ts:109-121`, `harness.ts:221-225`, `offline.ts:248-290`). The add
flow is written around the assumption that its auto-opened editor is used
(`transcript.ts:299-306`), and the blank-close rule treats an empty commit as
"nothing changed" (`transcript.ts:324-330`).

The missing hit area is not a deliberate rule. The body is shared by persisted
messages: user/system text is a text node, an assistant reply is a markdown
wrapper (`MessageTurn.tsx:565-575`), and every non-empty message supplies its
own height. The system-prompt draft solved the same problem with literal
placeholder text, so the codebase already contains the pattern this row lacks.

## Evidence

- `src/dashboard/components/TranscriptStream.tsx:153-154` — the add control is
  visible only on an open, idle conversation.
- `:146-157` and `:443-456` — the `+` button and its `chat.message.add`
  dispatch.
- `src/dashboard/plugins/transcript.ts:307-317` — the command appends
  `{ content: '', included: false }` and calls `rewriteHistory` with the new
  index.
- `:168-182` — `applyRewrite` uncollapses the focus row and sets
  `chat.editingIndex` to it.
- `src/dashboard/components/InlineEdit.tsx:199-208` — the editor focuses itself
  on mount.
- `src/dashboard/components/MessageTurn.tsx:398-405` — `commit` does nothing
  when the text equals the persisted content.
- `src/dashboard/plugins/transcript.ts:319-330` — a blank/whitespace update
  closes the editor without a request.
- `src/api/conversation.ts:109-121` — `included: false` marks a durable
  placeholder message; `:123-131` — blank bodies are excluded from model
  context by `isExcludedChatMessage`.
- `src/api/harness.ts:221-225` — an excluded blank row survives the harness
  projection on reload; an unflagged empty row is dropped.
- `src/api/offline.ts:248-290` — the offline store's message parser accepts a
  blank row only with the literal `included: false` and preserves the flag, so
  the placeholder is durable in both modes.
- `src/dashboard/components/MessageTurn.tsx:517-578` — body rendering;
  `:565-575` — the assistant `.msg__markdown` branch and the plain
  `{message.content}` fallback; both are empty for a blank row.
- `:546` — the body's `onClick={openEditor}`; `:360-380` — the handler;
  `:423` — `canEdit` requires expanded, controls shown, not locked and an edit
  callback.
- `:536-557` — `tabIndex={0}`, `aria-keyshortcuts` and the Enter/Space handler
  (the keyboard caveat).
- `:498-510` — the header delete cross, the only pointer action on an empty
  row.
- `src/dashboard/styles/transcript.css:322-335` — `.msg__text` has no box
  dimensions beyond text; `[data-editable='true']` only changes the cursor.
- `src/dashboard/components/TranscriptStream.tsx:168` and `:257` — the empty
  draft uses `systemEmpty` to render the literal `'no prompt'`.
- Existing tests: `src/dashboard/plugins/transcript.test.ts:543-599` (blank row
  is persisted excluded and the editor is focused), `:601-634` (editing it to
  text drops the flag), `:963-983` (blank/unchanged update closes without a
  request); `src/dashboard/components/TranscriptStream.test.tsx:160-198`
  (click-to-edit is exercised only on non-empty rows);
  `src/dashboard/components/MessageTurn.test.tsx:846-898` (keyboard editing
  structure).

Line numbers verified against the working tree on 2026-12-06.

## Proposal

Make the empty editable row a visible, non-zero hit area, reusing the pattern
the system-prompt draft already proves.

1. In `MessageTurn`'s view body, set `data-empty={message.content === ''}` and,
   when `canEdit` and the content is empty, render a view-only placeholder child
   (e.g. "Empty message — click to edit") inside the body. Keep the wire value
   and the editor seed as `message.content` (`''`); the placeholder must never
   be read into `InlineEdit` or dispatched by `chat.message.update`.
2. Add a CSS rule for `.station .msg__text[data-empty='true']` with a non-zero
   `min-height` (one line, e.g. `1.5em`) and a visible affordance (padding or a
   faint dashed rail) so the zero-height case is gone even before the text is
   styled. Scope it to `[data-editable='true']` if the placeholder should not
   appear on empty read-only rows.
3. Alternative considered: move the click handler up to the row `<li>` and
   exclude header controls and interactive descendants. That makes the row's
   blank space around the body clickable, but it duplicates `openEditor`'s guards,
   gives no visual affordance, and still leaves a blank-looking row; the
   placeholder + `min-height` is the smaller and more discoverable fix.

Note for the test author: jsdom performs no layout, so a `fireEvent.click` on
the empty body would pass even today. Assert the marker attribute the CSS keys
on (`data-empty='true'`) plus the rendered placeholder and the resulting
`chat.editingIndex`, and record the real hit-area check as a manual browser
verification in the fix's acceptance.

## Acceptance criteria

- An expanded, editable, empty persisted row paints a visible placeholder and a
  non-zero body box.
- Clicking the empty body opens the inline editor for that index, seeded empty.
- Committing without typing (blur, or Escape which cancels the edit) restores
  the placeholder, leaves the persisted message at `content: ''` with
  `included: false`, and issues no history write.
- Typing real text and committing still drops `included: false` (the pinned
  behavior in `transcript.test.ts:601-634`).
- Non-empty rows and non-editable rows render exactly as before; the
  placeholder never appears inside `InlineEdit` or as model content.
- A blank row remains durable across reload (the existing `conversation.ts` /
  `harness.ts` projection is unchanged).

## Tests to add

- `src/dashboard/components/MessageTurn.test.tsx` — render
  `{ index: 0, role: 'user', content: '' }` with an `onEditStart` spy: assert
  the placeholder text and `data-empty="true"` on `message-content-0`; click
  the body and assert `onEditStart` is called with `[0, null]` (jsdom's caret
  fallback). Assert a non-empty row has `data-empty="false"` and no
  placeholder.
- `src/dashboard/components/MessageTurn.test.tsx` — render an assistant blank
  row `{ index: 1, role: 'assistant', content: '' }` with the same spy: assert
  the placeholder, `data-empty="true"` and an empty `.msg__markdown`, then click
  `message-content-1` and assert `onEditStart` is called with `[1, null]`. The
  second `+` add produces exactly this role: it alternates to `assistant`
  (`src/api/conversation.ts:142-151`; the command behavior is pinned in
  `transcript.test.ts:543-599`).
- `src/dashboard/components/TranscriptStream.test.tsx` — seed a blank turn and
  click `message-content-N`: the store cell `chat.editingIndex` becomes `N`.
  This is the pointer path that is currently impossible in a browser, asserted
  here at the DOM level.
- `src/dashboard/plugins/transcript.test.ts` — keep `:543-599`, `:601-634` and
  `:963-983` as the persistence/blank-close contract; no expectation should
  change if the fix stays view-only.

## Out of scope

- Auto-deleting abandoned blank rows or prompting the user to fill them.
- Removing the durable `included: false` placeholder design.
- Editing excluded rows through the composer instead of the inline editor.
- Changing the add flow's automatic editor focus or the `+` visibility gates.
- Caret placement from a click point inside an empty markdown body (the editor
  still opens; the placeholder work applies to both roles).
