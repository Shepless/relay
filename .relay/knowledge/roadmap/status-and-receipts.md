# Derived status, receipts and the rules that must hold

Read 2026-11-18 (working tree on `fa5add6`).

## Invariants

1. **Status is derived, never stored.** A slice's status comes from its checklist tick, its latest receipt, its `agreed-hash` and the running chats, each time the roadmap is loaded (`src/roadmap/Roadmap.ts:20`, `deriveSliceStatus` `:313`). Do not add a status field to a file.
2. **Only the user ticks a slice.** `tickSliceChecklistItem` (`src/roadmap/Roadmap.ts:412`) is called only from `relay.roadmap.tickSlice` (`src/roadmap/RoadmapCommands.ts:142`), which runs from the user's click on Mark slice done or on the board. A run never ticks a line, and the kickoff prompt tells the agent not to (`src/roadmap/RoadmapCommands.ts:102`).
3. **Roadmap reads stay inside the project's `.relay/`.** Every roadmap and spec is read through `readInRelay` (`src/roadmap/Roadmap.ts:296`): the path must be under `<root>/.relay/`, with no symbolic link at `.relay` or below, and the deepest existing folder must resolve inside the real `.relay/` (`outsideRelayReason` `:268`). A refusal is an entry in `errors`, not a throw. Roadmap files name other files, so this is what keeps an edited roadmap from leading a read elsewhere. Covered by `src/test/roadmap.test.ts:267`.
4. **Receipts hold structure only.** Spec path, run id, commits, check outcome, verdicts, rounds, file paths, counts. Never prompt text, reply text, ledger summaries or file contents (`src/roadmap/Receipts.ts:7`). The type a receipt is built from has no `summary` or `body` (`ReceiptLedgerItem`, `:52`). `Receipts.ts` may not import network modules (`eslint.config.mjs:32`). Covered by `src/test/roadmap.test.ts:160`.
5. **`roadmap_status` gives structure only**: titles and paths from the roadmap files, never spec bodies (`formatRoadmapStatus`, `src/roadmap/Roadmap.ts:469`). The board model likewise (`src/roadmap/BoardModel.ts:5`).
6. **Nothing in `src/roadmap/` knows Relay's own repo.** Every path comes from the caller's workspace root (`src/roadmap/Roadmap.ts:22`).
7. **Agents never write a spec.** Sign-off writes it (`src/workflows/SpecSignoff.ts:21`), and only slice specs get `agreed-hash`; a `roadmap.md` is written but never stamped (`:163`).
8. **Parsers return errors.** `loadWorkspaceRoadmap` gives an empty result for missing files, never a throw (`src/roadmap/Roadmap.ts:357`).

## Slice status: the first rule that applies (`src/roadmap/Roadmap.ts:313`)

| Status | When |
| --- | --- |
| `building` | A chat bound to the spec has a turn running. Matched by spec path, by the name on the slice line, or by file name without `.md` (`:317`). |
| `shipped` | The line is ticked; or the latest receipt is verified, its run made commits (`head-sha` differs from `base-sha`) and `head-sha` is an ancestor of `main` or `master` (`:319`). |
| `verified` | The latest receipt is verified: check passed and verdict `approved` or `clean` (`receiptVerified`, `:304`). |
| `agreed` | The spec's `agreed-hash` equals its body hash. |
| `drifted` | It has an `agreed-hash` that no longer matches. |
| `draft` | None of the above (also when the spec file is missing). |

"Latest receipt" is the first in `listRunReceipts` order whose `spec` equals the slice's spec path exactly: newest date, then last written (`src/roadmap/Receipts.ts:201`). Older receipts of the same slice are ignored.

## The spec hash (`specBodyHash`, `src/roadmap/Roadmap.ts:206`)

The body without front matter, line endings normalised, trimmed, with every ticked checklist item read as unticked; then `fingerprint()` (`src/utils/Logger.ts:67`), which gives `<length>c#<8 hex of sha1>`. So ticking acceptance items or editing front matter (title, lanes) does not drift a spec; any other change to the body does.

## Unblocked and rollup (`rollUpMilestone`, `src/roadmap/Roadmap.ts:326`)

- A slice is unblocked when every dependency is found in the same milestone and is ticked, `verified` or `shipped` (`:339`). A dependency is matched by the name on the line, the root-relative path, or the file name (`:337`). One that is not found is an error and blocks the slice.
- Progress counts `verified` and `shipped` slices.
- A milestone with slices is `shipped` when all are shipped, `verified` when all are done, `active` when any slice is building, verified or shipped; otherwise, and for a milestone without slices, its declared `status` is used (`:348`, `:377`).
- The Dashboard's active milestone is the first with status `active`, else the first not shipped (`boardSummary`, `src/roadmap/BoardModel.ts:160`).

## How a receipt is filled (`receiptInputFrom`, `src/roadmap/Receipts.ts:68`)

- `verdict`: from the review items of the last reviewed round only: `approved` when all approved, `changes-needed` when one did not, `unreviewed` when the ledger has no review item (`:81`).
- `check-passed`: the last check item's result, or none (`:94`).
- `base-sha`: the first diff item's, else the commit checked out when the turn started; `head-sha`: the last diff item's, else the commit at turn end (`:92`, `src/chat/RelayChatSessions.ts:901`, `:955`).
- `files`: the turn's changed files plus the files of every ledger item, relative, sorted.
- One receipt per turn: the ledger is created per request (`src/chat/RelayChatSessions.ts:892`), and a receipt is written when the turn changed files or left ledger items (`:951`).

## Binding a chat to a spec

`bindSpecToNextChat` holds one spec for 120 seconds; it is taken by a chat with no turns yet whose first prompt contains the spec path (`src/chat/RelayChatSessions.ts:742`, `:1232`). A background task is bound directly (`:1174`). A chat counts as running while its `pendingPrompt` is set (`:1254`).

## Redrawing

`RoadmapWatch` watches `.relay/**/*.md` and emits at most once per 300 ms (`src/roadmap/RoadmapBoard.ts:89`, `:98`); chats starting or ending call `refresh()` (`src/extension.ts:709`). Pages are sent state only while visible and again when shown (`src/roadmap/RoadmapBoard.ts:123`, `:162`). The board always reads from disk, so it shows what is saved, not an unsaved editor buffer.

## Since the rewrite (2026-11-19)

Receipts are now written by `src/runtime/receipts/Receipts.ts` when a review loop ends, from the store's rows, into the project's `.relay/reports/` (the checkout the run came from, not its worktree). The front matter keys are unchanged, so `listRunReceipts` and the status derivation read them as before. New in the body: a Reviewers table (reviewer, part, verdict, round, whether it was given on the final tree, why they were asked), a Checks table with tree stamps, and files changed outside the task's lanes listed apart. The header verdict and the Reviewers table come from one function (`src/runtime/review/verdict.ts`). A receipt's file list is its run's own worktree diff; `.relay/reports/` itself is left out. Acceptance results are not written by the new receipts yet. Slice runs are started by `src/runtime/slices/SliceRuns.ts` (**Relay: Start a Roadmap Slice**); `src/roadmap/SliceRun.ts` and `RoadmapCommands.ts` are gone.
