---
title: Relay Project Roadmap
updated: 2026-11-18
---

# Relay Project Roadmap

Three levels: this file (milestones), a milestone's own roadmap (its slices, in order), and one spec per slice. A milestone gets a sub-roadmap only when it becomes active; until then it stays a few scope bullets.

Each milestone is a `## <version>: <title>` heading followed by `- key: value` metadata bullets (`status`: shipped | active | scoped | horizon; `branch`: the milestone's feature branch, when it has one; `sub-roadmap`: path, when there is one), then summary bullets.

## v0.4: Next-Gen Engine, Knowledge Packs & Swarms

- status: shipped
- Knowledge Packs matched to each turn without a model (`KnowledgeResolver`), with an effort floor and required reviewers per pack.
- Run Ledger: each stage's and hand-off's results as short items, every session sent only what it has not seen.
- Review Loop: generator, project check, diff scan and a rival-model critic, outside the caller's context.
- Lane-guarded swarms: parallel hand-offs in their own git worktrees, overlapping `owns` lanes refused, one integration check.

## v0.5: Live Collaboration, Hierarchical Roadmaps & Cockpit

- status: active
- sub-roadmap: .relay/milestones/v0.5-live-collaboration/roadmap.md
- Run Journal: a local, content-free event trace of every turn, hand-off, permission and workflow stage, with a live event bus.
- Hierarchical roadmaps: roadmap, milestone and slice specs in `.relay/`, with run receipts tying work back to its spec.
- Mid-flight steering, peer consults and spec sign-off while a run is going.
- One Cockpit in the secondary sidebar: a four-zone dashboard and an inbox, a live and replay Run Theater fed by the event bus, and an interactive Plan flow graph of milestones, slices and receipts.

## v0.6: Autonomous Verification, Milestone PRs & Run Theater

- status: scoped
- branch: milestone/v0.6
- sub-roadmap: .relay/milestones/v0.6/roadmap.md
- Session review: detection rules over the journal (empty stages that passed, lost context, wasted rounds) handed to an agent.
- Verification that runs on its own: acceptance items checked against the run's receipts and the project check.
- Swarms across several repositories, each lane in its own repo's worktree.
- Milestone feature branches and isolated slice worktrees that open pull requests into the milestone branch on verification pass, with PR links across Plan, Dashboard and receipts.
- Run Theater pipeline node graph and side inspector with task headlines, owned lanes, tool calls, models and inline verdicts.

## v1.0: Standalone Relay Studio

- status: horizon
- Relay's team, journal and cockpit usable outside VS Code chat.
- A stable, documented format for agents, workflows, knowledge and roadmaps.
