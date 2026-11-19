# Relay: project overview

Relay is a VS Code extension (TypeScript) that runs a team of AI agents with a chat of its own. An agent is a Markdown file (`*.agent.md`); runners (Claude Code, Antigravity, Codex) are external programs reached over the Agent Client Protocol (ACP). Relay uses no proposed VS Code API, needs no start-up flag, and sends no telemetry. The design is in `docs/design/relay-rewrite-brief.md`.

**This repo is Relay's own source.** Keep three copies apart:

| Copy                                              | Relay folder                  | Used for                                           |
| ------------------------------------------------- | ----------------------------- | -------------------------------------------------- |
| Installed `.vsix`                                 | `~/.relay`                    | The user's own work. Never modified by agents.     |
| From source (dev window, `scripts/dev-window.sh`) | `~/.relay-dev` (`RELAY_HOME`) | The user tries a change by hand.                   |
| Under test                                        | a fresh temp folder per run   | Automated tests.                                   |

## The four layers

Dependencies point downward only. A lint rule (`scripts/eslint/layerBoundaries.mjs`, tested in `src/runtime/layerBoundaries.test.ts`) refuses an import that breaks this.

| Layer | Folder | May import | What it is |
| --- | --- | --- | --- |
| Contracts | `src/shared/` | nothing else; no `vscode`, no Node modules except as types | zod schemas and types for every message that crosses a boundary |
| Runtime | `src/runtime/` | `src/shared`; never `vscode` | the headless engine; runs in the extension host, testable in plain Node |
| Host | `src/host/`, `src/extension.ts` | anything | thin VS Code wiring: starts the runtime, hosts webviews, opens diffs |
| App | `webview/app/` | `src/shared` | one React application for chat, board, run view and settings |
| MCP server | `src/mcp/` | `src/shared` | a tiny stdio program runners start per session; passes tool calls to the runtime |

## The runtime, by folder

- `store/`: one SQLite database per workspace (`node:sqlite`, WAL, forward-only migrations in `migrations.ts`). `StoreCore.move` is the only way a row's state changes: it checks the table's transition map (`transitions.ts`) and refuses, with a log line, anything not listed. `JournalStore` holds sessions, turns and items (the chat's source of truth; items upsert by id). `OrchestrationStore` holds runs, tasks, dispatches, messages, gates, checks, reviews, loops, processes and knowledge deliveries. `Consents` holds standing answers.
- `acp/`: the ACP client, split into `transport`, `protocol`, `timeline` (updates to journal items), `requests` (permission requests to question items), `turns`, `session` (the adapter) and `dialects` (one small file per runner's quirks).
- `sessions/SessionManager.ts`: opens sessions, runs one turn at a time, queues what arrives mid-turn, passes questions and answers, closes sessions.
- `processes/`: every child process is recorded before use and closed with its session; `reconcile` kills an orphan only when pid, start time and command match.
- `orchestration/`: `Orchestrator` (runs, tasks, dispatches, mail, gates; wake-on-mail), `tools.ts` (the agent tool set), `workerPreamble.ts`.
- `worktrees/`, `changes/`, `git/`: a git worktree per run; snapshots are git trees built in a scratch index; diffs are tree against tree.
- `checks/`, `review/`, `receipts/`, `slices/`: the project check run by Relay, the review loop, the one verdict function, receipts, slice runs.
- `board/`: the board model. `mcp/ToolServer.ts`: the loopback server the MCP processes post to.
- `Runtime.ts`: builds all of the above from injected dependencies and answers the typed API in `src/shared/contracts/runtimeApi.ts`.

## Modules carried over from before the rewrite

Still in their old folders, used by the host or kept with their tests for later use: `src/config/` (agent settings, built-in team), `src/team/` (agent definitions, house rules, knowledge areas, resolver, librarian, health, model routing), `src/roadmap/` (roadmap and spec parsing, receipt reading, verification), `src/workflows/ProjectCheck.ts` and `WorkflowDefinitions.ts`, `src/remotes/Remotes.ts`, `src/core/` (usage parsing). `webview/plan/` (the Plan diagram) is kept as source but is not built or shown yet.

## Where data lives

- The store: `relay.db` under the extension's workspace storage folder. It holds conversation content, so it is never copied into logs, receipts or reports.
- Logs: the Relay output channel. Ids, counts, hashes, states and paths only.
- Project files, read and written as before: `.relay/agents/`, `.relay/knowledge/`, `.relay/rules.md`, `.relay/roadmap.md`, `.relay/milestones/`, `.relay/reports/` (receipts and reports), `.relay/worktrees.json`.
- Worktrees: `~/.relay/worktrees/<project>-<hash>/<name>`. Snapshots are pinned under `refs/relay/` in the project's repository.

## Build and test

- `npm run compile`: webpack builds `dist/extension.js`, `dist/app/app.js` with `app.css`, and `dist/mcp/server.js`.
- `npm run test:runtime`: the engine's tests in plain Node, no window. They need a Node with `node:sqlite`; `scripts/runtime-test.mjs` uses VS Code's own binary as Node when the shell's Node is too old.
- `npm test`: compile, lint, the runtime tests, then the small `vscode-test` suite (`src/test/`) in an extension host.
- `npm run inspect`: a read-only summary of a workspace's store (never content).
- Standing rules for agents working here: never run `npm run release`, never write to `~/.relay` or `~/.relay-dev`, never open or reload a window, commit only when asked.
