---
verified: 2026-11-18
---

# Webview conventions and invariants

Read 2026-11-18 on the working tree above v0.4.0 (`fa5add6`). Rules that the code relies on; each names where it is enforced or where it would break.

## Invariants

- **Every page goes through `webviewHtml`** (`src/ui/WebviewHtml.ts:10`). Scripts are external files with the nonce, never inline; no `on*=` attributes. Checked by `src/test/cockpitTheater.test.ts:378`. The Launcher's static placeholder is the only exception (`src/team/Launcher.ts:17`).
- **`script-src` stays nonce-only.** `inlineStyles` (styles only) is for pages that need `style=` attributes: the Cockpit and the board (React Flow transforms) and the report viewer (diagrams). `img` widens images only. Never add `'unsafe-inline'` or `'unsafe-eval'` for scripts.
- **Data never goes into the HTML string.** `title` and `body` are written as they are (`src/ui/WebviewHtml.ts:32`, `:35`): pass constants and send data in the `state` message.
- **Every value from data goes through `esc()`** before `innerHTML`, attribute values included (`resources/common/webview.js:6`; pattern in `resources/team/changes.js:25`). Numbers are coerced (`Number(x) || 0`).
- **Listener first, HTML last** in every host, and the page asks with `askUntil`. A host that skips unchanged posts must still answer `ready` with a forced post (`src/team/TeamPanel.ts:93`), or a rebuilt page stays on "Loading…".
- **One API acquire per document.** Page scripts take the VS Code API from `RelayUI.pane(name)` or `RelayUI.getApi()`, never `acquireVsCodeApi()` (`resources/common/webview.js:79`). Enforced for the scripts listed at `src/test/cockpitTheater.test.ts:405`.
- **Messages are untrusted input to the host.** Check types before use and keep file paths inside the allowed folder (`onBoardMessage` with `boardPathInRelay`, `src/roadmap/RoadmapBoard.ts:26`). Prefer running an existing `relay.*` command that validates its own arguments.
- **Page errors: only the error text, file name and line**, cut short (`resources/common/webview.js:136`). Never page content or file contents (house rule: no file contents in logs).
- **`resources/**`is outside TypeScript, ESLint and webpack.**`// @ts-check`helps in the editor only. Read a change twice and run it.`webview/` is type-checked by its webpack build (`webpack.config.js:58`) but not linted (`npm run lint`is`eslint src`).
- **The bundle must pass the CSP:** no eval source maps (`devtool: false`, `webpack.config.js:74`), no style-loader or runtime `<style>` tags; the test at `src/test/cockpitTheater.test.ts:378` greps the built file for both.
- **What `webview/` imports from `src/` by value must run in a browser.** Today that is `src/roadmap/FlowGraph.ts` only (`webview/plan/PlanFlow.tsx:13`). `src/roadmap/BoardModel.ts` imports `node:path`, so it is `import type` only (`webview/plan/bridge.ts:7`).
- **Colours come from the theme:** `--vscode-*` variables and the shared ones in `resources/common/base.css:3`. No fixed colours except as a fallback.

## Adding a Cockpit tab or pane

All of these, or the tab is blank without an error:

1. `COCKPIT_TABS`, `CockpitPaneName`, `TAB_PANE`, `TAB_LABEL` (`src/team/CockpitPanel.ts:9`, `:13`, `:16`, `:251`). The unit test pins the tab order and asks for a distinct icon per tab (`src/test/cockpitTheater.test.ts:300`).
2. In `cockpitHtml`: the stylesheet (`:273`), the script (`:275`), and a `section` with `<main id="<pane>-root">` (`:284`). Any extra markup the script looks up by id goes here too, shared with the panel as a constant (as `TASKS_FORM_HTML`, `src/team/TasksPanel.ts:11`).
3. The page script: `RelayUI.pane("<pane>")`, draw into `.root`, `askUntil`.
4. The panel: a `resolveWebviewView(view)` that uses only `webview.postMessage`, `webview.onDidReceiveMessage`, `visible`, `onDidChangeVisibility`, `onDidDispose` and `badge` (all a `PaneView` offers, `:56`).
5. `cockpit.attach('<pane>', panel, { live })` in `src/extension.ts`. Use `live: true` only when being visible starts no work and the tab badge must count while another tab is shown.
6. A counter in `resources/cockpit/cockpit.js:94` if the tab has a badge.
7. Add the script to the syntax-check list at `src/test/cockpitTheater.test.ts:405`.
8. Prefix the pane's CSS classes (existing: `chg-`, `kp-`, `sub-`, `task-`, `th-`, `pf-`, `ck-`) and keep element ids unique in the whole Cockpit document.

## Adding a standalone page

Copy the Run Theater (`src/team/RunTheater.ts:58`, `resources/theater/theater.js`): `createWebviewPanel` with scripts on and `localResourceRoots` at `resources`, listener then `webviewHtml`, `RelayUI.getApi()` and `askUntil` in the script, throttled posts. Handle `pageError` in the host by logging it (see known issues: the Theater itself does not).

## Checks before reporting

- `npm test` (builds the bundle, runs `cockpitTheater.test.ts`).
- A change in how a page looks or behaves cannot be seen by the unit suite: say so, and name the UI suite that screenshots it (`ui-team` for the Cockpit, `ui-agents`, `ui-side`, `ui-teamwork` for reports). Run it only when the task asks; it opens windows on the user's screen.
- A change to the CSP, to `innerHTML` of agent-written content, or to what a page message can make the host do: Security reviews it (Security boundaries pack, section 4).
