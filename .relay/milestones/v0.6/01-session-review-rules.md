---
title: Session Review Rules
milestone: v0.6
slice: 01
lanes: [src/trace/**, src/test/sessionReview.test.ts, .vscode-test.mjs]
agreed-hash: 13683c#775957f7
---

# Session Review Rules

## Summary

Slice 6 of `docs/design/session-trace.md`, the part with no agent in it: `src/trace/Review.ts`, a pure module (no `vscode`, no file or network access) that reads journal events and names what went wrong in a run. It stands on the events `src/trace/Trace.ts` already records and takes them as an array, oldest first, from `TraceJournal.recent()` or from a past file through `parseTraceJsonl` (`src/trace/TheaterModel.ts`). "Earlier", "then" and "last" below mean the order of that array.

Events are grouped into runs by the key the Run Theater uses (the ledger run id, else the chat, else the session). The key of an event depends on earlier ones (which run a chat or a session belongs to is learnt from them), so it is a resolver with state. It moves out of `buildTheaterModel` into the new `src/trace/RunKey.ts`, which exports one function that makes it and imports types only. `buildTheaterModel` and `reviewSession` both call it and give it the same event types, so a run has the same id in both. `Review.ts` imports `./RunKey` and types from `./Trace`, nothing else: not `TheaterModel.ts`, which holds the file helpers.

`reviewSession(events, options)` returns `{ runs, events, skipped }`: each run with its id and findings. A finding is structure only: rule id, class, severity (`problem` or `warning`), the workflow id, stage, round, agent, hand-off id and session it is about, a few numbers, and the `seq` numbers of the events that prove it. Options are `maxLoopRounds` and `maxStageRounds` (both default 3). `formatReviewDigest(review)` renders the findings as short Markdown for an agent.

| Rule                 | Class         | Severity                                                                    | Fires when                                                                                                                                                                              |
| -------------------- | ------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `empty-stage-passed` | empty stage   | `problem`; `warning` when a `wf.gate` says the user let it pass             | A `wf.stage.end` has `empty: true` and `error` is not `true`, and the same workflow then goes on. It carries the stop reason and the number of read-only permission refusals in the stage. |
| `fresh-session`      | lost context  | `warning`                                                                   | A `handoff.session` has `reused: false` and no `fallback: true`, its hand-off is not parallel, and the same agent already had a turn in another session of the same run.                 |
| `fallback-session`   | lost context  | `warning`                                                                   | A `handoff.session` has `fallback: true`.                                                                                                                                                |
| `stage-session-lost` | lost context  | `warning`                                                                   | A `wf.stage.start` has `sessionReused: false` for an agent that already started a stage of the same workflow.                                                                            |
| `loop-rounds`        | wasted rounds | `problem` when the last round failed the check or was not approved, else `warning` | One review loop reached `maxLoopRounds` rounds, or its last round failed the check or was not approved.                                                                           |
| `check-failed-again` | wasted rounds | `warning`                                                                   | Two or more rounds in a row of one loop have `checkPassed: false`.                                                                                                                       |
| `repeated-task`      | wasted rounds | `warning`                                                                   | The same `taskHash` went to the same agent from the same caller session twice or more in one run.                                                                                        |
| `stage-rerun`        | wasted rounds | `warning`                                                                   | One workflow stage started `maxStageRounds` times or more.                                                                                                                               |

Agents are compared by base name, the text before the first `@` or `#`: `Architect#2` and `Architect@codex` are `Architect`.

## What each rule reads

Checked against the emitters on 2026-11-18. A field that is absent or of the wrong type never fires a rule.

- **`empty-stage-passed`.** `empty` is recorded on the end of a plain stage and of a `loop: review` stage, not of a `loop: signoff` stage, which therefore never fires. The workflow went on when its next `wf.stage.start` names a stage that comes later in the stage list of its `wf.start` (any other stage when that `wf.start` is not among the events), or when it has no further stage start and its `wf.end` has status `done`. The same stage starting again, a jump back to an earlier stage (`on-fail`), and a workflow with no later event are not going on. The stop reason is the `stopReason` of the stage end (plain stages only), else `none`. Read-only refusals are `perm.decided` events with `mechanism: read-only`: they carry a `sessionId` and no workflow or stage, so they are counted when their `sessionId` is the stage end's and they lie between that stage's start and end; a stage end without a `sessionId` counts 0.
- **`wf.gate`** is not emitted today (slice 02 adds it). When one with the same `wf` and `stage` lies between the stage end and the workflow's next stage start or end, the last such one decides: `passed: false` means no finding, `by: user` makes the finding a `warning` and records `by`.
- **`fresh-session`.** `handoff.session` has no `parallel` field: it is read from the `handoff.request` with the same `handoff` id, and the rule does not fire when that request is not among the events or its `parallel` is not `false`. "Already had a turn" is an earlier `turn.start` in the same run whose `agent` has the base name of the hand-off's `callee` and another `sessionId`. Known limit: `reused` is recorded as `false` only for a session made for that one hand-off (an agent's copy on another runner). A new session made for a caller and agent pair is recorded as `reused: true` (`src/team/Handoffs.ts:943`), so this rule does not find it until that emitter is corrected, which is outside this slice's lanes.
- **`fallback-session`.** One finding per `handoff.session` with `fallback: true` (`src/team/Handoffs.ts:1016`); such an event never also fires `fresh-session`.
- **`stage-session-lost`.** `sessionReused` is recorded on plain stages only. The earlier stage is a `wf.stage.start` with the same `wf` and an `agent` of the same base name.
- **`loop-rounds` and `check-failed-again`.** A `loop.round` has `kind`, `round`, `checkPassed` (`true`, `false` or `null`) and `criticVerdict` (`approved`, `changes-needed`, `skipped` or `null`); only kind `review-loop` is read. One loop is the events with the same run, `parentSession`, `wf` and `stage` (each may be absent, and absent equals absent); a `round` that is not higher than the one before it starts a new loop. The journal does not record a loop's own round limit, so `maxLoopRounds` is the review's threshold. Not approved means `criticVerdict` is neither `approved` nor `skipped`. A loop still running is judged on the rounds recorded so far. `checkPassed: null` (no check ran) ends a row of failed checks. One finding of each rule per loop at most, with the rounds and the longest row of failed checks as its numbers.
- **`repeated-task`.** Read from `handoff.request` events that have a string `taskHash`, a `callerSession` and a `callee`, compared by the callee's base name. One finding per group with how many times; the hash is not copied.
- **`stage-rerun`.** The number of `wf.stage.start` events with the same `wf` and `stage`. The `round` field is not used: a review stage's round is overwritten with its loop's rounds (`src/workflows/WorkflowRunner.ts:302`). One finding per stage.

## Untrusted text

Journal text is written by models, runners and repositories, and the digest is later read by an agent, so it is treated as untrusted (GitHub issue 8). A finding copies no tool title and no free text. Every string in a review is one of:

- a value this spec lists: rule id, class, severity, `by` (`gate` or `user`), and the stop reason (`end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, `cancelled`, else `other`, or `none` when absent);
- an agent, stage or workflow name that matches `^[A-Za-z0-9 ._#@-]{1,64}$`, shown as `?` otherwise;
- a run, workflow, hand-off or session id that matches `^[A-Za-z0-9._:-]{1,80}$`, shown as `?` otherwise (a session id is chosen by the runner).

`reviewSession` never throws. `skipped` counts the entries that are not events (not an object, no string `type`, no numeric `seq`) and the events of a type a rule reads that could not be used (a needed field missing or of the wrong type, or no run). Events of types no rule reads are ignored and not counted.

The digest lists findings with problems first, then by their first evidence `seq`. Each line names the severity, the rule, the run, where it happened (workflow, stage, round, agent, as far as known), its numbers and at most 8 evidence `seq` numbers followed by how many more. Lines are added until 40 are written or the next one would take the digest past 8,000 characters; a last line then says how many findings are not shown. A review without findings gives one line saying so.

Deliberately left out: handing the digest to an agent and the `wf.gate` event itself (slice 02); correcting what `handoff.session` records as `reused`; rules that need events the journal does not record yet (routing fallbacks, failed session restores, a dropped work node: design slices 3 and 4); comparing report and reply hashes; anything drawn in the Run Theater.

## Acceptance

- [ ] `src/trace/Review.ts` exports `reviewSession` and `formatReviewDigest`. Its only imports are `./RunKey` and `import type` from `./Trace`: nothing from `vscode`, no `node:` module, not `./TheaterModel`. `src/trace/RunKey.ts` has type imports only. The ESLint ban on network modules in `src/trace/` covers both without a change to `eslint.config.mjs`.
- [ ] The run key is one exported function in `src/trace/RunKey.ts`, called by both `reviewSession` and `buildTheaterModel`, which keeps no copy of its own. `src/test/cockpitTheater.test.ts` is not edited and passes. A test gives one event list (two chats, a ledger run, a session without a chat) to both and gets the same run ids.
- [ ] Each of the eight rules has a test with an event list that fires it and one, differing in a single field, that does not.
- [ ] The absent-field cases above are tested: `fresh-session` does not fire for a `handoff.request` with `parallel: true`, nor when the request is missing, and a `fallback: true` session gives `fallback-session` only; `empty-stage-passed` does not fire when the workflow ended `failed`, when the same stage started again, when the next stage is an earlier one in `wf.start`, or for a stage end without `empty`; `stage-session-lost` does not fire without `sessionReused`; a `checkPassed: null` round between two failed ones gives no `check-failed-again`; a round number starting again at 1 gives two loops; two starts of a stage carrying `round: 5` give no `stage-rerun`.
- [ ] The incident of the design document, written as the emitters record it today (a `perm.decided` with `mechanism: read-only` and a `sessionId` only, a stage ending `cancelled` and `empty`, the next stage starting, then a `handoff.request` with `parallel: false` and a `handoff.session` with `reused: false` for the same agent), gives exactly one `empty-stage-passed` (a `problem`, stop reason `cancelled`, one read-only refusal), exactly one `fresh-session`, and no other finding.
- [ ] The same list with a `wf.gate` after the stage end: `passed: true, by: user` makes the finding a `warning`; `passed: false` gives no `empty-stage-passed`. Without any `wf.gate` the finding is a `problem`.
- [ ] Privacy: a marker placed in a `perm.ask` title, in an unknown field, in a stage name that fails the name pattern, in a session id that fails the id pattern and in a `stopReason` appears nowhere in `JSON.stringify` of the review nor in the digest; the stage name and the session id are shown as `?`.
- [ ] `reviewSession` never throws: a list holding `null`, a number, an object without `type`, and events with wrong field types gives the same findings as the list without them, and `skipped` is the number of those entries; events of types no rule reads do not change `skipped`.
- [ ] The digest is bounded: a review with 100 findings and 64-character names gives at most 40 finding lines, a last line with the number not shown, and fewer than 8,000 characters; a finding with 50 evidence events shows 8 `seq` numbers and how many more; problems come before warnings; a review without findings gives one line.
- [ ] The tests are in the new `src/test/sessionReview.test.ts`, added as `out/test/sessionReview.test.js` to the `unit` list in `.vscode-test.mjs`; `npm test` passes.
