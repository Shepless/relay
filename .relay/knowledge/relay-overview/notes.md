# Notes

Learnings kept from the team's work (each approved by the user).

- 2026-11-18: v0.5 adds src/trace/Trace.ts + TheaterModel.ts (content-free JSONL run journal & live event bus), src/roadmap/ (3-level roadmaps, receipts & RoadmapBoard), src/team/Steering.ts (nudge/interrupt mailbox), src/workflows/SpecSignoff.ts (loop: signoff), consult in Handoffs.ts, and src/team/CockpitPanel.ts + RunTheater.ts (single secondarySidebar Cockpit + live/replay Run Theater). (2026-11-18) _(Lead, Check Relay Version Status)_

- 2026-11-18: Read 2026-11-18 at c3906e6: the project check that `handoff_parallel` runs at integration (`integrateWorktrees`, called at src/team/Handoffs.ts:750) is not appended to the run ledger, so a run receipt never sees it; and the `wf.gate` event listed in docs/design/session-trace.md is not emitted anywhere in src/ (only wf.start, wf.stage.start, wf.stage.end, wf.end). _(Architect, an agent session)_
