---
verified: 2026-11-18
---

# The fakes in `test-fixtures/`

Read 2026-11-18 on top of `fa5add6` (v0.4.0, plus the v0.5 working tree).

## `fake-agent.mjs`: a scripted ACP agent

Modelled on Claude's ACP adapter. Supports load, resume, list (two canned CLI sessions), fork (off with `--no-fork`), `--label`, config options (`fake-fast` / `fake-smart`, effort, mode), slash commands, rate-limit notifications, and the team MCP tools.

A test picks behaviour by the TEXT of the prompt, matched in `FakeAgent.prompt` (`test-fixtures/fake-agent.mjs:205`). It usually looks at the last paragraph only, because Relay prepends rules, instructions and knowledge (`:209`). Examples: `what did I attach` (`:219`), workflow stage prompts (`:240`), `<steering-note>` follow-up turns (`:263`), `Side question:` (`:279`), `plan and exit` (`:320`), `rules?` (`:366`), `folders?` (`:378`), `progress first` (`:403`), `magic number?` (`:421`), `propose an expert <NAME>` (`:430`), `adopt it` (`:480`), `remote: <cmd>` (`:524`), `report it` (`:552`), `refresh knowledge <AREA>` (`:582`), `note: <text>` (`:619`), `consult <Agent>: <question>` (`:645`), `ask me: <Q?> A | B` (`:675`), `in parallel: A: t1 | B: t2` (`:715`), `hand off and leave: <A>: <task>` (`:758`), `hand off to <A>: <task>` (`:780`), `what do you know` (`:813`), `hit the limit` (`:829`, fails on `fake-smart`, works on `fake-fast`), `hang` (`:843`), `think slowly` (`:847`), `where are you` (`:864`), `/usage` (`:874`), `delegate` (`:924`, runner-own subagents), `late-edit <file>` (`:1042`), `shell-edit <file>` (`:1067`); a prompt naming an existing file does a normal edit with a permission request (`:1023`).

**Adding a scenario:** add a branch in `FakeAgent.prompt` ABOVE the file-edit fallback (`test-fixtures/fake-agent.mjs:1023`), matching on `text.split('\n\n').pop()`.

## `fake-codex.mjs` + `codex-scenarios.json`: Codex-style edit turns

Replays the Codex adapter's edit shapes: diffs with no locations, writes before / during / after the tool call or at the permission, growing patches, shell edits without diffs, files outside the workspace. It records the final file contents so a test can prove Relay never overwrote the agent's result.

Selected with the prompt `codex-scenario <name> <dir> <result-file>` (`test-fixtures/fake-codex.mjs:73`).

**Adding a scenario:** add an entry under `scenarios` or `followUps` in `codex-scenarios.json`. Both the e2e and UI Codex suites iterate the JSON, so it becomes tests with no TypeScript change (e2e runs each in 4 modes).

## `fake-lm/`: a dummy language model

A second development extension registering vendor `relay-test`, so the real Chat view accepts requests in a clean profile that is not signed in to Copilot. Loaded by `ui`, `ui-codex`, `ui-claude` and the live labels.

## `bin/ssh`: a fake ssh

Drops the options and host and runs the command locally. Used through the `relay.remotes.sshPath` setting to test `remote_run` (`src/test/teamwork.ui.test.ts:257`).

## Sources

- `test-fixtures/fake-agent.mjs`, `test-fixtures/fake-codex.mjs`, `test-fixtures/codex-scenarios.json`, `src/test/teamwork.ui.test.ts`: read 2026-11-18 on top of `fa5add6` (v0.4.0).
