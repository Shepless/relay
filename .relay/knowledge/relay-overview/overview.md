# Relay: project overview

Relay is a VS Code extension (TypeScript, about 21k lines in `src/`) that runs a team of AI agents in VS Code Chat. An agent is a Markdown file (`*.agent.md`); runners (Claude Code, Antigravity, Codex) are child processes spoken to over the Agent Client Protocol (ACP); agents hand work to each other through a small MCP server Relay gives every session. Read 2026-11-17 at v0.3.0 (`bf8df74`).

**This repo is Relay's own source, and the team working on it runs on an installed Relay.** Keep three copies apart:

| Copy                                              | Relay folder                  | Used for                                           |
| ------------------------------------------------- | ----------------------------- | -------------------------------------------------- |
| Installed `.vsix`                                 | `~/.relay`                    | The team doing the work. Never modified by agents. |
| From source (dev window, `scripts/dev-window.sh`) | `~/.relay-dev` (`RELAY_HOME`) | The user tries a change by hand.                   |
| Under test (`.vscode-test.mjs:8`)                 | a fresh temp folder per run   | Automated tests.                                   |

## Map of `src/`

- `extension.ts`: activation wires everything, in order (`src/extension.ts:105`); returns `RelayExtensionApi` used by tests.
- `core/`: runner processes and ACP. `AgentManager` spawns (`src/core/AgentManager.ts:78`), `ConnectionManager` connects (`src/core/ConnectionManager.ts:29`), `SessionManager` owns session lifecycle and the first-prompt injection of rules, instructions and knowledge (`src/core/SessionManager.ts:107`). Also usage and rate-limit readers and `UpdateCheck`.
- `handlers/`: client side of ACP: file I/O, permission requests, session updates, terminals.
- `chat/`: the chat surface: `@relay` participant, the "Relay" chat session type, chat storage, turn routing, native edits, skills, model picker. Uses VS Code proposed APIs (see the Chat surface knowledge folder).
- `changes/`: pending file changes with Keep/Undo (`ChangeTracker`), git snapshots of the working tree, the Pending Changes view.
- `team/`: agent definitions and editor, `TeamHub` (hand-offs, `src/team/Handoffs.ts:58`), worktrees for parallel hand-offs, house rules, knowledge and its health checks, proposals and the review inbox, project adoption, quota routing, task queue, the side panels.
- `workflows/`: Markdown workflows with stages and gates, and their runner (`src/workflows/WorkflowRunner.ts:131`).
- `config/`: `relay.agents` setting merged with agent files (`src/config/AgentConfig.ts:62`), first-run defaults (`src/config/Builtins.ts:15`), runner kinds, ACP registry.
- `remotes/` (SSH servers and `remote_run`), `reports/` (`write_report`), `commands/`, `ui/`, `utils/` (`RelayHome`, `Logger`, `FrontMatter`), `protocol/` (tool-name constants), `proposed/` (vendored VS Code proposed typings), `test/`.
- `resources/handoff-mcp.js`: the stdio MCP server each session gets (`handoff`, `handoff_parallel`, `ask_user`, `write_report`, `remote_run`, `propose_*`, `mark_verified`). Plain JS, outside tsc, ESLint and webpack.

## One turn, briefly

1. The chat request reaches `sessionHandler` (`src/chat/RelayChatSessions.ts:617`), which picks the agent instance, model route and ACP session, then calls `runTurn` (`src/chat/RelayChatParticipant.ts:180`).
2. `SessionManager.sendPrompt` (`src/core/SessionManager.ts:676`) prepends `<house-rules>`, `<agent-instructions>` and `<agent-knowledge>` on a session's FIRST prompt only.
3. Runner updates arrive through `AgentClientImpl` -> `SessionUpdateHandler` -> `renderUpdate` (`src/chat/RelayChatParticipant.ts:309`).
4. Permissions: `PermissionHandler` -> `TurnRouter` (`src/chat/TurnRouter.ts:160`). Read-only agents are refused before any auto-approve.
5. Edits become native Keep/Undo where VS Code allows, otherwise diff cards backed by `ChangeTracker`.
6. A `handoff` tool call POSTs to `TeamHub` on 127.0.0.1 (`src/team/Handoffs.ts:188`), which runs the other agent's turn in a collapsible block and returns its report. Parallel writable hand-offs each get a git worktree (`src/team/Worktrees.ts:32`).

## Where data lives

- Shared folder: `relayDir()` (`src/utils/RelayHome.ts:10`) is `$RELAY_HOME` or `~/.relay`: `agents/`, `workflows/`, `knowledge/`, `skills/`, `rules.md`, `remotes.json`, `worktrees/`.
- Project folder `<project>/.relay/`: the same, plus `reports/`. Project wins over shared on equal names; agents and workflows can `extends:` a shared one.
- Shipped defaults: `resources/team-defaults/*.agent.md` (8 agents) and `resources/workflows/*.md` (5). Copied into the shared folder once, only while that folder has none (`src/config/Builtins.ts:24`); after that they are the user's. So a change to a default reaches new users only.
- Chats, pending changes and the review inbox live in VS Code extension storage, not in `.relay/`.

## Build, test, release

| Command                                        | What it does                                                               |
| ---------------------------------------------- | -------------------------------------------------------------------------- |
| `npm run compile`                              | webpack: `src/extension.ts` -> `dist/extension.js`                         |
| `npm run lint`                                 | `eslint src --max-warnings 0` (warnings fail)                              |
| `npm test`                                     | compile tests + compile + lint, then the unit suite (126 tests, offline)   |
| `npm run test:e2e`                             | handler-level tests against fake agents (55 tests, about 23 s, offline)    |
| `npm run test:ui`, `test:codex`, `test:claude` | real VS Code windows with fake agents; macOS only; minutes                 |
| `npm run test:claude-live`, `test:codex-live`  | REAL runners: spends the user's subscription. Needs the user's yes.        |
| `npm run setup`                                | builds and installs the `.vsix`, patches `~/.vscode/argv.json`. User only. |
| `npm run release`                              | checks, version bump, tag, push, GitHub release, local install. User only. |

CI (`.github/workflows/ci.yml`) runs only `npm test` and packaging. Tests use the VS Code installed at `/Applications/Visual Studio Code.app` (hardcoded in `.vscode-test.mjs`). Details are in the Test harness knowledge folder.

## Traps

- Front matter is one `key: value` per line with `[a, b]` lists, not YAML (`src/utils/FrontMatter.ts:8`).
- Instructions, rules and knowledge reach a session on its first prompt only: editing an agent file changes `model` and `effort` live, nothing else, until a new session.
- Layer order differs: agents and workflows are `[shared, project]` with last winning (`src/team/AgentDefinitions.ts:87`); knowledge is `[project, shared]` with first winning (`src/team/Knowledge.ts:59`).
- A new project agent is added automatically to the `handoffs` of every agent that has any (`src/team/AgentDefinitions.ts:229`).
- Reports, the agent editor and proposals use only the first workspace folder.
- Permissions have three mechanisms: the chat's Permissions picker, the runner's own `mode` option, and the `relay.autoApprovePermissions` setting (`src/handlers/PermissionHandler.ts:38`).
- The extension loads only when `shepless.relay` is in `enable-proposed-api` (argv.json or a launch flag).
- `CHANGELOG.md` stops at 0.2.0: release notes come from `git log` (`scripts/release.mjs:62`).

## Conventions

Strict TypeScript, es2022, commonjs. Doc comments state behaviour and the reason. Parsers return `T | string` or `{..., errors}` instead of throwing; MCP tool handlers return `{ ok, report }`. Unawaited promises are `void`ed with a `.catch`. Commits: Conventional Commits with a scope (`team`, `chat`, `workflows`, `tests`, `ui`, `release`, ...).
