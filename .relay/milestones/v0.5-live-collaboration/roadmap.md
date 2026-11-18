---
title: v0.5 — Live Collaboration, Hierarchical Roadmaps & Cockpit
milestone: v0.5-live-collaboration
planned-slices: 4
---

# v0.5 — Live Collaboration, Hierarchical Roadmaps & Cockpit

Slices in build order. Each line: spec file — title (depends: specs that must land first | lanes: where its changes go).

- [x] 01-run-journal.md — Run Journal & Live Event Bus (depends: none | lanes: src/trace/**, src/chat/**)
- [x] 02-hierarchical-roadmaps.md — 3-Level Roadmapping, Specs & Run Receipts (depends: 01-run-journal.md | lanes: src/roadmap/**, src/reports/**)
- [x] 03-steering-consult-signoff.md — Mid-Flight Steering, Peer Consult & Spec Sign-Off (depends: 01-run-journal.md, 02-hierarchical-roadmaps.md | lanes: src/team/**, src/workflows/**)
- [x] 04-cockpit-and-theater.md — Unified Cockpit, Run Theater & Roadmap Board (depends: 01-run-journal.md, 02-hierarchical-roadmaps.md, 03-steering-consult-signoff.md | lanes: src/team/**, src/roadmap/**, resources/**, webview/**)
