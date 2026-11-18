---
title: Unified Cockpit, Run Theater & Roadmap Board
milestone: v0.5-live-collaboration
slice: 04
lanes: [src/team/**, src/roadmap/**, resources/**, webview/**]
---

# Unified Cockpit, Run Theater & Roadmap Board

## Summary

One place for a run, in a single secondary-sidebar Cockpit (`src/team/CockpitPanel.ts`): a four-zone Dashboard (Needs action, Happening now, Milestone pulse, Team & Quota) and a dedicated Inbox tab (`src/team/TeamPanel.ts`, `resources/team/team.js`), drawn as panes on one webview through the shared `RelayUI.pane` multiplexer (`resources/common/webview.js`). Beside it, the Run Theater (`src/team/RunTheater.ts`, `src/trace/TheaterModel.ts`, `resources/theater/theater.js`) draws the live event bus as a tree of turns, hand-offs, rounds and stages as they happen, and replays a past run from its journal. The Plan view is an interactive flow graph (React, `@xyflow/react`, `@dagrejs/dagre`; `webview/plan/`, `src/roadmap/FlowGraph.ts`, `src/roadmap/RoadmapBoard.ts`) of the roadmap's milestones and slices with their dependencies, status and receipts, and a slide-out inspector for the selected node.

## Acceptance

- [x] One Cockpit in the secondary sidebar: the four-zone Dashboard and the Inbox tab, sharing one webview through `RelayUI.pane`.
- [x] The theater subscribes to `onEvent` and rebuilds from `recent()` on open; no polling.
- [x] A past run replays from its events file.
- [x] The Plan flow graph shows milestones, slices, dependencies and receipts from slice 02, with a slide-out inspector.
- [x] Webview with the nonce CSP and `esc()` on every value; screenshots from a UI suite as evidence.

The nonce CSP and `esc()` are in place and checked by `src/test/cockpitTheater.test.ts`. Screenshots from the `ui-team` suite (2026-11-18) confirm the Cockpit renders cleanly.
