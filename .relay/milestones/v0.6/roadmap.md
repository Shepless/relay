---
title: v0.6 — Autonomous Verification & Multi-Repo Swarms
milestone: v0.6
planned-slices: 8
---

# v0.6 — Autonomous Verification & Multi-Repo Swarms

Slices in build order. Each line: spec file — title (depends: specs that must land first | lanes: where its changes go).

- [ ] 01-session-review-rules.md — Session Review Rules (depends: none | lanes: src/trace/\*\*, src/test/sessionReview.test.ts, .vscode-test.mjs)
- [ ] 02-session-review-handoff.md — Session Review Digest Handed to an Agent (depends: 01-session-review-rules.md | lanes: src/team/**, src/workflows/WorkflowRunner.ts, src/extension.ts, resources/handoff-mcp.js, package.json, src/test/**, .vscode-test.mjs)
- [ ] 03-acceptance-evidence.md — Acceptance Evidence in Receipts and Derived Status (depends: none | lanes: src/roadmap/\*\*, eslint.config.mjs, src/test/verification.test.ts, src/test/roadmap.test.ts, .vscode-test.mjs)
- [ ] 04-acceptance-verifier.md — Acceptance Verifier Engine (depends: 03-acceptance-evidence.md | lanes: src/workflows/**, src/team/Handoffs.ts, src/trace/Trace.ts, resources/handoff-mcp.js, src/test/**, .vscode-test.mjs)
- [ ] 05-verify-on-turn-end.md — Verification at the End of a Slice Run (depends: 03-acceptance-evidence.md, 04-acceptance-verifier.md | lanes: src/chat/**, src/roadmap/**, webview/**, package.json, test-fixtures/**, src/test/\*\*, .vscode-test.mjs)
- [ ] 06-multi-repo-worktrees.md — Multi-Repo Worktrees and Integration (depends: none | lanes: src/team/Worktrees.ts, src/test/multiRepoSwarm.test.ts, src/test/swarmLanes.test.ts, .vscode-test.mjs)
- [ ] 07-multi-repo-swarm.md — Parallel Hand-Offs across Repositories (depends: 06-multi-repo-worktrees.md | lanes: src/team/**, resources/handoff-mcp.js, test-fixtures/**, src/test/\*\*)
- [ ] 08-multi-repo-receipts.md — Receipts and Checks for Multi-Repo Runs (depends: 03-acceptance-evidence.md, 05-verify-on-turn-end.md, 07-multi-repo-swarm.md | lanes: src/roadmap/**, src/chat/**, src/workflows/**, src/team/Handoffs.ts, src/test/**)

## What can run in parallel

Three chains: session review (01, 02), verification (03, 04, 05) and multi-repo swarms (06, 07), with 08 joining the last two.

- 01, 03 and 06 depend on nothing and change disjoint source files (`src/trace/`, `src/roadmap/`, `src/team/Worktrees.ts`). Each adds one line to `.vscode-test.mjs`, the only file they share: build them in parallel only when those three lines are added by hand first, or one after another otherwise.
- 02, 04 and 07 all change `src/team/Handoffs.ts` and `resources/handoff-mcp.js`: one at a time, in any order their own dependencies allow.
- 05 and 08 both change the end-of-turn code in `src/chat/` and `src/roadmap/`: in that order.

## Rules that hold for every slice

- A slice's status stays derived. No slice adds a status field to any file, and nothing but the user's click ticks a slice line (`relay.roadmap.tickSlice`).
- Verification results are recorded in the run receipt and nowhere else. Relay writes nothing to a spec or a roadmap in this milestone.
- Receipts, journal events and the review digest hold structure only: ids, names, numbers, paths, hashes. No prompt, reply, spec or file text.
- Slices 04, 06, 07 and 08 run a shell check or handle paths on a model's or another repository's word: each needs Security's review before it is called done.
- No slice changes a shipped default (`resources/team-defaults/`, `resources/workflows/`) or this team's own `.relay/` agents and workflows.

## Open questions

Each is the user's to decide. The specs are written to the recommendation; a different answer changes the slice named.

1. How does a review digest reach an agent (question 6 of `docs/design/session-trace.md`)? Recommended: a command the user runs, which opens a chat with Lead holding the digest, plus a read-only `session_review` tool any agent may call for its own run. Not a file in `.relay/reports/`: that folder sits in git. Changes slice 02.
2. May verification spend a model turn on its own? It runs one read-only verifier turn after each turn of a slice run that changed files, and only once the project check has passed. Recommended: on by default, with the setting `relay.roadmap.autoVerify` to turn it off. Changes slices 04 and 05.
3. Should a `fast` run be able to reach `verified`? Today it cannot: the fast path has no critic, so the receipt says `unreviewed`. Recommended: keep it so, and run no verifier turn at `fast` either; `fast` means the project check only, and the user ticks such a slice by hand. The verdict `clean` stays readable and unwritten. The other choice is to let acceptance verification alone verify a fast run. Changes slices 03 and 05.
4. Should Relay tick acceptance items in a spec file? Recommended: no. Results live in the receipt; the ticks in a spec stay the user's and the building agent's own marks and are never evidence. Ticking would not change `agreed-hash` (`specBodyHash` reads every tick as unticked), but it would store a derived result in a file where it goes stale. Changes slices 03 and 05.
5. Which repositories may a swarm use? Recommended: only the folders of the open workspace, named by folder name, so an agent can never hand Relay a path. The other choice is a list of paths in settings or `.relay/rules.md`. Changes slices 06 and 07.
6. Where does the roadmap live when several folders are open? Recommended: in the first workspace folder only, as today; receipts of every run go there, and a slice that spans repositories is shipped only by the user's tick. Changes slice 08.
