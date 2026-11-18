---
title: Verification at the End of a Slice Run
milestone: v0.6
slice: 05
lanes:
  [
    src/chat/**,
    src/roadmap/**,
    webview/**,
    package.json,
    test-fixtures/**,
    src/test/**,
    .vscode-test.mjs,
  ]
agreed-hash: 4441c#3f89153d
---

# Verification at the End of a Slice Run

## Summary

Verification that runs on its own: at the end of each turn of a chat bound to a slice spec, the engine of slice 04 checks the slice's acceptance items and the result goes into that turn's one receipt.

The end-of-turn step for a bound chat moves out of `sessionHandler` (`writeReceipt`, `src/chat/RelayChatSessions.ts:942`) into `finishSliceRun` in the new `src/roadmap/SliceRun.ts`, which has no `vscode` import and takes the verifier as a function, so it is tested on a temporary folder. `RelayChatSessions.ts` keeps one call.

`finishSliceRun` verifies when all of these hold: the turn (or its hand-offs and loops) changed files; the turn was not cancelled; the chat's thoroughness is not `fast`; and the new setting `relay.roadmap.autoVerify` (boolean, default on, contributed in `package.json`) is on. Then it writes the receipt as today, with the acceptance results of slice 03 when verification ran. A turn that changed nothing writes its receipt as before and is not verified again.

In the chat nothing but Markdown follows the agent's reply, as the Chat surface pack requires: a progress line while the verifier works, then one line such as "Acceptance: 4 of 5 met, check passed". The verifier's turn is not drawn in the chat; it shows in the Run Theater as a `verify` turn. While it runs the slice still reads `building`.

What the user sees afterwards: the receipt's Acceptance table (Open receipt), the met and total counts in the Plan inspector (`webview/plan/`, one line fed by `BoardReceipt`) and in `roadmap_status`. Mark slice done is still offered only for a verified slice and is still the user's click: a run never ticks the slice line, and Relay ticks no acceptance item (open question 4).

For the tests, `test-fixtures/fake-agent.mjs` gets one scenario above the file-edit fallback: a prompt whose last paragraph starts with the verifier's instruction is answered through `submit_result` with one claim per item. It stands for a real read-only reviewer answering the verifier prompt. Words in an item's text steer it: `FAKE-NOT-MET`, `FAKE-NO-EVIDENCE`, `FAKE-BAD-PATH`.

Deliberately left out: a command to verify a slice without a build turn; sending unmet items back to the builder; verification at `fast` (open question 3); files changed in other repositories (slice 08).

## Acceptance

- [ ] `src/test/sliceRun.test.ts` (new, added to the `unit` list in `.vscode-test.mjs`) calls `finishSliceRun` on a roadmap, spec and git repository it builds in a temporary folder: a turn with changed files and a stub verifier writes one receipt with `acceptance-met`, `acceptance-total` and `acceptance-spec`; the slice then derives `verified` only when the critics approved, the check passed and every item is met.
- [ ] The verifier is not called when the turn changed no files, when it was cancelled, at thoroughness `fast`, or with `relay.roadmap.autoVerify` off; in each case the receipt is written as in v0.5.
- [ ] A follow-up turn that changes a file after a verified run is verified again on its own, and its receipt, not the older one, decides the status.
- [ ] One receipt per turn: verification adds no second file. The receipt holds no acceptance item text (marker test).
- [ ] End to end with the fake agents (`src/test/chat.e2e.test.ts`): a chat bound to a spec edits a file, the fake verifier answers, and the receipt shows the item marked `FAKE-NOT-MET` as `not-met` and the item marked `FAKE-BAD-PATH` as `unknown`. The spec and receipt the test writes under `test-fixtures/ws/.relay/` are removed in teardown and never committed.
- [ ] The response stream gets only Markdown parts after the agent's reply (asserted on the recording stream), and the slice line in the milestone roadmap is byte for byte unchanged after the run.
- [ ] `relay.roadmap.autoVerify` is in `package.json` with a description that says it spends one model turn per slice-run turn that changed files.
- [ ] The board model carries the counts with no undefined field (`src/test/cockpitTheater.test.ts`), and the built `resources/roadmap/flow.bundle.js` still passes the CSP checks there.
- [ ] `npm test` and `npm run test:e2e` pass.
- [ ] To look at: the Plan inspector of a verified slice shows the acceptance counts. The unit suite cannot see the page; the evidence is a screenshot from the `ui-team` suite, run only with the user's yes, or the user's look in the dev window.
