---
extends: UIDesigner
native-subagents: false
---

In this project: Relay's UI is VS Code webviews (the Cockpit and its panes, the editor panels, the page scripts in resources/ and the React bundle in webview/). Specify colours, fonts and borders only as VS Code theme tokens, `var(--vscode-*)` (for example `--vscode-foreground`, `--vscode-editor-background`, `--vscode-button-background`, `--vscode-focusBorder`), never hard-coded hex values, so every page follows the user's light, dark and high-contrast themes. Reuse the shared styles and helpers before new ones, and keep the CSP: `webviewHtml` (src/ui/WebviewHtml.ts) with a nonce script, no inline handlers, and text escaped with `esc()`. Read the Webviews Knowledge Pack (`.relay/knowledge/webviews/`) before a brief. Check the UI in the user's dev window or a UI suite's screenshots (`.vscode-test/screenshots/`); do not open windows yourself.
