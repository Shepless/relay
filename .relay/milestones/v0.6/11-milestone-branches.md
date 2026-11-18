---
title: Milestone Branches, Slice Worktrees and Merged Status
milestone: v0.6
slice: 11
lanes: [src/roadmap/**, src/team/Worktrees.ts, src/team/CockpitPanel.ts, resources/cockpit/cockpit.js, resources/roadmap/board.css, eslint.config.mjs, src/test/sliceBranches.test.ts, src/test/roadmap.test.ts, .vscode-test.mjs]
agreed-hash: 5733c#be7d2d25
---

# Milestone Branches, Slice Worktrees and Merged Status

## Summary

Each milestone gets a feature branch and each slice run its own branch and worktree, so slices are built apart and reach the milestone through pull requests. This slice adds the names, the git steps, the receipt fields and the status `merged`. It pushes nothing and calls no `gh`: that is slice 12.

**Names.** The milestone branch is the milestone roadmap's `branch:`, else the project roadmap's `- branch:` bullet, else `milestone/<id>`. The slice branch is `slice/<id>/<slug>` (not under `milestone/<id>/`: git cannot hold a ref that is both a file and a folder). The slice worktree is `<relayDir>/worktrees/<repoKey>/slices/<id>/<slug>`.

**Validation.** New `src/roadmap/SliceBranches.ts`: no `vscode` import, git given to it as a function, added to the no-network rule in `eslint.config.mjs`. A branch name must match `^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$` and pass `git check-ref-format --branch`. Refused before git is called: a leading `-`, `..`, `//`, `.lock`, `HEAD`, a name starting `refs/`, `heads/`, `tags/` or `remotes/`, and the default branch, `main` and `master` in any letter case. Every git call puts `--` before refs and carries `-c core.hooksPath=<empty folder> -c core.fsmonitor=false -c protocol.ext.allow=never`.

**`prepareSliceRun`.** It validates the names and returns the pin `{ milestoneBranch, sliceBranch, worktreePath }`. The pin is made once, before the first turn; later steps are given the pin and never read `branch:` again, so an edit in mid-run changes nothing. It creates the milestone branch from the default branch without changing the main checkout's `HEAD` or files, and creates or reuses the slice worktree. When dependencies have advanced the milestone branch and the slice worktree is clean, it fast-forwards or merges the milestone branch in; a dirty worktree is left alone and reported, and a conflicting merge is aborted and reported.

**Receipts.** `src/roadmap/Receipts.ts` stays network-free and gains optional `branch`, `base-branch`, `head-sha`, `tree` (slice 09's `treeStamp`), `pr-url`, `pr-number` and `pr-skipped`. A receipt of `kind: pr-link` carries those fields and no evidence. The receipt that decides a slice's status is the newest one that is not a `pr-link`; the PR fields come from the newest receipt of either kind naming the same `branch`. So a pull request opened later never turns `verified` back into `agreed`.

**PR addresses.** New `src/roadmap/PrLinks.ts`, pure and under the same rule. `parsePrUrl` accepts at most 200 characters, requires `new URL(input).href === input` and `https:`, refuses user info, a port, a query, a fragment, `.` or `..` segments and `xn--`, requires the path `^/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/pull/[1-9][0-9]{0,8}$`, and returns an address it rebuilt from the parts. Host, owner and repository must equal those of the parsed `origin`, matched with anchored patterns; `ssh.github.com` counts as `github.com`, and an ssh host without a dot (an alias) is refused.

**Status.** `SliceStatus` gains `merged` (after `verified`, before `shipped`) in `Roadmap.ts`, `FlowGraph.ts`, `BoardModel.ts`, `RoadmapCommands.ts`, `resources/cockpit/cockpit.js` and `resources/roadmap/board.css`. `deriveSliceStatus` stays pure and synchronous: it reads `prOf(slice)` from a PR-state cache filled in the background, never git or `gh` itself. This slice fills the cache from git alone, one call per milestone listing the slice branches merged into the milestone branch; slice 12 adds the host's answer, which also covers squash and rebase merges. `shipped` needs the tick, or the receipt's `head-sha` or the PR's merge commit on the default branch. A dependency unblocks a slice when it is ticked, `merged`, `shipped`, or `verified` on a receipt without `branch` (a run from before this slice).

Deliberately left out: push, `gh` and commits (slice 12); PR badges and buttons (slice 13); branches per repository for multi-repo slices.

## Acceptance

- [ ] `src/test/sliceBranches.test.ts` (new, in the `unit` list): the milestone branch resolves in the order above, and the slice branch and worktree path are as named.
- [ ] Each refused form is refused before git runs (a recording git function sees no call), `--upload-pack=x` and `-x` among them; valid names pass `git check-ref-format --branch`.
- [ ] Every git call recorded in these tests carries the three `-c` settings and `--` before refs.
- [ ] On a temporary repository `prepareSliceRun` creates the milestone branch with the main checkout's `HEAD`, index and files unchanged, creates the worktree on the slice branch, and reuses both on a second call.
- [ ] After the milestone branch advances, a clean slice worktree is fast-forwarded or merged; a dirty one is untouched and reported; a conflict is aborted and the worktree is as it was.
- [ ] A pin made before `branch:` is edited is unchanged by the edit.
- [ ] The new receipt fields round-trip; a `pr-link` receipt written after a verified one leaves the slice `verified`; a `pr-url` that fails `parsePrUrl` is dropped with an error line; `Receipts.ts` still passes the no-network rule.
- [ ] `parsePrUrl` refuses each form listed and returns the rebuilt address; origin matching accepts https and ssh forms, maps `ssh.github.com`, and refuses a dotless host.
- [ ] `deriveSliceStatus` (in `src/test/roadmap.test.ts`): `merged` from the cache; `shipped` from the tick or a commit on the default branch; a `verified` dependency with `branch` does not unblock and one without does. Building the board model starts no git process.
- [ ] `merged` has a label and an icon in `roadmap_status`, a count in the Cockpit and a style in `board.css`.
- [ ] `npm test` passes.
