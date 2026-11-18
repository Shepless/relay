---
verified: 2026-11-18
---
# Writing a test

Read 2026-11-18 at v0.4.0 (`fa5add6`, plus the uncommitted v0.5 working tree).

## Names and wiring

- `*.test.ts`: unit. **The `unit` label lists its files by name (`.vscode-test.mjs:16`): add `out/test/<name>.test.js` there or the new file never runs.**
- `*.e2e.test.ts`: drives `RelayExtensionApi` handlers directly with stream stubs.
- `*.ui.test.ts`: drives the real workbench; each belongs to a `ui-*` label.
- `*.live.test.ts`: real runners, opt-in.
- Mocha TDD (`suite`, `test`, `suiteSetup`, ...), Node `assert`. Use `function () { this.timeout(...) }` for timeouts. Sources compile with `npm run compile-tests` to `out/test/` (`package.json:895`).

## Helpers

- `src/test/helpers.ts`: `waitFor(fn, timeoutMs, label)` polls on a short fixed interval (`:15`); `connectFakeAgent` / `addFakeAgent` (`:41`, `:57`); `sendToChat(text)` (`:75`); `chatTabActive()` (`:91`); `fixtureTarget()` / `resetFixture()` for `test-fixtures/ws/hello.py` (`:30`, `:36`).
- `src/test/editSession.ts`: `recordingStream` (`:15`), `FakeEditSession` (imitates `externalEdit` with a short snapshot delay, `:47`), `assertEditsShown` (`:88`), `askInChatView` (`:183`), `commandLinks` / `permissionChoices` (`:226`, `:242`; cards are buttons OR markdown command links: both are parsed).
- `src/test/followUpChat.ts` and `src/test/liveEdits.ts`: the multi-turn edit / keep / undo matrices.
- `shot(name)` is copied into each UI test file rather than shared (for example `src/test/teamwork.ui.test.ts:17`): a known duplication.

## Three ways to drive a chat

1. **Handler level (e2e):** call `api.chatHandler` or `api.relaySessionHandler` with a recording stream; answer permissions by waiting for `permissionChoices(parts)` and running `relay.permission.answer` (`runTurn`, `src/test/chat.e2e.test.ts:29`; `askChat` at `:12` for the session handler).
2. **Real Chat view with `@relay`:** needs the `fake-lm` extension in `extensionDevelopmentPath`; `askInChatView` opens the query and waits on `api.chatRequestsDone()` (`src/test/editSession.ts:183`).
3. **Relay chat tab:** `relay.openChat`, wait for `chatTabActive()`, then `sendToChat(text)`, which submits with `inputValue` (never keystrokes into an unfocused input, `src/test/helpers.ts:75`). Wait on observable state such as `api().relayChats()`.

Wait on state with `waitFor`, not fixed sleeps: fixed sleeps before submitting were a real source of flakiness (commit `41b106f`).

## The fixture workspace `test-fixtures/ws/`

Tracked (`git ls-files test-fixtures/ws`): `test-fixtures/ws/hello.py`, `test-fixtures/ws/.vscode/settings.json`, `test-fixtures/ws/.relay/skills/api-conventions.md`. The skill is part of the fixture: a test that writes under `test-fixtures/ws/.relay/skills/` removes only what it made (`src/test/teamwork.ui.test.ts:223`; commit `76a06f5` restored the skill after the adoption test had deleted it).

Everything in `test-fixtures/ws/.relay/agents/` is written by UI tests at run time and removed in teardown; a killed run leaves files behind (`cleanFixture`, `src/test/teamwork.ui.test.ts:80`). Never commit them: `relay.connectOnStartup` (`src/extension.ts:553`) would start each of them in every suite that opens the workspace. `scripts/release.mjs:33` ignores untracked files under `test-fixtures/` for the same reason.

## Sources

- The files and commits above, read 2026-11-18.
