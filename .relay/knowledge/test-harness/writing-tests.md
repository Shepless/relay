# Writing a test

Read 2026-11-17 at v0.3.0.

## Names and wiring

- `*.test.ts`: unit. **The `unit` label lists its files by name (`.vscode-test.mjs:16`): add `out/test/<name>.test.js` there or the new file never runs.**
- `*.e2e.test.ts`: drives `RelayExtensionApi` handlers directly with stream stubs.
- `*.ui.test.ts`: drives the real workbench; each belongs to a `ui-*` label.
- `*.live.test.ts`: real runners, opt-in.
- Mocha TDD (`suite`, `test`, `suiteSetup`, ...), Node `assert`. Use `function () { this.timeout(...) }` for timeouts. Sources compile with `npm run compile-tests` to `out/test/`.

## Helpers

- `src/test/helpers.ts`: `waitFor(fn, timeoutMs, label)` polls every 200 ms (`:15`); `addFakeAgent` / `connectFakeAgent` (`:41`, `:57`); `sendToChat(text)` (`:75`); `chatTabActive()` (`:91`); `fixtureTarget()` / `resetFixture()` for `test-fixtures/ws/hello.py`.
- `src/test/editSession.ts`: `recordingStream`, `FakeEditSession` (imitates `externalEdit` with a 100 ms snapshot delay), `assertEditsShown`, `askInChatView`, `permissionChoices` / `commandLinks` (cards are buttons OR markdown command links: parse both).
- `src/test/followUpChat.ts` and `liveEdits.ts`: the multi-turn edit / keep / undo matrices.
- `shot(name)` is copied into each UI test file rather than shared: a known duplication.

## Three ways to drive a chat

1. **Handler level (e2e):** call `api.chatHandler` or `api.relaySessionHandler` with a recording stream; answer permissions by waiting for `permissionChoices(parts)` and running `relay.permission.answer` (`src/test/chat.e2e.test.ts:10`).
2. **Real Chat view with `@relay`:** needs the `fake-lm` extension in `extensionDevelopmentPath`; `askInChatView` opens the query and waits on `api.chatRequestsDone()` (`src/test/editSession.ts:167`).
3. **Relay chat tab:** `relay.openChat`, wait for `chatTabActive()`, then `sendToChat(text)`, which submits with `inputValue` (never keystrokes into an unfocused input). Wait on observable state such as `api().relayChats()`.

Wait on state with `waitFor`, not fixed sleeps: fixed sleeps before submitting were a real source of flakiness (commit `41b106f`).

## The fixture workspace `test-fixtures/ws/`

Tracked: `hello.py`, `.vscode/settings.json`, `.relay/skills/api-conventions.md`. Everything in `.relay/agents/` is written by UI tests at run time and removed in teardown; a killed run leaves files behind (`src/test/teamwork.ui.test.ts:80`). Never commit them: `connectOnStartup` would start each of them in every suite that opens the workspace. `scripts/release.mjs:32` ignores untracked files under `test-fixtures/` for the same reason.
