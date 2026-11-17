# The fakes in `test-fixtures/`

Read 2026-11-17 at v0.3.0.

## `fake-agent.mjs`: a scripted ACP agent

Modelled on Claude's ACP adapter. Supports load, resume, list (two canned CLI sessions), fork (off with `--no-fork`), `--label`, config options (`fake-fast` / `fake-smart`, effort, mode), slash commands, rate-limit notifications, and the team MCP tools.

A test picks behaviour by the TEXT of the prompt, matched in `FakeAgent.prompt` (`test-fixtures/fake-agent.mjs:99`). It usually looks at the last paragraph only, because Relay prepends rules, instructions and knowledge (`:101`). Examples: `hand off to <A>: <task>`, `in parallel: A: t1 | B: t2`, `ask me: <Q?> A | B`, `propose an expert <NAME>`, `adopt it`, `remote: <cmd>`, `report it`, `note: <text>`, `hit the limit` (fails on `fake-smart`, works on `fake-fast`), `hang`, `think slowly`, `progress first`, `delegate` (runner-own subagents), `late-edit <file>`, `shell-edit <file>`; a prompt naming an existing file does a normal edit with a permission request.

**Adding a scenario:** add a branch in `FakeAgent.prompt` ABOVE the file-edit fallback (`:361`), matching on `text.split('\n\n').pop()`.

## `fake-codex.mjs` + `codex-scenarios.json`: Codex-style edit turns

Replays the Codex adapter's edit shapes: diffs with no locations, writes before / during / after the tool call or at the permission, growing patches, shell edits without diffs, files outside the workspace. It records the final file contents so a test can prove Relay never overwrote the agent's result.

Selected with the prompt `codex-scenario <name> <dir> <result-file>` (`test-fixtures/fake-codex.mjs:73`).

**Adding a scenario:** add an entry under `scenarios` or `followUps` in `codex-scenarios.json`. Both the e2e and UI Codex suites iterate the JSON, so it becomes tests with no TypeScript change (e2e runs each in 4 modes).

## `fake-lm/`: a dummy language model

A second development extension registering vendor `relay-test`, so the real Chat view accepts requests in a clean profile that is not signed in to Copilot. Loaded by `ui`, `ui-codex`, `ui-claude` and the live labels.

## `bin/ssh`: a fake ssh

Drops the options and host and runs the command locally. Used through the `relay.remotes.sshPath` setting to test `remote_run` (`src/test/teamwork.ui.test.ts:257`).
