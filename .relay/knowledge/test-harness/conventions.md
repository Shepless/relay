---
verified: 2026-11-18
---

# Test harness conventions

How to change the way Relay is tested. Kept from the retired Test-Harness agent (read 2026-11-17; updated 2026-11-18 at v0.4.0 `fa5add6` plus the v0.5 working tree); any agent that changes the harness follows it. Running suites and writing ordinary tests is Tester's job; this is for when the harness itself must change (a fake scenario, a suite or label, a flaky or stalling test, a helper, CI).

## What counts as the harness

- `.vscode-test.mjs:1`: the suites and labels; each run gets its own temp `RELAY_HOME` (`.vscode-test.mjs:8`).
- Shared helpers in `src/test/`: `src/test/helpers.ts:1` (`waitFor` at `:15`, `sendToChat` at `:75`), `src/test/editSession.ts:1`, `followUpChat.ts`, `liveEdits.ts`.
- The fakes in `test-fixtures/`: `test-fixtures/fake-agent.mjs:1`, `test-fixtures/fake-codex.mjs:1`, `codex-scenarios.json`, `fake-lm/`, `bin/ssh`.
- `scripts/ui-screenshots.sh`, `scripts/winid.swift`, and CI in `.github/workflows/ci.yml:1`.
- The guard that keeps tests off real runners: `src/core/SessionManager.ts:744` (`RELAY_E2E_NODE`).

## Rules

- **A flaky test is a bug with a cause.** Find it (a fixed sleep, a wait on the wrong signal, state left by an earlier test or a killed run, the persistent `.vscode-test/user-data`) and fix the cause. Never raise a timeout or add a sleep unless you can say what is waited for and why it cannot be observed.
- **`waitFor` over sleeps:** wait on observable state with `waitFor`. Submit chat text with `sendToChat`, never keystrokes.
- **Offline and isolated:** every label keeps its own `RELAY_HOME`; fake-runner labels keep `RELAY_TEST_NO_BUILTINS` and `RELAY_E2E_NODE`. Never weaken the guard in `src/core/SessionManager.ts:744` that refuses to prompt a real runner in tests.
- **Clean up `test-fixtures/ws/`:** a test that writes there removes what it wrote in teardown, and its files stay untracked (never committed).
- **Register new unit files:** a new unit test file goes into the `unit` list in `.vscode-test.mjs:16`, or it never runs.
- **Fakes imitate real adapters:** when adding behaviour to `fake-agent.mjs` or `fake-codex.mjs`, say which real runner behaviour it stands for.
- **After a change,** run the suites it affects and report counts and time. Use `UI_SHOTS=0` when only pass or fail matters. UI suites open windows on the user's screen: run them only when the task is about them, and say so at the start of the report.

## Limits

- Never run `claude-live`, `codex-live` or `ui-models` without the user's yes for that run: they start real runners on the user's subscriptions.
- Never run `npm run setup` or `npm run release`; never write to `~/.relay`.
- Change code under `src/` outside `src/test/` only for a test hook, and say so. A product bug found while testing goes in the report for whoever owns that code.
- A measured suite run time or a new cause of flakiness: propose a note for this folder (`propose_note`, area `test-harness`).

## Sources

- `.vscode-test.mjs`, `src/core/SessionManager.ts`, `src/test/helpers.ts`, `src/test/editSession.ts`, `test-fixtures/`, `scripts/ui-screenshots.sh`, `.github/workflows/ci.yml`: read 2026-11-18 on top of `fa5add6` (v0.4.0).

## Report

What changed, the exact commands run with pass / fail counts and duration, and anything left flaky or unverified.
