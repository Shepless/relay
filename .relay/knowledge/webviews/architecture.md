---
verified: 2026-11-18
---

# Webviews: pages, hosts and message flow

Read 2026-11-18 on the working tree above v0.4.0 (`fa5add6`). The Cockpit, Run Theater, Roadmap Board and `webview/` were not committed yet at that read, so line numbers in those files are the first to move.

## Three layers

1. **Host** (TypeScript in `src/`): creates the view or panel, answers the page's messages by running commands, posts state.
2. **Page HTML**: always from `webviewHtml` (`src/ui/WebviewHtml.ts:10`). It writes the CSP (`:27`), codicons and `resources/common/base.css`, the page's styles, the body, then `resources/common/webview.js` before the page's own scripts (`:36`). Paths are under `resources/`.
3. **Page script**: plain JavaScript in `resources/` (an IIFE drawing with template strings into `innerHTML`), or for the Plan diagram a React bundle built from `webview/plan`.

`resources/common/webview.js` gives every page `window.RelayUI` (`:162`): `esc` (`:6`), `icon` (`:20`), `MARK` and `syncMarks` (`:24`, `:32`), `elapsed` (`:49`), `askUntil` (`:66`), `getApi` (`:82`), `pane` (`:98`). It also reports page errors to the host as `pageError` (`:136`).

## The pages

| Page                                     | Host                                                                 | Kind                                                                                                                                                           | Page script                                                      |
| ---------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Cockpit (`relay-team`)                   | `src/team/CockpitPanel.ts:106`, registered at `src/extension.ts:411` | webview view in the secondary sidebar (`package.json:266`); `popOut()` opens the same page as an editor panel `relay.cockpit` (`src/team/CockpitPanel.ts:168`) | `resources/cockpit/cockpit.js` plus one script per pane          |
| Launcher (`relay-launcher`)              | `src/team/Launcher.ts:11`                                            | placeholder view behind the activity bar icon; static HTML, no script, not built by `webviewHtml`                                                              | none                                                             |
| Roadmap Board (`relay.roadmapBoard`)     | `src/roadmap/RoadmapBoard.ts:117`                                    | custom text editor of `.relay/roadmap.md` and milestone roadmaps, `priority: option` (`package.json:877`)                                                      | `resources/roadmap/flow.bundle.js`                               |
| Run Theater (`relay.runTheater`)         | `src/team/RunTheater.ts:58`                                          | editor panel, one at a time                                                                                                                                    | `resources/theater/theater.js`                                   |
| Agent editor (`relay.agentEditor`)       | `src/team/AgentEditor.ts:99`                                         | editor panel per agent file                                                                                                                                    | `resources/agents/editor.js`                                     |
| Workflow editor (`relay.workflowEditor`) | `src/workflows/WorkflowEditor.ts:88`                                 | editor panel per workflow file                                                                                                                                 | `resources/workflow-editor/editor.js`                            |
| Report viewer (`relay.report`)           | `src/reports/Reports.ts:86`                                          | editor panel per report                                                                                                                                        | `resources/vendor/mermaid.min.js`, `resources/reports/viewer.js` |
| Side question (`relay.sideQuestion`)     | `src/chat/SideQuestion.ts:99`                                        | editor panel beside the chat (see also the Chat surface pack)                                                                                                  | `resources/side/side.js`                                         |

Every host sets `enableScripts: true` and `localResourceRoots: [<extension>/resources]`. Every editor panel, the Cockpit view and the board editor use `retainContextWhenHidden`.

## The ready / state protocol

- The host attaches `onDidReceiveMessage` first and sets `webview.html` last, so the page's first message is never missed (comment at `src/team/TeamPanel.ts:120`, same in each panel).
- The page posts `{ type: 'ready' }` and repeats it every second until it has state (`askUntil`, `resources/common/webview.js:66`). The host answers with one `{ type: 'state', ... }` message holding everything the page draws; the page redraws from scratch.
- Clicks are delegated: one listener on the root reads `data-act` and the element's `data-*` values and posts `{ type: <act>, ... }` (`resources/team/changes.js:104`). The host maps each type to a command (`src/changes/ChangesView.ts:92`).
- View state that must survive a rebuilt page (collapsed sections, a filter) goes through `getState` / `setState` (`resources/knowledge/knowledge.js:13`, `resources/team/sessions.js:21`).

Posting policy differs per panel:

| Panel                                                                                                                                | When it posts                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Team (`src/team/TeamPanel.ts:133`), Knowledge (`src/team/KnowledgePanel.ts:105`)                                                     | throttled to 300 ms, not while hidden, not when the JSON equals the last one sent; `force` on `ready` and on becoming visible |
| Changes (`src/changes/ChangesView.ts:142`)                                                                                           | throttled to 150 ms, not while hidden                                                                                         |
| Plan (`src/roadmap/RoadmapBoard.ts:162`)                                                                                             | not while hidden unless the page asked                                                                                        |
| Tasks (`src/team/TasksPanel.ts:55`), Sessions (`src/team/SessionsPanel.ts:112`), Subscriptions (`src/team/SubscriptionsPanel.ts:64`) | on every change, hidden or not                                                                                                |
| Run Theater (`src/team/RunTheater.ts:125`)                                                                                           | at most every 150 ms while live (`:105`)                                                                                      |

## The Cockpit

One document holds every tab, so a tab switch only toggles `hidden` (no reload, scroll kept). Eight tabs (`COCKPIT_TABS`, `src/team/CockpitPanel.ts:9`) are drawn by seven pane scripts (`TAB_PANE`, `:16`).

| Tab key (shown as)  | Pane        | Panel                                             | live | Root element                                |
| ------------------- | ----------- | ------------------------------------------------- | ---- | ------------------------------------------- |
| `work` (Dashboard)  | `team`      | `TeamPanel`                                       | yes  | `#team-root`                                |
| `inbox`             | `team`      | `TeamPanel`                                       | yes  | `#inbox-root` (`resources/team/team.js:13`) |
| `changes`           | `changes`   | `ChangesPanel` (`src/changes/ChangesView.ts:50`)  | yes  | `#changes-root`                             |
| `plan`              | `plan`      | `RoadmapPane` (`src/roadmap/RoadmapBoard.ts:142`) | no   | `#plan-root`                                |
| `packs` (Knowledge) | `knowledge` | `KnowledgePanel`                                  | no   | `#knowledge-root`                           |
| `tasks`             | `tasks`     | `TasksPanel`                                      | yes  | `#tasks-root`, after the add-a-task form    |
| `history`           | `sessions`  | `SessionsPanel`                                   | no   | `#sessions-root`                            |
| `quota`             | `subs`      | `SubscriptionsPanel`                              | no   | `#subs-root`                                |

How it works:

- **Panels run unchanged.** Each was written as a `WebviewViewProvider` for a view of its own. `attach` (`src/team/CockpitPanel.ts:129`) calls its `resolveWebviewView` with a `PaneView` (`:56`), a stand-in whose `postMessage` tags the message with `pane: <name>` and broadcasts it to every Cockpit page (`:71`). The `html` and `options` the panel sets are ignored (`:67`).
- **Page side.** `RelayUI.pane(name)` (`resources/common/webview.js:98`) checks `<body data-cockpit>`: if present the script draws into `#<name>-root`, tags what it posts, hears only messages tagged with its name, and keeps its own slice of the page state. Without it the script owns the whole page and `#root`.
- **Routing.** `route` (`src/team/CockpitPanel.ts:207`) handles the Cockpit's own types first (`cockpit.tab`, `openTab`, `cockpit.ready`, `pageError`, `cockpit.popOut`, `cockpit.theater`), then strips `pane` and fires the rest on that pane's stand-in.
- **Visibility.** `syncVisibility` (`:235`): a `live` pane is visible whenever any Cockpit page is on screen; the others only while their tab is shown. A `ready` from a pane that is not live and not visible is dropped (`:230`), because some panels start work on `ready` (Quota reads usage, `src/team/SubscriptionsPanel.ts:40`). Showing the tab makes the pane visible, which makes its panel post.
- **Tab state** lives in the host (`selectTab`, `:142`): it broadcasts `cockpit.tab`, sets the context key `relay.cockpitTab` (used by the `view/title` buttons, `package.json:679`) and fires `onDidChangeTab`.
- **Badges.** Tab count badges are computed in the page by `resources/cockpit/cockpit.js` from each pane's `state` message (`resources/cockpit/cockpit.js:94`). The sidebar view's own badge is the Changes pane's (`src/team/CockpitPanel.ts:193`).
- **Two hosts.** The sidebar view and the popped-out panel are both in `hosts`; they share the tab and every pane's state. `isVisible()` counts only the sidebar (`:137`).
- **Old view ids.** `relay-changes.focus`, `relay-tasks.focus`, `relay-knowledge.focus`, `relay-history.focus` and `relay-subscriptions.focus` are registered as commands that open the matching tab (`LEGACY_FOCUS_TABS`, `:21`; `src/extension.ts:534`). `relay.cockpit.openTab` also takes the shown names `dashboard` and `knowledge` (`TAB_ALIASES`, `:30`).

Wiring order in activation: Cockpit `src/extension.ts:409`, then `attach` for team `:414`, plan `:415`, knowledge `:420`, subs `:466`, sessions `:727`, tasks `:750`, changes `:772`.

## The Plan diagram bundle

- Source: `webview/plan/*.tsx` (React 19, `@xyflow/react`). Entry `webview/plan/index.tsx:11` takes `RelayUI.pane('plan')`; `webview/plan/bridge.ts:43` keeps the last state for `useSyncExternalStore`.
- Built by the second webpack config (`webpack.config.js:44`) into `resources/roadmap/flow.bundle.js`, which is git-ignored (`.gitignore:11`). `npm run compile` and `npm run watch` build it; `webview/**` itself does not ship (`.vscodeignore:21`).
- Layout is computed by `src/roadmap/FlowGraph.ts`, shared by value with the bundle (`webview/plan/PlanFlow.tsx:13`) and unit tested without a DOM.
- One bundle serves two pages: the board editor (`standalone: true`, `src/roadmap/RoadmapBoard.ts:124`) and the Cockpit's Plan tab (`:164`). Both send requests to `onBoardMessage` (`:26`), which opens paths only inside `.relay/`.

## Tests

- Unit, `src/test/cockpitTheater.test.ts` (in the `unit` list, `.vscode-test.mjs:55`): tab state machine `:300`; Cockpit routing with a fake webview `:321`; CSP, no inline handlers, script syntax and the bundle `:378`; `package.json` views `:414`; registered commands `:429`.
- UI suites that open real windows and take screenshots (they cannot read a page's DOM): `ui-team` (`.vscode-test.mjs:196`, Cockpit tabs at `src/test/team.ui.test.ts:139`), `ui-agents` (`:124`), `ui-side` (`:106`), `ui-teamwork` (`:142`, includes the report viewer). See the Test harness pack before running any of them.
