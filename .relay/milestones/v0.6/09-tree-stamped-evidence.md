---
title: Tree-Stamped Evidence
milestone: v0.6
slice: 09
lanes: [src/workflows/**, src/roadmap/**, src/team/Handoffs.ts, src/team/Worktrees.ts, src/chat/RelayChatSessions.ts, src/chat/TeamTurn.ts, src/changes/WorkspaceSnapshot.ts, eslint.config.mjs, package.json, src/test/**, .vscode-test.mjs]
agreed-hash: 18883c#9bf285b2
---

# Tree-Stamped Evidence

## Summary

A check or a review proves something about the code as it was when it ran. Today Relay orders evidence by its position in the run ledger and by a loop-local `round`, and several things that change or check the code leave no ledger item. So a receipt can keep a failed check after the fix, keep a passing check after a later edit broke the tests, and ignore a reviewer's verdict given outside a review loop. This slice ties every check and review to the tree it was made for: evidence counts for the tree it is stamped with and for no other. Re-review is strict (the user's decision): any change to the code after a critic approved voids that approval.

Builds on slices 03, 04 and 05.

**The stamp.** New `src/workflows/TreeStamp.ts` with `treeStamp(folder)`: 16 hex digits hashed from the working folder as it is on disk.

- It covers every path git lists under the folder as tracked, or as untracked and not ignored: the path, whether it is executable, and a hash of its bytes. A listed path that is missing on disk is left out.
- It leaves out the folder's own `.relay/` (specs, reports and receipts are written there) and everything git ignores. So staging, committing and writing a receipt do not change the stamp; editing, adding, deleting or renaming a file does.
- Git only lists. The only git commands are `rev-parse` and `ls-files -z` (`--cached --others --exclude-standard`). Never `status`, `diff`, `add` or `hash-object`: those can run a clean, smudge, textconv or diff program named in the repository's configuration. Relay hashes the bytes itself, in its own process. No object is written and the index is not touched.
- Regular files only. Each path is checked with `lstat` before anything is opened. Only a regular file is opened, without blocking, and `fstat` on the open handle confirms it is still a regular file before a byte is read. A symbolic link counts by its target text and is never followed. Anything else (a FIFO, a socket, a device node, a folder git lists as a submodule) counts by its path and kind and is never opened, so it cannot hang the extension host.
- Git is run as `src/changes/WorkspaceSnapshot.ts` runs it against the user's repository (`realGit`: no shell, no optional locks, no lazy fetch, no prompt, `core.fsmonitor=false`), exported from there instead of copied, with a time limit added: a git child that goes over it is killed, not left running.
- There is no stamp (undefined) outside a git repository, when git fails or is killed, or when the folder is over the module's limits (file count, bytes, total time). Without a stamp every rule below falls back to what it is today.
- The file is added to the no-network rule in `eslint.config.mjs`.

**Who stamps.** `LedgerItem` (`src/workflows/RunLedger.ts`) gains `tree`, and `treeAfter` on a check. Relay takes the stamp itself; it is never a tool argument. `RunLedger.ts` stays synchronous and takes no stamp: `append` and `recordOutcomeFallback` are given `tree` by their caller, which awaited it first.

- A check is stamped before its command starts, by one helper `runStampedCheck` that every check goes through: the review loop, the acceptance verifier, the `gate: check` stage of `src/workflows/WorkflowRunner.ts` and the integration check of `handoff_parallel` (`integrateWorktrees`, `src/team/Worktrees.ts`). The last two write no ledger item today; each now appends one `check` item with its outcome, passed or failed. When the stamp differs once the command has ended, the item also gets `treeAfter`. That field is only for the hint below and never matches anything.
- `submit_result` with a verdict. `submitResult` (`src/team/Handoffs.ts:238`) becomes `async` and `serve` awaits it (`:339`). For an item with a verdict it awaits `treeStamp` and only then appends, so a review is never on the ledger without its stamp. An item without a verdict is appended at once, as today.
- The folder of that stamp is where the session's work is, which is not always the session's own folder: a sequential hand-off's session (`subSession`, `:1132`) and a rival runner's copy are created without a folder and sit in the first workspace folder. So the run context (`setSessionRunContext`, `src/chat/TeamTurn.ts`) gains `cwd`, the turn's folder, set where the chat builds it (`src/chat/RelayChatSessions.ts`) and inherited by every hand-off session as the context is today. A session the hub starts in a worktree gets a copy of the context with the worktree as `cwd`, so a shard's review is never stamped with the main folder's tree. `submitResult` stamps in the context's `cwd`; a session without a context (a review loop's critic, a workflow stage, the verifier, each started in the run's folder by its engine) is stamped in its own folder.
- The review loop and the workflow runner skip their own append when a critic's `submit_result` item is already on the ledger (`src/workflows/ReviewLoop.ts:748`, `src/workflows/WorkflowRunner.ts:399`). That item was stamped by `submitResult` and they leave it alone. For the reviews they record themselves they await one stamp and pass it in: the review loop once per round, when its critics have answered.
- `WorkflowRunner` calls `recordOutcomeFallback` for every stage, and that function records a `review` whenever a reply holds a verdict line. The runner awaits a stamp and passes `tree` only for a stage whose gate is `verdict`. A verdict line in any other stage's reply is recorded as today but without a stamp, so it never counts for a stamped receipt.

**The verifier's check** (`src/workflows/AcceptanceVerify.ts`, replacing `freshCheck`). The engine takes the stamp once and looks for a check of that tree:

1. The ledger's last check item stamped with it is reused, passed or failed.
2. Else, when the caller says a receipt of this slice already holds a passing check for this tree (`provenTrees`), that counts as passed.
3. Else the check runs, as in slice 04.

A check stamped with another tree is never reused, and neither is an unstamped one while the folder has a stamp. The result carries the `tree` it judged. Without a stamp the rule of slice 04 stays.

**The receipt** (`src/roadmap/Receipts.ts`). `receiptInputFrom` takes an optional `finalTree`, and `ReceiptLedgerItem` gains `tree`. With a `finalTree`:

- `check-passed` is the outcome of the last check stamped with it, or `none` when no check ran on that tree, whatever ran earlier.
- The verdict comes from the reviews stamped with it, the last one of each critic in ledger order: `approved` when there is at least one and all approve, `changes-needed` when one does not, `unreviewed` when the tree has no review. A review without a stamp does not count. `round` is not read.
- The Critics table marks a verdict given for an earlier tree.

The front matter gains `tree` and the body a Tree row. Without a `finalTree` the input is computed exactly as today and no `tree` line is written. A receipt whose `tree` is absent or malformed reads as unstamped.

**Derived status** (`src/roadmap/Roadmap.ts`). A slice is still judged by its newest evidence receipt. When that receipt has a `tree`, the slice's other receipts with the same `tree` are read with it, newest first: the check outcome is the first that has one, the verdict the first that is not `unreviewed`, the acceptance results the first judged against the spec's current body. `receiptVerified` is applied to that merged view, and the board shows it. The commits used for `shipped` come from the newest of those receipts whose run made any. So a review-only turn keeps the passing check of the same tree, a check-only turn keeps its approval, and a turn that touched only `.relay/` takes nothing away. A receipt with another tree is judged alone, as is an unstamped one. This refines slice 03's rule ("a later receipt with changed files takes `verified` away") for stamped receipts only. Nothing is stored, and deriving still reads no file and starts no process.

**The end of a turn** (`finishSliceRun`, `src/roadmap/SliceRun.ts`). It takes the stamp as a function from its caller (`tree`), so it starts no process itself, and reads the slice's receipts with `listRunReceipts`.

- With a stamp, verification is due when the turn was not cancelled, thoroughness is not `fast`, `relay.roadmap.autoVerify` is on, the turn changed files or left a check or review item, and the tree is not proven yet. Proven means a receipt of this slice with this `tree`, a passing check, and acceptance results for the spec's current body. Without a stamp the rule of slice 05 stays.
- The stamp is taken again after verification and goes into the receipt. When it differs from the tree the verifier judged, files changed meanwhile: every item is recorded `unknown` with the new reason `tree-changed` (`src/roadmap/Verification.ts`).
- When the tree's last check has `treeAfter`, the chat gets one Markdown line saying the project check changed files git does not ignore, so its result does not cover the code as it is now, and that what the check writes should be git-ignored.

**Verify without a build turn.** New command `relay.roadmap.verifySlice` ("Relay: Verify Slice…", contributed in `package.json`), taking a spec path or offering the slices that are not building. It is for a tree that lacks proof, such as after a check that failed on a test lock: no file needs editing first.

- It runs through `RoadmapChats` (as `bindSpecToNextChat` does), with a run ledger of its own, a silent stream, a progress notification that can be cancelled, and `finishSliceRun` with `force`.
- The user confirms the check command and folder in a modal first. It refuses while the slice is `building` and in a folder without a stamp.
- It writes one receipt, with the check and the acceptance results. It runs no critic: its verdict is `unreviewed`, and the slice reads `verified` only when a receipt of the same tree holds the approval. Its closing message says which of the three is still missing.

**Slice 08.** The integration check reaching the ledger is done here for one repository. Slice 08 then adds the repository to the item and a stamp per repository, and its "newer than the last change there" becomes "stamped with that repository's current tree". Build this slice before 08; 08's spec needs that sentence changed and a new sign-off.

A git call on the project's folder, a new way to start the shell check, and a change to what counts as proof: Security reviews this slice.

Deliberately left out:

- Aliasing a check's own output. A check that leaves untracked files git does not ignore changes the tree, and its result then covers only the tree it started on. The fix is the project's `.gitignore`; Relay says so and guesses nothing.
- Holding the tree still while a critic reads. A change made by something else during a critic's turn is stamped with its review.
- Carrying each critic across turns. A later turn's verdict for the same tree replaces the earlier one whole.
- Who may review. A `review` verdict submitted by an agent that can edit still counts, as today.
- A review item for a reviewer that answered a plain hand-off in text without `submit_result`.
- Where a sequential hand-off's session works. It still sits in the first workspace folder; only the folder its review is stamped in is put right here.
- Folders without git: the v0.5 rules stay there, the `round` rule included.
- The content of submodules, stamps on `diff` items, a Verify button in the Plan inspector, and more than one repository (slice 08).

## Acceptance

- [ ] `src/test/treeStamp.test.ts` (new, added to the `unit` list in `.vscode-test.mjs`), on a git repository it builds in a temporary folder: the stamp is the same twice in a row, after `git add` and after a commit; it changes when a tracked file is edited, an untracked file that is not ignored is added, a file is deleted, and a file is made executable; it does not change when a file under the folder's `.relay/` or a git-ignored file is written.
- [ ] A symbolic link pointing out of the folder is stamped by its target text: changing the file it points to leaves the stamp the same. A folder that is not in a git repository gives no stamp. Taking a stamp leaves the repository's object count and its index file unchanged.
- [ ] No configured program runs: in a repository whose configuration names a clean filter and a textconv command that each write a marker file, with `.gitattributes` applying them to a changed file, taking a stamp leaves no marker file. The module's git arguments hold only `rev-parse` and `ls-files`.
- [ ] An untracked FIFO in the folder (skipped on Windows) does not block: the stamp comes back within the test's short limit, and is the same before and after a writer opens the FIFO.
- [ ] A stalled git is killed: with the test hook pointing the module at a stand-in git that sleeps and a short time limit, `treeStamp` gives no stamp and the stand-in's process is gone afterwards.
- [ ] `src/workflows/TreeStamp.ts` imports no network module and is under the no-network rule in `eslint.config.mjs`. `src/workflows/RunLedger.ts` imports neither `node:child_process` nor `TreeStamp.ts`, and `append` and `recordOutcomeFallback` stay synchronous (`src/test/runLedger.test.ts`: a `tree` given is kept, none given means none). No file in `src/roadmap/` gains a `vscode` import, `src/roadmap/SliceRun.ts` and `src/roadmap/Receipts.ts` start no process, and `src/roadmap/Verification.ts` still passes its own rule.
- [ ] Review loop (`src/test/reviewLoop.test.ts`): with a check command that writes an untracked file, the `check` item's `tree` equals the stamp taken before the command and it has `treeAfter`; with a command that writes nothing it has no `treeAfter`. The reviews the loop records itself carry a `tree`. A critic whose `submit_result` item is already on the ledger leaves exactly one review item, with the stamp it was appended with.
- [ ] Workflow runner (`src/test/workflows.test.ts`): a `gate: check` stage appends one `check` item with `passed` and `tree` for each time it runs, failed runs included. The fallback item of a `gate: verdict` stage carries a `tree`. A stage with another gate whose reply holds a verdict line is recorded without a `tree`, and `receiptInputFrom` with a `finalTree` gives `unreviewed` for a ledger holding only that item.
- [ ] Integration (`src/test/swarmLanes.test.ts`): after `handoff_parallel` with `integrate`, the caller's run ledger holds one `check` item with the outcome and the stamp of the merged tree; a failed integration check leaves one with `passed: false`.
- [ ] `submit_result` with a verdict, run over stdio as in `src/test/handoffWait.test.ts`: the item `takeSubmittedResult` returns already carries a `tree`, and so does the item on the ledger. A `tree` sent as an argument is ignored. An item without a verdict has no `tree`.
- [ ] The stamp's folder: for a session whose own folder is repository A and whose run context `cwd` is repository B, the review carries B's stamp. For a session whose context is the worktree copy, it carries the worktree's stamp, not the main folder's. For a session without a context it carries the stamp of its own folder.
- [ ] Verifier, failed check then fix (`src/test/acceptanceVerify.test.ts`): a ledger with a failed check stamped A and the folder now at B runs the check once, and a passing run gives `check: passed`.
- [ ] Verifier, passing check then edit: a ledger with a passing check stamped A, no `diff` item, and the folder at B runs the check again; when it fails, no verifier turn starts and every item is `check-not-passed`.
- [ ] Verifier, same tree: a check stamped with the current tree is reused, passed or failed, and none runs. With no ledger check and the current tree in `provenTrees`, none runs and the outcome is `passed`. In a folder without a stamp the tests of slice 04 pass unchanged.
- [ ] Receipt verdict (`src/test/roadmap.test.ts`): reviews of rounds 1 and 2 stamped A and B, then an approval with `round: 1` stamped C, with `finalTree` C give `approved`. A round-2 approval stamped C followed by a `round: 1` `changes-needed` stamped C gives `changes-needed`. An approval stamped B with `finalTree` C gives `unreviewed`. In each case the Critics table agrees with the verdict.
- [ ] Receipt check: a failed check stamped A and a passing one stamped C with `finalTree` C give `true`; a passing check stamped A alone gives `none`.
- [ ] Compatibility: `receiptInputFrom` without `finalTree` returns what it returns today, shown by the existing tests passing unchanged; a receipt written without a stamp has no `tree` line; a v0.5 receipt and a v0.6 receipt without `tree` parse and derive exactly as before; a malformed `tree` value reads as none.
- [ ] Derived status, from receipts in memory with a root that does not exist on disk: a receipt with check passed and all items met, then a newer one of the same tree with only an approval, derive `verified`, and so does the reverse order. A newer receipt of another tree with changed files and no review does not. A newer receipt of the same tree that lists only files under `.relay/` leaves `verified`. A newer `changes-needed` on the same tree takes it away.
- [ ] End of turn (`src/test/sliceRun.test.ts`): a turn that left only a review item on a proven tree does not call the verifier and the slice stays `verified`. A turn that left a review item on a tree whose last receipt has a failed check does call it. A turn that changed nothing and left nothing writes no receipt. Without `tree`, `finishSliceRun` behaves as in slice 05.
- [ ] When the stamp after verification differs from the tree the verifier judged, the receipt records every item `unknown` with `tree-changed`. When the tree's last check has `treeAfter`, `say` receives the hint line, Markdown only.
- [ ] `relay.roadmap.verifySlice` is contributed in `package.json`. With `force`, `finishSliceRun` on an unchanged tree whose last receipt has a failed check runs the verifier with no file edited and writes one receipt; with a prior approval on that tree the slice then derives `verified`, and without one it does not. The command refuses a slice that is `building` and a folder without a stamp, and starts nothing when the user declines the check.
- [ ] Structure only: a marker placed in a tracked file's content, in a `submit_result` summary and in the check's output is in no receipt file and in no journal event. The receipt gains nothing but the `tree` line, the Tree row and the mark in the Critics table. No status field is added to any file format and `tickSliceChecklistItem` has no new caller.
- [ ] End to end with the fake agents (`src/test/chat.e2e.test.ts`): the bound-chat run of slice 05 writes a receipt with a `tree` line, and what the test writes under `test-fixtures/ws/` is removed in teardown.
- [ ] `npm test` and `npm run test:e2e` pass.
