---
title: Session Review Rules
milestone: v0.6
slice: 01
lanes: [src/trace/**, src/test/sessionReview.test.ts, .vscode-test.mjs]
agreed-hash: 4885c#d2c1bd8c
---

# Session Review Rules

## Summary

Slice 6 of `docs/design/session-trace.md`, the part with no agent in it: `src/trace/Review.ts`, a pure module (no `vscode`, no file or network access) that reads journal events and names what went wrong in a run. It stands on the events `src/trace/Trace.ts` already records and takes them as an array, from `TraceJournal.recent()` or from a past file through `parseTraceJsonl` (`src/trace/TheaterModel.ts`). Events are grouped into runs by the key the Run Theater uses (the ledger run id, else the chat, else the session), moved into one exported function that both modules call.

`reviewSession(events, options)` returns the runs with their findings. A finding is structure only: rule id, class, severity (`problem` or `warning`), the workflow id, stage, round, agent, hand-off id and session it is about, a few numbers, and the `seq` numbers of the events that prove it. `formatReviewDigest(review)` renders the findings as short Markdown for an agent.

| Rule                 | Class         | Fires when                                                                                                                                                                                                                                                                                                                             |
| -------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `empty-stage-passed` | empty stage   | A `wf.stage.end` has `empty: true` and no `error`, and the same workflow then starts another stage or ends `done`. It carries the stop reason, the number of `perm.decided` events with mechanism `read-only` in that stage, and who let it pass when a `wf.gate` event says so (`warning` when it was the user, `problem` otherwise). |
| `fresh-session`      | lost context  | A `handoff.session` has `reused: false`, its hand-off is not parallel, and the same agent already had a turn in another session of the same run.                                                                                                                                                                                       |
| `fallback-session`   | lost context  | A `handoff.session` has `fallback: true`.                                                                                                                                                                                                                                                                                              |
| `stage-session-lost` | lost context  | A `wf.stage.start` has `sessionReused: false` for an agent that already ran a stage of the same workflow.                                                                                                                                                                                                                              |
| `loop-rounds`        | wasted rounds | One review loop (`loop.round` events of kind `review-loop` with the same run, caller session and stage) reached `maxLoopRounds` rounds (default 3), or its last round failed the check or was not approved.                                                                                                                            |
| `check-failed-again` | wasted rounds | Two or more rounds in a row of one loop have `checkPassed: false`.                                                                                                                                                                                                                                                                     |
| `repeated-task`      | wasted rounds | The same `taskHash` went to the same agent from the same caller session twice or more in one run.                                                                                                                                                                                                                                      |
| `stage-rerun`        | wasted rounds | One workflow stage started `maxStageRounds` times (default 3) or more.                                                                                                                                                                                                                                                                 |

Agents are compared by base name: `Architect#2` and `Architect@codex` are `Architect`.

Journal text is written by models, runners and repositories, and the digest is later read by an agent, so it is treated as untrusted (GitHub issue 8). A finding copies no tool title and no free text. Agent, stage and workflow names are copied only when they match `^[A-Za-z0-9 ._#@-]{1,64}$`, and are shown as `?` otherwise.

Deliberately left out: handing the digest to an agent and the `wf.gate` event itself (slice 02); rules that need events the journal does not record yet (routing fallbacks, failed session restores, a dropped work node: design slices 3 and 4); comparing report and reply hashes; anything drawn in the Run Theater.

## Acceptance

- [ ] `src/trace/Review.ts` exports `reviewSession` and `formatReviewDigest`, imports nothing from `vscode` and nothing outside `src/trace/`, and reads no file. The ESLint ban on network modules in `src/trace/` covers it without a change to `eslint.config.mjs`.
- [ ] The run key is one exported function used by both `Review.ts` and `buildTheaterModel`; the existing theater tests in `src/test/cockpitTheater.test.ts` pass unchanged.
- [ ] Each of the eight rules has a test with an event list that fires it and one, differing in a single field, that does not (for example a parallel hand-off does not fire `fresh-session`; an empty stage that ended the workflow as `failed` does not fire `empty-stage-passed`).
- [ ] The incident of the design document (a `read-only` permission refusal, a stage ending `cancelled` and `empty`, the workflow going on, then a hand-off to the same agent in a new session) gives exactly one `empty-stage-passed` with one read-only refusal counted and exactly one `fresh-session`.
- [ ] Privacy: a marker placed in a `perm.ask` title, in an unknown field and in a stage name that fails the name pattern appears nowhere in the JSON of the review nor in the digest.
- [ ] `reviewSession` never throws: events with wrong field types, missing ids or unknown types are skipped and counted in `skipped`; a journal without `wf.gate` events still fires `empty-stage-passed`.
- [ ] The digest is bounded: at most 40 findings then a line with how many more, under 8,000 characters, and each line names the rule, where it happened, its numbers and the evidence `seq` numbers.
- [ ] The tests are in the new `src/test/sessionReview.test.ts`, added to the `unit` list in `.vscode-test.mjs`; `npm test` passes.
