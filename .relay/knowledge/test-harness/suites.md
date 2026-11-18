---
verified: 2026-11-18
---

# Test suites

Read 2026-11-18 on top of `fa5add6` (v0.4.0, plus the v0.5 working tree). `.vscode-test.mjs` defines 14 labels. All of them:

- get a fresh temporary Relay folder as `RELAY_HOME` for the run (`.vscode-test.mjs:8`), so tests never touch `~/.relay`;
- run in the VS Code installed at `/Applications/Visual Studio Code.app` (`.vscode-test.mjs:59`): macOS path, hardcoded, because downloaded builds (1.143+) no longer ship the binary the test runner expects;
- keep VS Code user data in `<repo>/.vscode-test/user-data`, which PERSISTS between runs (tests use time-based chat ids for that reason).

## Cost and what each needs

| Label                                                            | Files / tests                    | Runs                                          | Cost                                                                    |
| ---------------------------------------------------------------- | -------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------- |
| `unit`                                                           | 40 files (`.vscode-test.mjs:16`) | `npm test` (after compile + lint)             | offline                                                                 |
| `e2e`                                                            | 2 files (`.vscode-test.mjs:71`)  | `npm run test:e2e` (about 30 s)               | offline, fake agents                                                    |
| `ui`                                                             | 2 files (`.vscode-test.mjs:87`)  | `npm run test:ui`                             | offline, opens a window                                                 |
| `ui-side`, `ui-agents`, `ui-sessions`, `ui-subagents`, `ui-team` | 1 file each                      | `UI_LABEL=<label> npm run test:ui`            | offline, opens a window                                                 |
| `ui-teamwork`                                                    | 1 file (`teamwork.ui.test.ts`)   | `UI_LABEL=ui-teamwork npm run test:ui`        | offline, a few minutes                                                  |
| `ui-codex`                                                       | generated from scenarios JSON    | `npm run test:codex`                          | offline, long                                                           |
| `ui-claude`                                                      | generated matrix                 | `npm run test:claude`                         | offline, long                                                           |
| `ui-models`                                                      | 1 file (`models.ui.test.ts`)     | `UI_LABEL=ui-models npm run test:ui`          | starts REAL Claude Code and Antigravity (needs logins), sends no prompt |
| `claude-live`, `codex-live`                                      | 1 file each                      | `npm run test:claude-live`, `test:codex-live` | REAL runners, spends subscription quota. User's yes only.               |

Run times other than e2e are not recorded anywhere: measure and note them here when you run a suite.

## Guards that keep tests off real runners

- `RELAY_TEST_NO_BUILTINS=1` stops the default team (real Claude and Antigravity agents) being installed into the test's Relay folder (`src/config/Builtins.ts:81`).
- `RELAY_E2E_NODE` set: `sendPrompt` throws unless the runner's args mention `test-fixtures` (`src/core/SessionManager.ts:744`). It also auto-confirms the delete dialog in adoption (`src/team/AdoptProposals.ts:133`).

**Probable bug, not verified by running:** `claude-live` and `codex-live` also set `RELAY_E2E_NODE` (`.vscode-test.mjs:276`, `:297`), so the guard above should refuse their first prompt. Check before relying on the live suites.

## CI

`.github/workflows/ci.yml` runs `npm test` and `npx vsce package` on macOS, Ubuntu and Windows. It runs no e2e, UI or live suite. Uncertain whether CI passes at all: `.vscode-test.mjs:10` and `:59` call `/bin/zsh` and the macOS VS Code path unconditionally, which do not exist on the Linux and Windows runners.

`npm run release` runs only type-check, lint and `npm test`; the UI suites are left to be run by hand before a big release (`scripts/release.mjs:10`).

## Filtering

- `npx vscode-test --label unit --grep "<name>"` after `npm run compile && npm run compile-tests`.
- UI suites: `UI_GREP="<name>"` filters, `UI_SHOTS=0` skips screenshots, `UI_TIMEOUT` (default 600 s) bounds the run.

## Sources

- `.vscode-test.mjs`, `src/config/Builtins.ts`, `src/core/SessionManager.ts`, `src/team/AdoptProposals.ts`, `.github/workflows/ci.yml`, `scripts/release.mjs`: read 2026-11-18 on top of `fa5add6` (v0.4.0).
