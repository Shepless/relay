---
title: Run Journal & Live Event Bus
milestone: v0.5-live-collaboration
slice: 01
lanes: [src/trace/**, src/chat/**]
---

# Run Journal & Live Event Bus

## Summary

The spine of `docs/design/session-trace.md`: `src/trace/Trace.ts` writes one JSON Lines file of events per extension host start to extension storage (`trace/events-<yyyymmdd>-<run>.jsonl`), with no text in it (sizes and fingerprints only). The same events reach live subscribers synchronously (`onEvent`) and a 2,000-event ring (`recent`), which later slices build on. A `TurnTrace` envelope is threaded through `runTurn` so every turn names its chat, run, caller, hand-off, workflow stage and round.

## Acceptance

- [x] `TraceJournal`: batched writes every 250 ms, synchronous flush on dispose and deactivate, rotation at 8 MB, pruning past 14 days or 50 MB (never a file touched in the last hour), off after 5 write failures, never throws.
- [x] Live bus: `onEvent` listeners are called synchronously; a throwing listener breaks nothing.
- [x] Spine events: `trace.open`, `turn.start/end/cancel`, `prompt.start/end` with `injected`, `perm.ask/decided` with the mechanism, `handoff.request/session/result`, `loop.round`, `wf.start/stage.start/stage.end/end` (`empty` on a cut-off or silent stage).
- [x] `TurnTrace` threaded: chats (`chat`), background tasks (`task`), hand-offs and nudges (with `parentSession`, `parentTurn`, `handoff`, `round`), review loops and workflow stages.
- [x] Privacy: a marker in a prompt or task appears nowhere in the events file; tool titles clipped to one 120-character line.
- [x] ESLint bans `http`, `https` and `net` in `src/trace/`.
- [x] Unit tests in `src/test/trace.test.ts` (registered in `.vscode-test.mjs`) and an e2e hand-off sequence check pass.
