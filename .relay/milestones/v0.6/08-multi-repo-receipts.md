---
title: Receipts and Checks for Multi-Repo Runs
milestone: v0.6
slice: 08
lanes:
  [
    src/roadmap/**,
    src/chat/**,
    src/workflows/**,
    src/team/Handoffs.ts,
    src/test/**,
  ]
agreed-hash: 4174c#4482a122
---

# Receipts and Checks for Multi-Repo Runs

## Summary

A run that changes several repositories still leaves one receipt, where the board reads it, with every repository's check in it. This closes three gaps that multi-repo work turns into wrong statuses.

- One roadmap home. The roadmap, its specs and its receipts live in the first workspace folder (open question 6). `roadmapRoot()` becomes the one function the commands, the board and the end-of-turn step (`finishSliceRun`, slice 05) share, so a receipt is always written where the board reads. Today it goes under the chat's working folder (`src/chat/RelayChatSessions.ts:845`), which may be another folder.
- Files by repository. A receipt lists files inside the home as today, and files in another workspace folder as `<folder>:<path>`. It gains `repos` in the front matter (the names of the other folders the run changed) and a body table of each repository's starting and ending commit. Hand-off records carry their repository so the paths can be told apart.
- Checks reach the ledger. The integration check of `handoff_parallel`, for one repository or several, is recorded as a `check` item on the run ledger with its repository. Today it is not recorded at all, so a receipt never sees it. `receiptInputFrom` then gives `check-passed: true` only when the latest check of every repository passed, `false` when one failed, and `none` when none ran.
- Verification across repositories. The engine of slice 04 runs a check itself only in the home. For every other repository the run changed, it needs a passing check on the ledger that is newer than the last change there; without one no item is `met` (`check-not-passed`). Evidence paths may be `<folder>:<path>` and must resolve inside that folder; a plain path is in the home.
- Shipped only by the tick. A receipt with `repos` never derives `shipped` from its commit being on `main`: only the home's commit could be checked, and no git call is added to a board redraw. Such a slice is shipped by the user's tick.

Receipts stay structure only: folder names, paths, commits, counts. The no-network rule still covers `src/roadmap/Receipts.ts`.

Paths in other repositories and checks run there: Security reviews this slice.

Deliberately left out: a roadmap per repository merged into one board; choosing the home (always the first folder); a repository per lane in roadmap files; receipt recall for files of other repositories, which skips the prefixed paths.

## Acceptance

- [ ] `src/test/sliceRun.test.ts`: with a home and a second repository in temporary folders, a turn that changed a file in each writes one receipt under the home's `.relay/reports/`, listing the second file as `<folder>:<path>`, with `repos` naming that folder and both commit ranges in the body. Nothing is written in the second repository.
- [ ] A chat whose working folder is not the home still gets its receipt in the home, and the board model built for the home shows it (`src/test/roadmap.test.ts`).
- [ ] After an integration, the run ledger holds one `check` item per repository, also for a single repository (`src/test/multiRepoSwarm.test.ts`).
- [ ] `receiptInputFrom`: two repositories with both latest checks passed give `true`; one failed gives `false` even when the other's check is the later one; a repository that was changed and has no check gives `none`.
- [ ] Verification: with a passing home check and no check for a changed second repository, every item is `unknown` with `check-not-passed`. An evidence path `<folder>:../x` or one naming an unknown folder is `evidence-outside` (`src/test/acceptanceVerify.test.ts`).
- [ ] A verified receipt with `repos` whose home commit is on `main` derives `verified`, not `shipped`; with the slice line ticked it derives `shipped`. The ancestry function is not called for it (a counting stub).
- [ ] A v0.5 receipt and a single-repository v0.6 receipt read and derive exactly as before this slice; `recallReceipts` ignores prefixed paths without an error (`src/test/roadmap.test.ts`).
- [ ] A marker placed in a hand-off task and in a changed file's content is not in the receipt.
- [ ] `npm test` and `npm run test:e2e` pass.
