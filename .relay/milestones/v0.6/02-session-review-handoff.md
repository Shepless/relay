---
title: Session Review Digest Handed to an Agent
milestone: v0.6
slice: 02
lanes:
  [
    src/team/**,
    src/workflows/WorkflowRunner.ts,
    src/extension.ts,
    resources/handoff-mcp.js,
    package.json,
    src/test/**,
    .vscode-test.mjs,
  ]
agreed-hash: 4116c#390551f5
---

# Session Review Digest Handed to an Agent

## Summary

The rules of slice 01 reach an agent in two ways, both giving it the computed digest and never a line of the journal.

1. A journal event that was planned and never written: `wf.gate`, emitted by `src/workflows/WorkflowRunner.ts` each time a stage passes or fails its gate. Fields are enumerations only: `stage`, `round`, `kind` (the stage's gate kind, or `unfinished` and `stuck` for the two questions asked when a turn was cut off or a stage ran out of rounds), `passed`, and `by` (`gate` or `user`). With it, `empty-stage-passed` can tell a stage that slipped through from one the user let go.
2. A tool every agent has: `session_review` in `resources/handoff-mcp.js`, marked read-only like `roadmap_status`, backed by a new route `/session-review` in `src/team/Handoffs.ts`. With no argument it reviews the caller's own run from the live journal. With `run` it reviews that run, looked for in the live journal and then in the newest 20 journal files, read without blocking the extension host. `run` is an id (`^[A-Za-z0-9-]{1,64}$`), never a path. The hub gets the review through a setter, as it gets the roadmap text (`setRoadmap`), from the new `src/team/SessionReview.ts`.
3. A command for the user: `relay.reviewSession` (Relay: Review Session), in `src/team/SessionReview.ts` and registered in `src/extension.ts`. It takes a run id or offers the runs that have findings, then opens a chat with Lead (`openChatAndSend`) whose prompt holds the digest and asks for the likely cause of each finding and a proposed change through the `propose_*` tools, changing nothing itself. With no findings it says so and opens no chat.

The route follows the rules for the local server in the Security boundaries pack: the caller is looked up, and what it returns is structure only, so read-only agents, side questions and consult sessions may call it. Adding a path to the allow-list needs Security's review.

Deliberately left out: findings drawn in the Run Theater or the Cockpit (the command takes a run id so a button can call it later); a review that starts on its own when a run ends; a digest written to `.relay/reports/`; any change to an agent file or workflow, shipped or this team's.

## Acceptance

- [ ] `wf.gate` is emitted for a verdict gate, a check gate, a `you` gate, the "did not finish" question and the "stuck" question, with `by: user` whenever the user's answer decided it. A unit test in `src/test/workflows.test.ts` runs `runWorkflow` with stubbed turns and gates: a cut-off stage followed by "Go on anyway" gives `wf.stage.end` with `empty: true`, then `wf.gate` with `kind: unfinished`, `passed: true`, `by: user`, and `reviewSession` reports it as a `warning`.
- [ ] The tool is tested by running it: `src/test/sessionReviewHandoff.test.ts` starts `resources/handoff-mcp.js` over stdio against a real `TeamHub`, as `src/test/handoffWait.test.ts` does, finds `session_review` in the tool list with the read-only hint, calls it and gets the digest the hub's provider returns.
- [ ] The route refuses a request without the bearer token (403) and an unknown caller, and a `run` holding `/`, `..` or more than 64 characters is refused before any file is looked at.
- [ ] A caller with a read-only agent and a side-question session both get the digest; the answer holds nothing but the digest.
- [ ] Privacy: a marker placed in a permission title in the journal appears neither in the tool's answer nor in the prompt the command sends.
- [ ] `relay.reviewSession` is contributed in `package.json` and registered (the command list test in `src/test/cockpitTheater.test.ts`). With a run that has findings it sends one prompt holding the digest to Lead; with none it opens no chat (tested through an injected opener).
- [ ] `src/test/sessionReviewHandoff.test.ts` is added to the `unit` list in `.vscode-test.mjs`; `npm test` and `npm run test:e2e` pass.
- [ ] To look at in the dev window: run a workflow, stop a stage's turn so it is cut off, choose Go on anyway, then run Relay: Review Session. A chat with Lead opens and names the empty stage.
