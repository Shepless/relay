---
title: Theater Story Model and Full-Run Live Tailing
milestone: v0.6
slice: 15
lanes: [src/trace/TheaterModel.ts, src/team/RunTheater.ts, src/test/theaterStory.test.ts, .vscode-test.mjs]
agreed-hash: 3611c#5a9928a7
---

# Theater Story Model and Full-Run Live Tailing

## Summary

The Run Theater's model today is close to the event list: one line per event. This slice turns a run's events into a story the graph of slice 16 can draw, and fixes live mode so a long run keeps its beginning.

**The story.** `src/trace/TheaterModel.ts` groups a run into `TheaterSection`s, one per workflow stage or top-level turn. A section holds ordered `TheaterBeat`s of four kinds:

- `card`: one agent's turn or sequential hand-off.
- `fan`: the shards of one parallel hand-off (joined by `group`), with the `integrate` outcome as its summary.
- `round`: one round of a review loop, uniting the generator, the check and the critics, with their verdicts inline.
- `ship`: the pull request outcome of a slice run (`slice.ship`).

A `TheaterCard` carries what slice 14 recorded: agent, model, effort and route reason, status, `owns`, tool counts by kind, changed paths with the count of the rest, verdicts, and the keys its headline is stored under.

**One builder for live and replay.** The story is a fold over the run's events, in `seq` order. A live run and a replay from disk go through the same function, so the same events give the same story.

**Headlines and titles are joined outside.** `TheaterModel.ts` stays in `src/trace/` and reads no headline. `src/team/RunTheater.ts` adds headlines from `TheaterHeadlines` and spec titles (`specTitles`) to the built story before posting it. A card without a headline shows its agent and spec title.

**Live mode reads the whole run.** Today live mode starts from the in-memory ring buffer, so a long run loses its opening stages. `RunTheater.ts` reads every rotated part of the current journal file, drops events whose `seq` the ring buffer already gave, and then follows the bus. Memory stays bounded: a card keeps counts and a short tail of its raw events for the Raw Events drawer, not every event.

**The current page keeps working.** The fields `resources/theater/theater.js` reads today stay in the posted state until slice 16 replaces the page.

Deliberately left out: layout and drawing (slice 16); new events (slice 14); stories that span several runs.

## Acceptance

- [ ] `src/test/theaterStory.test.ts` (new, in the `unit` list) builds stories from event lists: a workflow with two stages gives two sections; a chat turn with no workflow gives one.
- [ ] A parallel hand-off of three shards gives one `fan` with three cards and the integrate summary; a shard that failed its lane shows as failed.
- [ ] A review loop of two rounds gives two `round` beats, each with its generator, check result and critic verdicts; a failed check shows no critics for that round.
- [ ] A `slice.ship` event gives a `ship` beat with the PR number, or with the reason code when it was skipped.
- [ ] The same events through the live path (journal parts plus ring buffer) and the replay path give deep-equal stories.
- [ ] A journal of three rotated parts that overlaps the ring buffer yields every event once: none twice, none missing.
- [ ] After 10,000 events the first section and its cards are still in the story, and no card holds more raw events than the limit.
- [ ] A v0.5 journal without the fields of slice 14 still builds a story, with cards that hold less.
- [ ] Headlines are joined by key in `RunTheater.ts`; a card with no stored headline has none and keeps its agent and spec title. `TheaterModel.ts` imports nothing from `src/team/`.
- [ ] The posted state has no `undefined` value, and the existing checks in `src/test/cockpitTheater.test.ts` pass unchanged.
- [ ] `npm test` passes.
