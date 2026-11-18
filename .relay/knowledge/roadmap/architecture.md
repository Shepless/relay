# Roadmap: files and flows

Read 2026-11-18 from the working tree on top of `fa5add6` (v0.4.0). `src/roadmap/`, `webview/` and `src/test/roadmap.test.ts` were not committed yet on that date, so line numbers are those of the working tree.

## What it is

A project's roadmap is Markdown in its `.relay/` folder, in three levels (`src/roadmap/Roadmap.ts:10`): the project roadmap (milestones), one roadmap per milestone (slices in build order) and one spec per slice. Relay reads them, derives each slice's status from evidence, starts runs from a slice, writes a run receipt after each such turn, and draws it all as a board. The file formats are in `formats.md`; the status rules in `status-and-receipts.md`.

## Files in `src/roadmap/`

- `Roadmap.ts`: no `vscode` import. The three parsers (`parseProjectRoadmap` `:89`, `parseMilestoneRoadmap` `:134`, `parseSliceSpec` `:177`), the spec fingerprint (`specBodyHash` `:206`), the read guard (`outsideRelayReason` `:268`), status (`deriveSliceStatus` `:313`, `rollUpMilestone` `:326`), the loader (`loadWorkspaceRoadmap` `:357`), `findSlice` (`:398`), the only writer of a roadmap file (`tickSliceChecklistItem` `:412`), two git helpers (`gitIsAncestorOfMain` `:437`, `gitHead` `:453`) and the `roadmap_status` text (`formatRoadmapStatus` `:469`).
- `Receipts.ts`: no `vscode` import. Run receipts in `.relay/reports/`: `receiptInputFrom` (`:68`), `writeRunReceipt` (`:110`), `parseRunReceipt` (`:164`), `listRunReceipts` (`:187`), `receiptLine` (`:205`).
- `RoadmapCommands.ts`: `workspaceRoadmap` (`:26`, the loader with receipts, running chats and the git check wired in), `roadmapStatusText` (`:34`), and the commands `relay.roadmap.runSlice` (`:51`), `relay.roadmap.planMilestone` (`:111`), `relay.roadmap.tickSlice` (`:142`).
- `BoardModel.ts`: the workspace roadmap flattened to plain JSON for the pages (`roadmapBoardModel` `:109`), the page path guard (`boardPathInRelay` `:131`), the Dashboard summary (`boardSummary` `:160`).
- `FlowGraph.ts`: the Plan diagram's nodes and edges, laid out by dagre without a DOM (`buildPlanFlowGraph` `:138`, `isLiveDependency` `:93`, `defaultExpandedMilestones` `:168`).
- `RoadmapBoard.ts`: the custom editor `relay.roadmapBoard` (`RoadmapBoardProvider` `:117`), the Cockpit's Plan tab (`RoadmapPane` `:142`), one shared file watcher (`RoadmapWatch` `:76`), page messages (`onBoardMessage` `:26`), `relay.openRoadmap` (`:189`).

## The page: `webview/plan/`

React 19 with `@xyflow/react` and `@dagrejs/dagre`, built by a second webpack config (`webpack.config.js:44`) into `resources/roadmap/flow.bundle.js`. The same bundle serves the board editor (`#root`) and the Cockpit (`#plan-root`, `src/team/CockpitPanel.ts:287`). It imports `src/roadmap/FlowGraph.ts` (code) and `BoardModel.ts` (types) directly (`webview/plan/PlanFlow.tsx:13`).

Messages: the page sends `ready`, then the requests in `PlanRequest` (`webview/plan/bridge.ts:31`); the extension answers `{ type: 'state', board, standalone }` (`src/roadmap/RoadmapBoard.ts:124`, `:164`).

## Who calls in

- `src/extension.ts:298`: registers the commands, gives `TeamHub` the `roadmap_status` text (`:299`), registers the board (`:301`), attaches the Plan tab (`:396`), feeds the Dashboard (`:405`), and refreshes the board when chats change (`:709`).
- `src/chat/RelayChatSessions.ts`: binds a new chat to a spec (`:742`), notes the commit the turn started from (`:901`), writes the receipt at turn end (`writeReceipt` `:947`), and reports the running specs (`activeSpecs` `:1254`). The bound spec is `StoredChat.spec` (`src/chat/RelayChatStore.ts:55`); a queued task carries one too (`src/team/TaskQueue.ts:24`).
- `src/team/Handoffs.ts:337`: the `/roadmap` route behind the `roadmap_status` tool (`resources/handoff-mcp.js:642`). Read-only, so read-only agents may call it.
- `src/team/KnowledgeResolver.ts:336`: `recallReceipts` adds up to three receipt lines (`MAX_RECALL`, `:64`) whose files overlap the task's to the knowledge brief.
- `src/workflows/SpecSignoff.ts`: stamps `agreed-hash` using `specBodyHash` and reuses `outsideRelayReason` for its writes (`resolveSpecPath` `:91`, `stampAgreedHash` `:133`, `signOffSpecFile` `:152`).
- `src/team/TeamPanel.ts:113`: the Dashboard's Run slice and Plan milestone buttons.

## `package.json` pieces

Commands `relay.roadmap.runSlice` (`package.json:386`), `relay.roadmap.planMilestone` (`:392`), `relay.openRoadmap` (`:410`). `relay.roadmap.tickSlice` is registered in code only: it is the target of the Mark slice done link and the board's tick. The custom editor (`package.json:876`) matches `**/.relay/roadmap.md` and `**/.relay/milestones/*/roadmap.md` with `priority: option`, so the text editor stays the default.

## Flow: running a slice

1. `relay.roadmap.runSlice` loads the roadmap, picks a slice (the QuickPick lists only unblocked slices that are not done or building), and warns when dependencies are open (`src/roadmap/RoadmapCommands.ts:67`).
2. A `draft` or `drifted` spec stops at a modal: Sign off & build (stamps the hash in place), Run rival sign-off first (opens a chat asking Lead for `signoff_spec`, builds nothing), or cancel (`:72`). Each choice is a `spec.signoff` journal event.
3. `bindSpecToNextChat` is set, then a chat is opened with Lead and a kickoff prompt naming the spec path (`:99`-`:106`).
4. The chat's first turn takes the binding (`src/chat/RelayChatSessions.ts:742`). While a turn runs the slice reads `building`.
5. At the end of every turn that changed files or left ledger items, a receipt is written and shown with Open receipt and, when the receipt is verified and the line is not ticked, Mark slice done (`:947`-`:966`).
6. The user's click runs `relay.roadmap.tickSlice`, which ticks the line. Nothing else ever ticks one.

## Tests

Unit only: `src/test/roadmap.test.ts:90` (parsers, hash, receipts, status and rollup, the `.relay/` read guard, milestone ids, ticking, recall) and `src/test/cockpitTheater.test.ts:179` (board model, flow graph, Dashboard summary, the page's CSP). Both are in the `unit` list (`.vscode-test.mjs:52`). Run one suite with `npx vscode-test --label unit --grep "Roadmap"` after `npm run compile && npm run compile-tests`. The commands, the watcher and the React page have no automated test: say so and name what the user should look at in the dev window.
