# Test suites and how to write a test

## The two suites

| Command | Runs | Where |
| --- | --- | --- |
| `npm run test:runtime` | `src/runtime/**/*.test.ts`, `src/shared/**/*.test.ts`, `webview/app/**/*.test.tsx` | plain Node, no window, about 25 s |
| `npm test` | compile, lint, the runtime tests, then `src/test/*.test.ts` | the second part runs in a VS Code extension host (`.vscode-test.mjs`) |

No suite talks to a real runner or spends quota. A live run against a real runner is done by hand by the owner.

The runtime tests need `node:sqlite`. `scripts/runtime-test.mjs` uses the shell's Node when it has it, else `RELAY_TEST_NODE`, else VS Code's binary with `ELECTRON_RUN_AS_NODE=1` (the Node the extension really runs on).

## The fakes

- `src/runtime/testing/harness.ts`: `TestWorld` gives a temp folder, a clock that moves only when told (`ticking` makes each reading one later), counting ids, a log that remembers, and `open()` / `start()` for a runtime on that world. `ScriptedCommands` stands in for project commands (setup, the check).
- `src/runtime/testing/fakeAcpAgent.ts`: a real process that speaks ACP. A prompt holding `{"steps":[...]}` runs those steps (say, think, tool, toolUpdate, permission, wait, hang, helper, exit, write, remove, relay, echoPrompt). `relay` calls one of Relay's agent tools. `$run`, `$task`, `$dispatch`, `$gate`, `$message` stand for the ids named in the prompt. `world.agents.<Name>.onDispatch` and `.onMail` give an agent steps for a task and for other mail.

## Writing a test

- A test must fail if the change it covers is reverted, and it hard-codes its expected values.
- Prefer a runtime test with the fake runner, a temp git repository and a temp store. Use the extension-host suite only for wiring that needs VS Code.
- Wait for work with `runtime.sessions.settled(id)`, `runtime.orchestrator.quiet()`, `runtime.reviewLoop.quiet()` or a `waitFor` on a row's state. Never sleep for a fixed time.
- A test that starts processes ends with `world.shutdown()`, which closes every session and its processes.
- Asking "is this process alive" uses `NodeProcessInspector().inspect(pid)`: `process.kill(pid, 0)` also succeeds for a process that has exited but is not yet reaped.
- State machines are tested exhaustively in `src/runtime/store/transitions.test.ts`, with the expected moves written out apart from the store's own tables: a change to either has to be made twice.
- The acceptance tests from the 2026-11-19 monitoring run (brief, section 15) are in `sessions.test.ts`, `changes.test.ts`, `orchestration.test.ts`, `worktrees.test.ts`, `reviewLoop.test.ts` and `chat.test.tsx`.
