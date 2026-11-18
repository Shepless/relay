---
title: Run Context and Task Headlines Sidecar
milestone: v0.6
slice: 14
lanes: [src/trace/Trace.ts, src/trace/RunKey.ts, src/trace/Review.ts, src/team/TheaterHeadlines.ts, src/chat/RelayChatParticipant.ts, src/team/Handoffs.ts, src/workflows/ReviewLoop.ts, src/workflows/WorkflowRunner.ts, docs/design/session-trace.md, src/test/trace.test.ts, src/test/theaterHeadlines.test.ts, .vscode-test.mjs]
agreed-hash: 4481c#000338ae
---

# Run Context and Task Headlines Sidecar

## Summary

The Run Theater can say that an agent started a turn, but not what it was asked, which files it owns, which model ran or what it changed. This slice records that context for slices 15 and 16, in two places kept apart: structure in the journal, and one redacted line of task text in a sidecar the journal's readers never open.

**The journal stays free of prose.** The `.jsonl` files of `src/trace/Trace.ts` gain fields that are ids, names, numbers and repository-relative paths only. The marker test in `src/test/trace.test.ts` and the `session_review` rules of `src/trace/Review.ts` hold as they are.

**New fields.**

- `turn.start`: `phase`, `model`, `effort`, `routeReason`.
- `turn.tool` (new): `toolCallId`, `toolKind`, and for an edit up to 3 `paths`. Never a command, an argument or a tool title: a shell command can carry a credential.
- `turn.end`: `lastToolKind`, `paths` (up to 40) and `pathsMore`.
- `handoff.request`: `owns`, `group`, `shard`, `shards`. `handoff.session`: `parallel`, `branch`. `handoff.result`: `paths`, `pathsMore`.
- New events `handoff.integrate`, `loop.phase` and `loop.check`, each with ids, counts and pass or fail.
- `slice.ship` is emitted by slice 12; this slice documents it and gives it a run key.

A path is recorded only when it lies inside the session's folder, relative to it; any other is dropped. The new event types are added to `src/trace/RunKey.ts` as joiners: they join a run and never start one. `Review.ts` learns the new fields so its validation still passes; its rules do not change. `docs/design/session-trace.md` lists every new field and event.

**Headlines.** New `src/team/TheaterHeadlines.ts` keeps `<storageUri>/theater-headlines.json`: one line per task, keyed by `handoffId`, `sessionId` or `runId`, pruned when the journals are. The source is the raw user prompt, a hand-off's `task` or a consult's `question`, never the wrapped prompt a session is sent. A headline is made in this order:

1. Remove the exact `RELAY_TEAM_TOKEN`.
2. Strip zero-width and bidi control characters (`[\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]`) and fold to one line.
3. Apply the secret rules: URL user info, `key|token|secret|password=` values, known token prefixes, JWTs, and any `[A-Za-z0-9+/_=-]{24,}`. When any of them fires, no headline is stored at all.
4. Replace email addresses with a placeholder.
5. Clip to 120 characters, last, so a secret is never cut in half and missed.

A task without a headline shows the agent and spec title instead (slice 15). Nothing in `src/trace/` imports the module, and no `session_review` digest reads the file.

Deliberately left out: any change to the detection rules of slice 01; headlines in receipts, reports or the journal; tuning the secret rules (a long path also matches the 24-character rule and drops the headline; narrowing it is Security's call).

## Acceptance

- [ ] `src/test/trace.test.ts`: a marker string placed in the user prompt, a hand-off task, a consult question and a shell command appears in no journal part.
- [ ] Each new field is present with the type above. `paths` are relative, inside the folder and capped, with `pathsMore` counting the rest; a path outside the folder is not recorded.
- [ ] `turn.tool` for a shell call holds `toolCallId` and `toolKind` and no command, argument or title.
- [ ] `handoff.integrate`, `loop.phase`, `loop.check` and `slice.ship` join an existing run key and never start one.
- [ ] `src/trace/Review.ts` accepts journals with the new fields, and the tests of slice 01 pass unchanged.
- [ ] `src/test/theaterHeadlines.test.ts` (new, in the `unit` list): each secret rule drops the headline whole; the exact team token is removed; control characters are stripped; an email is replaced; the clip to 120 happens after the rules (a secret straddling character 120 still drops the headline).
- [ ] The headline source is the raw text: a wrapped prompt holding `<house-rules>` yields a headline without it.
- [ ] The store writes only `<storageUri>/theater-headlines.json`, drops entries when their journal is pruned, stays under its entry limit, and reads a corrupt file as empty without throwing.
- [ ] No file under `src/trace/` imports `TheaterHeadlines`, and the `session_review` digest of a run that has headlines holds none of their text (marker test).
- [ ] `docs/design/session-trace.md` lists the new fields and events.
- [ ] `npm test` and `npm run test:e2e` pass.
