---
verified: 2026-11-18
---
# Webview traps

Read 2026-11-18 on the working tree above v0.4.0 (`fa5add6`). Items marked *by reading* were derived from the code and not reproduced in a window.

## Cockpit

- **`<body data-cockpit>` is a string replace.** `cockpitHtml` ends with `.replace('<body>', '<body data-cockpit>')` (`src/team/CockpitPanel.ts:293`), which depends on `webviewHtml` writing exactly `<body>` (`src/ui/WebviewHtml.ts:34`). If that tag changes, every pane script thinks it is standalone, posts untagged messages, and `route` drops them (`:222`): a blank Cockpit with nothing logged. The unit test asserts the attribute (`src/test/cockpitTheater.test.ts:333`). The comment at `:274` says `cockpit.js` marks the body; it does not.
- **A panel's own HTML is ignored in the Cockpit** (`PaneView`, `:67`). The `html()` methods and `webview.options` in `TeamPanel`, `TasksPanel`, `SessionsPanel`, `SubscriptionsPanel`, `KnowledgePanel` and `ChangesPanel` only apply to a view of their own, and `package.json` no longer declares those views (only `relay-team` and `relay-launcher`, `package.json:257`). Markup or a stylesheet added there never reaches the user: add it in `cockpitHtml`.
- **`TEAM_VIEW_ID` (`relay-team`) is the Cockpit's view**, although the constant lives in `src/team/TeamPanel.ts:14`. `TeamPanel` is the `team` pane.
- **One document, global names.** All pane stylesheets and ids share the page. The Tasks form uses the ids `add`, `text`, `agent`, `workflow` (`src/team/TasksPanel.ts:11`), and `resources/team/sessions.css` uses the generic prefix `row-`. A new pane can collide with either.
- **Reserved message types.** `cockpit.tab`, `openTab`, `cockpit.ready`, `pageError`, `cockpit.popOut` and `cockpit.theater` are taken by the Cockpit before pane routing (`src/team/CockpitPanel.ts:210`): a pane's panel never sees them, tagged or not.
- **Badges depend on state field names.** `cockpit.js` reads `work.running`, `review`, `groups[].files`, `tasks[].status`, `packs[].staleCount`, `uncoveredModules` and `board.building` out of the panes' `state` messages (`resources/cockpit/cockpit.js:94`). Renaming one in a panel silently zeroes a badge; the unit test only syntax-checks this file.
- **A hidden, not-live pane re-asks every second.** Its `ready` is dropped until its tab is first shown (`src/team/CockpitPanel.ts:230`), so `askUntil` keeps posting. That is intended; do not log in `route`, and do not "fix" it by answering, or Quota starts its usage probes at startup.
- **Sidebar and popped-out panel are one Cockpit.** Picking a tab in one switches the other (`broadcast`, `:147`). `relay.toggleTeam` looks at the sidebar only (`:137`, `toggleTeamAction` `:39`).
- **`cockpit.js` still handles `data-ck-popout`** (`resources/cockpit/cockpit.js:43`) but no such button is drawn: Pop out is in the view's title bar (`package.json:679`), and the test forbids the button in the page (`src/test/cockpitTheater.test.ts:382`).

## Errors and the VS Code API

- **Page errors are not logged everywhere.** `webview.js` posts `pageError` for any script error. The Cockpit logs it (`src/team/CockpitPanel.ts:215`), as do the agent editor, workflow editor and report viewer. The Run Theater (`src/team/RunTheater.ts:110`) and the board editor (`src/roadmap/RoadmapBoard.ts:127`) have no case for it, so a blank Theater or board leaves no log line.
- **Four older scripts acquire the API themselves:** `resources/agents/editor.js:7`, `resources/workflow-editor/editor.js:7`, `resources/side/side.js:5`, `resources/reports/viewer.js:6`. They are not in the test's script list (`src/test/cockpitTheater.test.ts:405`), so they get no syntax check either. *By reading:* `webview.js` acquires lazily when it reports an error (`resources/common/webview.js:138`); normally the page script acquired first and that second acquire is swallowed (`:148`), but an error before the page script runs (for example `resources/vendor/mermaid.min.js` failing in the report viewer) would make `webview.js` acquire first and the page script's own `acquireVsCodeApi()` throw, leaving the page dead.
- **The side question pane sets its HTML before its listener and has no `ready` retry** (`src/chat/SideQuestion.ts:105`, `resources/side/side.js:49`). It works because `open()` posts the state itself at the end (`:115`). Do not copy that order.

## Content and CSP

- **Two pages put agent-written HTML into `innerHTML`:** the report viewer (`resources/reports/viewer.js:27`, HTML from `markdown.api.render`, `src/reports/Reports.ts:97`) and the side question pane (`resources/side/side.js:24`, HTML from `marked.parse` with no sanitiser, `src/chat/SideQuestion.ts:223`). The nonce CSP is the only thing that stops a script in it. Both pages also allow `https:` images (`src/reports/Reports.ts:118`, `src/chat/SideQuestion.ts:240`), so such content can make the page fetch a remote image. Changes here need Security.
- **Report export posts the page's HTML back** and the host writes it to a file next to the report (`src/reports/Reports.ts:105`) under its own no-script CSP (`EXPORT_CSP`, `:132`).
- **Inline styles are on for the whole Cockpit** because of the Plan diagram (`src/team/CockpitPanel.ts:276`). A `style=` attribute that works in a Cockpit pane would be refused in a page built without `inlineStyles`.

## Build and vendored files

- **`resources/roadmap/flow.bundle.js` is built, not committed** (`.gitignore:11`). After a fresh clone or an edit in `webview/plan`, the Plan tab and the board are stale or empty until `npm run compile`; the unit test fails if the file is missing (`src/test/cockpitTheater.test.ts:378`). It must still ship in the `.vsix` (it is not in `.vscodeignore`).
- **Vendored by hand, no script refreshes them:** `resources/roadmap/xyflow.css` (a copy of `@xyflow/react/dist/style.css`, `src/roadmap/RoadmapBoard.ts:50`), `resources/codicons/codicon.css` and `.ttf`, `resources/vendor/mermaid.min.js`. Bumping the npm package does not update the copy. `xyflow.css` must load before `board.css` (`PLAN_FLOW_STYLES`, `:55`; asserted in the unit test).
- **A value import of Node or `vscode` code into `webview/`** breaks the browser bundle or bloats it; see the conventions file.

## Lifetime

- **Pages are kept while hidden** (`retainContextWhenHidden` everywhere), so timers in page scripts keep running (`resources/team/team.js:788`, `resources/theater/theater.js:288`) and panels that post while hidden keep them current.
- **Editor panels are probably not restored after a window reload:** nothing registers a `WebviewPanelSerializer`. *Uncertain:* not checked against the VS Code docs or in a window during this read. The Cockpit view and the board (a custom editor) are restored by VS Code itself.
- **The Launcher toggles on becoming visible** and treats the first 5 s after start as a restore, when it only opens and never closes the right-hand bar (`src/team/Launcher.ts:24`).
