# Notes

Learnings kept from the team's work (each approved by the user).

- 2026-11-18: v0.5 adds src/trace/Trace.ts + TheaterModel.ts (content-free JSONL run journal & live event bus), src/roadmap/ (3-level roadmaps, receipts & RoadmapBoard), src/team/Steering.ts (nudge/interrupt mailbox), src/workflows/SpecSignoff.ts (loop: signoff), consult in Handoffs.ts, and src/team/CockpitPanel.ts + RunTheater.ts (single secondarySidebar Cockpit + live/replay Run Theater). (2026-11-18) _(Lead, Check Relay Version Status)_

- 2026-11-18: Read 2026-11-18 at c3906e6: the project check that `handoff_parallel` runs at integration (`integrateWorktrees`, called at src/team/Handoffs.ts:750) is not appended to the run ledger, so a run receipt never sees it; and the `wf.gate` event listed in docs/design/session-trace.md is not emitted anywhere in src/ (only wf.start, wf.stage.start, wf.stage.end, wf.end). _(Architect, an agent session)_

- 2026-11-18: 2026-11-18: `npm run test:e2e` (`src/test/codex.e2e.test.ts` `no workspace snapshot` scenarios) requires a clean git working tree in the Relay repo because `test-fixtures/ws/` lives inside the repo and dirty repo files are detected as untracked turn edits; also `src/config/Builtins.ts` (`syncRules`) now installs and auto-updates global shared `~/.relay/rules.md` from `resources/rules.md` alongside built-in agents and workflows. _(Lead, Commit And Push Pending Changes)_

- 2026-11-18: Deleting `~/.relay/agents/<Name>.agent.md` when `.builtins.json` already tracks `agents/<Name>.agent.md` leaves it permanently deleted (`src/config/Builtins.ts:169`), and changing `agent:` (runner) in an agent file requires disconnecting idle pre-warmed sessions (`src/extension.ts:476`) so `TeamTracker.snapshot()` (`src/team/TeamTracker.ts:116`) does not display stale `configOptions` from the previous runner. (2026-11-18) _(Architect, Main Chat)_

- 2026-11-18: Read 2026-11-18 at 899aa95: the Dashboard tree (`WorkTree`) nests a session only on the hub's `handoff-session` event (src/team/Handoffs.ts:943) or `linkStage` (src/team/WorkTree.ts:179), and the Run Theater only on `handoff.request`/`handoff.session`/`consult.request` lanes (src/trace/TheaterModel.ts:207); `review_loop` and `signoff_spec` turns carry `parentSession` in their trace (src/team/Handoffs.ts:655, :568) but show as top-level in both views, and `consult` is top-level on the Dashboard. _(Architect, Main Chat)_
