---
title: PR Links in the Plan, Dashboard and Receipts
milestone: v0.6
slice: 13
lanes: [src/roadmap/BoardModel.ts, src/roadmap/FlowGraph.ts, src/roadmap/RoadmapBoard.ts, webview/plan/**, resources/roadmap/board.css, src/team/TeamPanel.ts, resources/team/team.js, resources/team/team.css, src/test/prLinks.test.ts, .vscode-test.mjs]
agreed-hash: 3825c#8d9e43fc
---

# PR Links in the Plan, Dashboard and Receipts

## Summary

Slice 11 puts a branch and a pull request on receipts. This slice shows them where the user looks at the plan, and makes opening one safe: a page never holds an address, only a number.

**Model.** `BoardModel` carries `BoardPr { number, state?, base }` on a slice and on a milestone, read from receipts and slice 11's PR-state cache. The pages get exactly those fields: no address, no remote, and no property that is `undefined`.

**Plan graph.** `SliceCard`, `MilestoneCard` and `MilestoneGroup` in `webview/plan/nodes.tsx` show a PR badge as a `<button>`, such as `#18 · open` or `#18 · merged`. `SLICE_SIZE` does not change, so the layout of `FlowGraph.ts` is the same with and without badges. The `DONE` set in `webview/plan/Inspector.tsx` gains `merged`.

**Inspector.** `SliceInspector` shows a branch row and one action by state:

- A pull request exists: `Open PR #N`.
- Verified, no pull request: `Open pull request`, with the `pr-skipped` reason beside it when there is one.
- Blocked by a dependency whose pull request is open: `Waiting on PR #N`.

`MilestoneInspector` shows the milestone branch and `Open milestone PR` once every slice is `merged`, `shipped` or ticked. The two "open pull request" actions run slice 12's commands by id; when a command is not registered yet, the host shows a one-line notice.

**Dashboard.** The Cockpit Dashboard (`resources/team/team.js`) shows milestone and slice PR chips as `<button data-act="openPr" ...>`, with every text through `esc()` and no `href`.

**Opening.** A page posts `openPr` with a slice or milestone id and nothing else. The host finds the receipt or milestone in its own state, runs its `pr-url` through `parsePrUrl` against the parsed `origin`, and opens only the rebuilt `https:` address. For a host other than `github.com` it asks once and remembers the answer in `globalState`. An address field in a message is ignored.

Deliberately left out: creating, merging or commenting on pull requests from the pages; live review or CI state; links in chat replies.

## Acceptance

- [ ] `src/test/prLinks.test.ts` (new, in the `unit` list): the board model for a roadmap with PR receipts holds `number`, `state` and `base` only. Its JSON holds no `https://`, no remote name and no `undefined` value (marker test with an owner name).
- [ ] `FlowGraph.ts` gives the same coordinates for a fixture with and without pull requests.
- [ ] The inspector's view of a slice gives the right action for each state: has a PR, verified without one (with and without `pr-skipped`), waiting on a dependency's PR, and none for a slice that is not verified.
- [ ] `Open milestone PR` is offered only when every slice is `merged`, `shipped` or ticked.
- [ ] The Dashboard's HTML for a state with pull requests has the chips as `<button data-act="openPr">`, holds no `href`, and shows a title containing `<script>` escaped.
- [ ] Host `openPr`: an unknown id opens nothing; a receipt address that fails `parsePrUrl` or does not match `origin` opens nothing and shows a notice; the opened address is the rebuilt one, character for character.
- [ ] A host other than `github.com` asks once and the answer is read from `globalState` the second time. A message carrying an address field opens nothing from it.
- [ ] With slice 12's commands not registered, the two actions show the notice and throw nothing.
- [ ] The built `resources/roadmap/flow.bundle.js` still passes the CSP checks in `src/test/cockpitTheater.test.ts`.
- [ ] `npm test` passes.
- [ ] To look at: a slice card and the inspector with an open and a merged pull request, and the Dashboard chips. The unit suite cannot see the pages; the evidence is a screenshot from the `ui-team` suite, run only with the user's yes, or the user's look in the dev window.
