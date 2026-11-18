# House rules (relay)

check-command: npm test

<!-- Rules every agent follows, on any runner. One rule per line or bullet: what to always or never do, and why.
     They add to the shared rules (~/.relay/rules.md) and win where the two differ. -->

# House rules: Relay (this project is Relay's own source)

## The team runs on the installed Relay; the source is a different copy

- Never run `npm run setup`, `npm run release`, `scripts/install.mjs` or `scripts/release.mjs`. They replace the installed extension this team is running on, and release also pushes and publishes. Prepare everything, then stop and ask the user to run them.
- Never write to `~/.relay` or `~/.relay-dev`, and never to `~/.vscode/argv.json`. A change is tried in the tests (each run gets its own temporary `RELAY_HOME`) or by the user in the dev window (`scripts/dev-window.sh`).
- Never open the dev window, reload a window or restart the extension host yourself: ask the user to.
- Three places hold agents and workflows; do not mix them up. `resources/team-defaults/` and `resources/workflows/` are the PRODUCT (what new users get). `<repo>/.relay/` is how this team works on Relay. `~/.relay/` is the user's own. A request to "change the Coder agent" or "change the feature workflow" is ambiguous: ask which one is meant.
- `.relay/` must never ship in the `.vsix`, and nothing in `src/` may read the repo's own `.relay/` as product data.

## Checks before reporting a change as done

- Run `npm test` (compiles, lints with zero warnings allowed, then the unit suite) whenever a change touches `src/**`, `webview/**`, `resources/**` (code, defaults, workflows, rules), `scripts/**`, tests, or build and package config. For a change in behaviour also run `npm run test:e2e`. Report the exact commands and the pass/fail counts; if you did not run something, say so.
- A change that only touches `.relay/**`, `docs/**`, top-level `*.md` or `.gitignore` may skip `npm test`: say plainly in the report that it was skipped and why.
- `npm run test:claude-live`, `npm run test:codex-live` and the `ui-models` suite start real runners on the user's subscriptions: never run them without the user's yes for that run.
- UI suites (`npm run test:ui`, `test:codex`, `test:claude`, any `UI_LABEL=ui-*`) open VS Code windows on the user's screen and take minutes: run them only when the task asks for it or the change touches what they cover, and say so first.
- A new unit test file must be added to the `unit` file list in `.vscode-test.mjs`, or it never runs.
- Tests only ever prompt the fake agents in `test-fixtures/`. Never weaken the guard that enforces it (`RELAY_E2E_NODE` in `src/core/SessionManager.ts`).

## Code

- VS Code proposed chat APIs change between VS Code releases. Reach them through `src/chat/proposed.ts` with feature detection and a stable fallback; do not add a new direct use elsewhere. Changes to `src/chat/` or `src/proposed/` must follow the chat-surface Knowledge Pack (`.relay/knowledge/chat-surface/`).
- Front matter in `.agent.md`, workflow, skill and knowledge files is one `key: value` per line with `[a, b]` lists. It is not YAML: block scalars and multi-line lists are silently ignored.
- `resources/**` (including `resources/handoff-mcp.js` and the webview scripts) is not covered by TypeScript, ESLint or webpack: read a change there twice and test it by running it.
- No telemetry, ever. File contents never go into logs (use the `fingerprint()` helper in `src/utils/Logger.ts`).
- Follow the file you are in: short doc comments that state behaviour and the reason, `PascalCase.ts` modules, `node:` imports, `relay.` prefix on commands and settings. Parsers return errors instead of throwing.

## Git

- Conventional Commits as in `git log`: `feat|fix|test|chore(scope): plain description`. Commit or push only when asked; never push to `main` or tag.
- Files left in `test-fixtures/ws/` by a test run are not part of a change: never commit them.
