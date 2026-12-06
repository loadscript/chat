# Issue log — `@loadscript/chat`

Open issues found while reviewing the chat dashboard at
`packages/loadscript/chat` on 2026-12-06. Each file describes one issue against
the current implementation: the user-visible gap, why the code is shaped that
way, the `path:line` evidence needed to re-check it, and the smallest fix that
closes it.

This is a **docs-only** log. No source or test change accompanies it, and the
cited test ranges are existing coverage, not a claim that the suite was run for
this pass. All line numbers were re-read against the working tree on 2026-12-06
(nested repo commit `fad4bce`).

## Index

| Issue | Area | Severity | One line |
|---|---|---|---|
| [0001](./0001-system-prompt-draft-cannot-collapse.md) | Transcript / system prompt | Minor | The new-chat system-prompt draft row has no fold control even though `chat.collapsedTurns` already accepts its `-1` sentinel. |
| [0002](./0002-empty-added-turn-cannot-be-edited.md) | Transcript / inline editing | Significant | A `+`-added blank turn stays a durable `content: ''` row whose zero-height body cannot be clicked to reopen the editor. |
| [0003](./0003-cannot-deselect-conversation.md) | Sessions / navigation | Significant | No **non-destructive** command or affordance clears `chat.activeSessionId`: delete-active resets to `null` only by destroying the record, and "New chat" creates another record instead. |

## Severity vocabulary

- **Blocking** — a plausible user path cannot complete at all.
- **Significant** — the surface has a real trap or a feature is unreachable on
  the ordinary pointer path, even if a workaround exists.
- **Minor** — ergonomics or drift risk with a cheap fix.
- **Review list** — no single fix; rows for the owner to triage.
- **Closed** — already applied; kept for the evidence trail.

## Rules of the log

- One issue per file. Numbering is monotonic and never reused.
- Every claim carries a `path:line` reference **relative to the package root**
  (`packages/loadscript/chat`) and every cited range was verified on
  2026-12-06. A claim that was not re-read is marked `unconfirmed`.
- Each issue names the test file and the expectations a fix must change under
  **Tests to add**, so a fix is a deliberate, visible change.
- An issue is never edited to hide a regression. Corrections go in a
  `## Update` section with its own date. Closing an issue sets
  **Status: Closed**, records the closing commit in the file and in the table,
  and moves the row to the bottom of the index.
- Evidence describes current behavior only; a proposal is not an implemented
  fix.

## Related

- `src/dashboard/contract.ts` — the single catalogue of `chat.*` state cells,
  command ids, events and their signatures.
- `src/dashboard/plugins/` — the domain plugins that own the state writes
  cited by every issue.
- `packages/presource/core/docs/issues/` — the issue-log convention this
  directory follows (status/severity/area block, then Context → Gap → Why →
  Evidence → Proposal → Acceptance → Tests → Out of scope).
