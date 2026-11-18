---
title: v0.6 — Autonomous Verification, Milestone PRs & Run Theater
milestone: v0.6
planned-slices: 8
---

# v0.6 — Autonomous Verification, Milestone PRs & Run Theater

Slices in build order. Each line: spec file — title (depends: specs that must land first | lanes: where its changes go).

- [ ] 01-session-review-rules.md — Session Review Rules (depends: none | lanes: src/trace/\*\*, src/test/sessionReview.test.ts, .vscode-test.mjs)
- [ ] 02-session-review-handoff.md — Session Review Digest Handed to an Agent (depends: 01-session-review-rules.md | lanes: src/team/**, src/workflows/WorkflowRunner.ts, src/extension.ts, resources/handoff-mcp.js, package.json, src/test/**, .vscode-test.mjs)
- [x] 03-acceptance-evidence.md — Acceptance Evidence in Receipts and Derived Status (depends: none | lanes: src/roadmap/\*\*, eslint.config.mjs, src/test/verification.test.ts, src/test/roadmap.test.ts, .vscode-test.mjs)
- [x] 04-acceptance-verifier.md — Acceptance Verifier Engine (depends: 03-acceptance-evidence.md | lanes: src/workflows/**, src/team/Handoffs.ts, src/trace/Trace.ts, resources/handoff-mcp.js, src/test/**, .vscode-test.mjs)
- [x] 05-verify-on-turn-end.md — Verification at the End of a Slice Run (depends: 03-acceptance-evidence.md, 04-acceptance-verifier.md | lanes: src/chat/**, src/roadmap/**, webview/**, package.json, test-fixtures/**, src/test/\*\*, .vscode-test.mjs)
- [ ] 06-multi-repo-worktrees.md — Multi-Repo Worktrees and Integration (depends: none | lanes: src/team/Worktrees.ts, src/test/multiRepoSwarm.test.ts, src/test/swarmLanes.test.ts, .vscode-test.mjs)
- [ ] 07-multi-repo-swarm.md — Parallel Hand-Offs across Repositories (depends: 06-multi-repo-worktrees.md | lanes: src/team/**, resources/handoff-mcp.js, test-fixtures/**, src/test/\*\*)
- [ ] 08-multi-repo-receipts.md — Receipts and Checks for Multi-Repo Runs (depends: 03-acceptance-evidence.md, 05-verify-on-turn-end.md, 07-multi-repo-swarm.md, 09-tree-stamped-evidence.md | lanes: src/roadmap/**, src/chat/**, src/workflows/**, src/team/Handoffs.ts, src/test/**)
- [ ] 09-tree-stamped-evidence.md — Tree-Stamped Evidence (depends: 03-acceptance-evidence.md, 04-acceptance-verifier.md, 05-verify-on-turn-end.md | lanes: src/workflows/**, src/roadmap/**, src/team/Handoffs.ts, src/team/Worktrees.ts, src/chat/RelayChatSessions.ts, src/chat/TeamTurn.ts, src/changes/WorkspaceSnapshot.ts, eslint.config.mjs, package.json, src/test/\*\*, .vscode-test.mjs)
- [ ] 10-session-folders.md — Sessions Follow Their Chat's Folder (depends: 05-verify-on-turn-end.md, 07-multi-repo-swarm.md, 09-tree-stamped-evidence.md | lanes: src/core/SessionManager.ts, src/team/Handoffs.ts, src/team/Worktrees.ts, src/workflows/AcceptanceVerify.ts, src/chat/RelayChatSessions.ts, src/test/sessionFolders.test.ts, .vscode-test.mjs)
- [ ] 11-milestone-branches.md — Milestone Branches, Slice Worktrees and Merged Status (depends: 08-multi-repo-receipts.md, 10-session-folders.md | lanes: src/roadmap/**, src/team/Worktrees.ts, src/team/CockpitPanel.ts, resources/cockpit/cockpit.js, resources/roadmap/board.css, eslint.config.mjs, src/test/sliceBranches.test.ts, src/test/roadmap.test.ts, .vscode-test.mjs)
- [ ] 12-slice-pr-on-pass.md — Slice PR on Pass (depends: 05-verify-on-turn-end.md, 08-multi-repo-receipts.md, 09-tree-stamped-evidence.md, 10-session-folders.md, 11-milestone-branches.md | lanes: src/roadmap/SlicePr.ts, src/roadmap/SliceRun.ts, src/roadmap/RoadmapCommands.ts, src/utils/Gh.ts, src/core/UpdateCheck.ts, src/remotes/Remotes.ts, src/chat/RelayChatSessions.ts, src/chat/RelayChatStore.ts, package.json, test-fixtures/bin/gh, src/test/slicePr.test.ts, .vscode-test.mjs)
- [ ] 13-pr-links-ui.md — PR Links in the Plan, Dashboard and Receipts (depends: 11-milestone-branches.md | lanes: src/roadmap/BoardModel.ts, src/roadmap/FlowGraph.ts, src/roadmap/RoadmapBoard.ts, webview/plan/**, resources/roadmap/board.css, src/team/TeamPanel.ts, resources/team/team.js, resources/team/team.css, src/test/prLinks.test.ts, .vscode-test.mjs)
- [ ] 14-run-context-headlines.md — Run Context and Task Headlines Sidecar (depends: 01-session-review-rules.md, 10-session-folders.md | lanes: src/trace/Trace.ts, src/trace/RunKey.ts, src/trace/Review.ts, src/team/TheaterHeadlines.ts, src/chat/RelayChatParticipant.ts, src/team/Handoffs.ts, src/workflows/ReviewLoop.ts, src/workflows/WorkflowRunner.ts, docs/design/session-trace.md, src/test/trace.test.ts, src/test/theaterHeadlines.test.ts, .vscode-test.mjs)
- [ ] 15-theater-story-model.md — Theater Story Model and Full-Run Live Tailing (depends: 14-run-context-headlines.md | lanes: src/trace/TheaterModel.ts, src/team/RunTheater.ts, src/test/theaterStory.test.ts, .vscode-test.mjs)
- [ ] 16-theater-pipeline-graph.md — Run Theater Pipeline Graph and Side Inspector (depends: 15-theater-story-model.md | lanes: src/trace/TheaterGraph.ts, webview/theater/**, webpack.config.js, .gitignore, src/team/RunTheater.ts, resources/theater/**, src/test/theaterGraph.test.ts, src/test/cockpitTheater.test.ts, .vscode-test.mjs)

## What can run in parallel

Five chains: session review (01, 02), verification (03, 04, 05, 09), multi-repo swarms (06, 07) with 08 joining the last two, milestone PRs (10, 11, 12, 13) and the Run Theater (14, 15, 16). Slice 10 is the gate to the last two chains.

- 01, 03 and 06 depend on nothing and change disjoint source files (`src/trace/`, `src/roadmap/`, `src/team/Worktrees.ts`). Each adds one line to `.vscode-test.mjs`, the only file they share: build them in parallel only when those three lines are added by hand first, or one after another otherwise.
- 02, 04 and 07 all change `src/team/Handoffs.ts` and `resources/handoff-mcp.js`: one at a time, in any order their own dependencies allow. 09 also changes `src/team/Handoffs.ts`, so it joins that one-at-a-time group; 06 and 09 both change `src/team/Worktrees.ts`: run 06 and 09 one at a time.
- 05, 09 and 08 all change the end-of-turn code in `src/chat/` and `src/roadmap/`: in that order. 08's spec needs a small re-sign-off after 09 lands, so that it uses per-repo tree stamps.
- 10 changes `src/team/Handoffs.ts`, `src/team/Worktrees.ts` and `src/chat/RelayChatSessions.ts`, and comes after 05, 07 and 09 by its dependencies. 02 and 14 change `src/team/Handoffs.ts` and `src/workflows/WorkflowRunner.ts` too: 02, 10 and 14 one at a time, 14 after 10.
- 11, then 12: both change `src/roadmap/` and 12 builds on 11's branches, receipts fields and PR-state cache. 12 and 13 change disjoint files (apart from one line each in `.vscode-test.mjs`) and may run side by side once 11 has landed; 13's two PR actions call 12's commands, so 13's "to look at" item waits for 12.
- 14, 15, 16 in that order: 15 and 16 both change `src/team/RunTheater.ts`. The Theater chain shares no source file with 11, 12 and 13, so the two chains run side by side after 10, with the `.vscode-test.mjs` lines added by hand first.

## Rules that hold for every slice

- A slice's status stays derived. No slice adds a status field to any file, and nothing but the user's click ticks a slice line (`relay.roadmap.tickSlice`).
- Verification results are recorded in the run receipt and nowhere else. Relay writes nothing to a spec or a roadmap in this milestone.
- Receipts, journal events and the review digest hold structure only: ids, names, numbers, paths, branch names, hashes, PR numbers and canonical PR addresses. No prompt, reply, spec or file text.
- Task headlines are the one exception to "no task text on disk", and they live apart: one redacted line per task in `<storageUri>/theater-headlines.json` (slice 14), in extension storage, never in `.relay/`. Nothing in `src/trace/` and no `session_review` digest reads that file.
- Relay publishes only slice and milestone branches. It never pushes to the default branch, never force-pushes, never tags, and never merges a pull request: merging is the user's.
- Tests of slices 11, 12 and 13 use temporary repositories and the fake `test-fixtures/bin/gh`. No test reaches the network or this repository's own `origin`.
- Slices 04, 06, 07, 08 and 09 run a shell check or handle paths on a model's or another repository's word: each needs Security's review before it is called done.
- Slices 10, 11, 12, 13 and 14 choose the folder a session works in, run git and `gh` against the user's remote, open a web address or store task text: each needs Security's review before it is called done.
- No slice changes a shipped default (`resources/team-defaults/`, `resources/workflows/`) or this team's own `.relay/` agents and workflows.

## Open questions

Each is the user's to decide. The specs are written to the recommendation; a different answer changes the slice named.

1. How does a review digest reach an agent (question 6 of `docs/design/session-trace.md`)? Recommended: a command the user runs, which opens a chat with Lead holding the digest, plus a read-only `session_review` tool any agent may call for its own run. Not a file in `.relay/reports/`: that folder sits in git. Changes slice 02.
2. May verification spend a model turn on its own? It runs one read-only verifier turn after each turn of a slice run that changed files, and only once the project check has passed. Recommended: on by default, with the setting `relay.roadmap.autoVerify` to turn it off. Changes slices 04 and 05.
3. Should a `fast` run be able to reach `verified`? Today it cannot: the fast path has no critic, so the receipt says `unreviewed`. Recommended: keep it so, and run no verifier turn at `fast` either; `fast` means the project check only, and the user ticks such a slice by hand. The verdict `clean` stays readable and unwritten. The other choice is to let acceptance verification alone verify a fast run. Changes slices 03 and 05.
4. Should Relay tick acceptance items in a spec file? Recommended: no. Results live in the receipt; the ticks in a spec stay the user's and the building agent's own marks and are never evidence. Ticking would not change `agreed-hash` (`specBodyHash` reads every tick as unticked), but it would store a derived result in a file where it goes stale. Changes slices 03 and 05.
5. Which repositories may a swarm use? Recommended: only the folders of the open workspace, named by folder name, so an agent can never hand Relay a path. The other choice is a list of paths in settings or `.relay/rules.md`. Changes slices 06 and 07.
6. Where does the roadmap live when several folders are open? Recommended: in the first workspace folder only, as today; receipts of every run go there, and a slice that spans repositories is shipped only by the user's tick. Changes slice 08.
7. Does a verified slice run publish on its own? Recommended: yes. `relay.roadmap.autoPr` is on by default: Relay commits, pushes the slice branch and opens a pull request into the milestone branch, and still asks in a modal when the change touches CI, hooks or credentials configuration. The other choice is off by default, with the user running `Open pull request` each time. Changes slice 12.
8. Who merges? Recommended: the user, on the host. Relay only reads a pull request's state and never merges or closes one; the milestone pull request into the default branch is opened only by the user's command. Changes slices 11 and 12.
9. May Relay keep one redacted line of each task on disk for the Run Theater? Recommended: yes, in extension storage, pruned with the journals, dropped whole when a secret rule fires. The other choice is no headlines: cards show the agent and the spec title only. Changes slices 14 and 16.
