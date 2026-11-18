---
title: Slice PR on Pass
milestone: v0.6
slice: 12
lanes: [src/roadmap/SlicePr.ts, src/roadmap/SliceRun.ts, src/roadmap/RoadmapCommands.ts, src/utils/Gh.ts, src/core/UpdateCheck.ts, src/remotes/Remotes.ts, src/chat/RelayChatSessions.ts, src/chat/RelayChatStore.ts, package.json, test-fixtures/bin/gh, src/test/slicePr.test.ts, .vscode-test.mjs]
agreed-hash: 6572c#47b3bbac
---

# Slice PR on Pass

## Summary

A slice run that verifies ends as a pull request from its slice branch into the milestone branch. This slice wires slice 11's branches into Run Slice and extends `finishSliceRun` (slice 05) with the steps from verified tree to open pull request.

**Starting.** `RoadmapCommands.runSlice` calls `prepareSliceRun`, stores the pin on the chat (`RelayChatStore.ts`) with the worktree as `sessionCwd`, and names the spec by its absolute path under `roadmapRoot`: the worktree may hold an older copy of the spec, or none.

**Consent.** `relay.roadmap.autoPr` (boolean, default on, in `package.json`) lets a verified run publish. With it off the run stops after verification and the receipt says `pr-skipped: auto-pr-off`. Auto-approve of tool permissions never counts as consent to publish.

**The steps**, in `src/roadmap/SlicePr.ts`, with git and `gh` given as functions. `finishSliceRun` takes `roadmapRoot` and `codeRoot`. Any stop writes its reason code in `pr-skipped` and pushes nothing.

1. Verify the check, the critics and the acceptance items on the current `treeStamp`. Only a verified run goes on.
2. Mark this chat's pending Keep/Undo entries under `codeRoot` as kept, through `ChangeTracker`: what was verified is what is on disk.
3. Stage from Relay's own `git status --porcelain -z`, never from paths an agent reported and never with `-f`. Relay's `node_modules` and `.venv` links are removed or ignored first. Git runs with `-c core.hooksPath=<empty folder> -c core.fsmonitor=false` and `--no-verify`.
4. Refuse to commit when a staged path matches the secret-path patterns exported from `src/remotes/Remotes.ts`; when an added line matches a secret rule (a PEM header, `AKIA`, `gh[pousr]_`, `github_pat_`, `sk-`, `xox[baprs]-`, `AIza`, `://user:pass@`); or when a staged entry is a symbolic link (`120000`), a gitlink (`160000`), a binary, or a file over 1 MB. The report names path, line and rule, never the matched text.
5. Ask in a modal, even with `autoPr` on, when the change touches `.github/`, `.gitlab-ci.yml`, `.circleci/`, `Jenkinsfile`, `.husky/`, `.gitmodules` or `.gitattributes`; when the repository's own config sets `core.sshCommand` or `credential.helper`; or when the slice branch already exists on `origin` and no receipt records Relay pushing it.
6. Commit when something is staged. When the agent has already committed, make no second commit. Either way `HEAD` must be the pinned slice branch. Then read `head-sha` and the stamp again: a stamp that differs from the verified one stops the run.
7. Check `git remote get-url --push origin` with slice 11's origin parser. Make sure the milestone branch exists on `origin`. Push `refs/heads/<slice>:refs/heads/<slice>` with `GIT_TERMINAL_PROMPT=0 -c protocol.ext.allow=never -c push.followTags=false -c push.recurseSubmodules=no`, never forced; `://...@` is scrubbed from git's error text. Reuse the open pull request for the branch or create one with `gh`: `execFile` with an argument array, `--flag=value`, `GH_PROMPT_DISABLED=1`. The body is built by Relay from structure only (slice, spec path, receipt, counts, stamp, commit). The title is the spec title with `@mentions` and `fixes #n` made inert.
8. Write one receipt, in `roadmapRoot/.relay/reports/` and never in the worktree, with the fields of slice 11. Emit `slice.ship` to the journal: milestone, slice, outcome, PR number or reason code.

**`gh`.** New `src/utils/Gh.ts` finds and runs `gh`; `src/core/UpdateCheck.ts` uses it instead of its own lookup. It also fills slice 11's PR-state cache in the background, one `gh pr list` per milestone.

**Commands.** `relay.roadmap.openSlicePr` takes a slice only. It reads the branch and folders from the verified receipt and the chat's pin, requires the current `treeStamp` to equal the receipt's `tree`, runs steps 2 to 7 and writes a `pr-link` receipt. `relay.roadmap.openMilestonePr` opens milestone branch into default branch once every slice is `merged`, `shipped` or ticked, after a modal that names both branches.

**Cleanup.** When a slice is first seen `merged`, its worktree is removed with `git worktree remove` (no force) and its branch with `git branch -d`. A dirty worktree stays and is reported. A chat whose worktree is gone says so and refuses further turns (slice 10).

Deliberately left out: merging or closing pull requests; hosts without `gh`; pull requests per repository for multi-repo slices.

## Acceptance

- [ ] `src/test/slicePr.test.ts` (new, in the `unit` list) uses temporary repositories, recording git and `gh` functions and the fake `test-fixtures/bin/gh`. A verified run performs the steps in order and writes one receipt in `roadmapRoot` with `branch`, `base-branch`, `head-sha`, `tree`, `pr-url` and `pr-number`; the worktree holds no receipt.
- [ ] A run that is not verified stages, commits and pushes nothing. With `autoPr` off the receipt says `pr-skipped: auto-pr-off`, auto-approve on or off.
- [ ] Staging: a path with spaces, a newline or a leading `-` is staged correctly; a path an agent reported that git does not list is not staged; an ignored file is never staged. A `pre-commit` and a `pre-push` hook in the repository do not run.
- [ ] Each blocker in step 4 stops the commit. The report holds path, line and rule name and not the matched text (marker test).
- [ ] Each trigger in step 5 opens the modal with `autoPr` on; declining pushes nothing and records `pr-skipped: declined`.
- [ ] An agent's own commit on the slice branch is not followed by a second one; `HEAD` on any other branch stops the run; a stamp changed after verification stops it.
- [ ] The push has the exact refspec, settings and environment above and no `--force` or `+`; error text holding `https://user:token@host` is scrubbed in the report and the log.
- [ ] `gh` gets an argument array with `--flag=value` and `GH_PROMPT_DISABLED=1`. An open pull request is reused. A title with `@someone` and `fixes #12` is made inert; the body holds no spec or reply text (marker test).
- [ ] `openSlicePr` refuses on a stamp mismatch and ignores a branch or path passed as an argument. `openMilestonePr` refuses while a slice is not `merged`, `shipped` or ticked.
- [ ] A merged slice's clean worktree and branch are removed; a dirty worktree is kept; its chat reports the removal and refuses the next turn.
- [ ] `relay.roadmap.autoPr` is in `package.json` with a description that says it commits, pushes and opens a pull request.
- [ ] `npm test` and `npm run test:e2e` pass. No test reaches the network or this repository's `origin`.
