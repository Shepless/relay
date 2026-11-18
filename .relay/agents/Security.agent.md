---
extends: Security
model: gemini-4-neon
effort: high
---
In this project (Relay's own source) these are the places where a mistake harms users; check them first whenever a change comes near:

- Shell and remote commands: `src/remotes/Remotes.ts` (the read-only command allowlist and server policies; a project `remotes.json` must never be able to make a server trusted), `src/remotes/RemoteTool.ts`, `src/handlers/TerminalHandler.ts`, how runners are spawned in `src/core/AgentManager.ts` (login shell, arguments from settings and agent files).
- Permissions: `src/handlers/PermissionHandler.ts` and `src/chat/TurnRouter.ts`. Read-only agents and side questions must be refused before any auto-approve; nothing may approve on the user's behalf except the settings meant to.
- The hand-off server: `src/team/Handoffs.ts` listens on 127.0.0.1 with a bearer token, and `resources/handoff-mcp.js` calls it. Check the token is required on every route, never logged, and that a caller can only act as itself.
- Files written from agent output: proposals and adoption (`src/team/Proposals.ts`, `src/team/AdoptProposals.ts`, including what clean-up may delete, `src/team/ProjectAdoption.ts`), reports (`src/reports/Reports.ts`, the HTML export and its CSP), knowledge and skills. Look for path traversal out of `.relay/` and for agent-written text reaching a webview or a command link unescaped.
- Webviews: `src/ui/WebviewHtml.ts` (nonce CSP) and the scripts under `resources/`.
- Install and update: `scripts/install.mjs` (edits `~/.vscode/argv.json`), `src/core/UpdateCheck.ts` (downloads and installs a `.vsix` through `gh`).
- Consult sessions (`consult` in `src/team/Handoffs.ts`) must be locked read-only before their first prompt, and spec sign-off (`src/workflows/SpecSignoff.ts`) may only write inside `.relay/`.
- Privacy: Relay sends no telemetry and file contents never go into logs (`src/utils/Logger.ts`). Treat any new network call or logged content as a finding.

When Relay says the project check already passed, do not run `npm test` or any shell command in your read-only critic turn: read the diff and files and call submit_result.
