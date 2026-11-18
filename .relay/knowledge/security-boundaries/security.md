---
verified: 2026-11-17
---

# Security boundaries

The invariants that keep agents inside what the user allowed. A change that weakens any of them needs Security's review and a test that would have caught the weakening. Read 2026-11-18 on branch `self-hosting` (after `4f008b1`); line numbers drift, so search for the named symbol when one is off.

```mermaid
flowchart LR
  A[Agent session] -->|MCP stdio| M[handoff-mcp.js]
  M -->|POST + Bearer token<br/>127.0.0.1 only| H[TeamHub]
  H -->|read-only caller?| R{readOnlyHandoffRefusal}
  H -->|/remote| T[RemoteTool.run]
  T -->|isReadOnly?| S[SSH]
  A -->|ACP permission request| P[PermissionHandler]
  P -->|read-only session| X[refused]
```

## 1. Read-only agents stay read-only

An agent with `read-only: true` (for example Reviewer, Security) must never change files or run changing commands, by any route.

- **Sticky per session:** `SessionManager.isReadOnly` (`src/core/SessionManager.ts:265`) marks a session read-only once its agent ever was, so switching agents in the same chat cannot lift it.
- **Cautious mode or refuse:** a read-only session that offers modes is put in its runner's most cautious mode (`src/core/SessionManager.ts:242`, `:272`); when none fits, Relay refuses to run it (`src/core/SessionManager.ts:287`). A read-only agent's own `mode:` is ignored (`src/core/SessionManager.ts:305`).
- **Permissions refused first:** `PermissionHandler.requestPermission` (`src/handlers/PermissionHandler.ts:45`) refuses every request from a read-only session before any auto-approve. A plan sent as a permission request is kept, never allowed (allowing would leave plan mode).
- **Chat pickers:** `isReadOnlyAgent` (`src/chat/RelayChatSessions.ts:83`) hides the mode picker for read-only agents and keeps "auto" permissions off them (`src/chat/RelayChatSessions.ts:744`, `:911`).
- **Hand-off lock:** a read-only caller may only hand off to read-only agents: `readOnlyHandoffRefusal` (`src/team/Handoffs.ts:895`), applied to `handoff`, `handoff_parallel` and `review_loop` (`src/team/Handoffs.ts:374`, `:463`, `:584`). The caller counts as read-only when its definition or its session is.

## 2. Remote SSH commands

`remote_run` runs a command on a configured server.

- **What "only looks" means:** `isReadOnly` (`src/remotes/Remotes.ts:341`) is conservative. Any shell syntax beyond plain words and pipes, `sudo`, `VAR=value` prefixes, an unknown command or option, or anything matching `SECRETS` (`src/remotes/Remotes.ts:298`: `.env`, `password`, `id_rsa`, `token`, `credential`, ...) makes it a change.
- **Policy:** `RemoteTool.run` (`src/remotes/RemoteTool.ts:40`) runs a looking command at once on a `read-only`-policy server; anything else needs the user's answer in the chat (once, for this chat, or deny). With no chat stream it is refused. A grant belongs to one agent in one chat.
- **Read-only agents:** a changing command from a read-only agent is refused outright (`src/remotes/RemoteTool.ts:47`); TeamHub works out read-only-ness for `/remote` from the definition or the session (`src/team/Handoffs.ts:306`).
- **No output redaction:** the guard keeps secret-bearing commands from running unasked; it does not scrub what a command prints. Do not describe it as redaction.
- SSH uses key login only: a password prompt fails at once (`src/remotes/Remotes.ts:357`).

## 3. The local hand-off server (TeamHub)

- **Loopback only:** the server listens on `127.0.0.1` on a random port (`src/team/Handoffs.ts:177`).
- **Bearer token:** a 24-byte random token per extension host (`src/team/Handoffs.ts:83`), given to each session's MCP server as `RELAY_TEAM_TOKEN` (`src/team/Handoffs.ts:273`). Every request must be a `POST` to a known path with `Authorization: Bearer <token>`, or it is refused (`src/team/Handoffs.ts:286`).
- Never log the token, never put it in a URL, never add a path to the allow-list without the same check.

## 4. Webviews

- **Nonce CSP:** `src/ui/WebviewHtml.ts:1` builds every page with `default-src 'none'` and `script-src 'nonce-…'` (a fresh nonce per render, `src/ui/WebviewHtml.ts:20`, policy at `:27`). Inline scripts and remote sources do not run. `'unsafe-inline'` is allowed for styles only, and only when the page asks.
- **Escape everything:** webview scripts build HTML from strings, so every value from data goes through `esc()` (`resources/common/webview.js:6`, imported in `resources/team/team.js:7`). `resources/**` is outside TypeScript and ESLint: read a change there twice.

## 5. Parallel worktree lanes

- Each writable parallel hand-off works in its own git worktree under `~/.relay/worktrees/` (outside the repo), created one at a time (`src/team/Worktrees.ts:118`).
- **Disjoint lanes:** `owns` globs are checked for overlap before any worktree is made (`findLaneOverlaps`, `src/team/Worktrees.ts:323`; refused at `src/team/Handoffs.ts:480`). The agent is told its lane (`worktreeBrief`, `src/team/Worktrees.ts:182`).
- **Out-of-lane edits fail the shard:** `checkLaneViolations` (`src/team/Worktrees.ts:344`, applied at `src/team/Handoffs.ts:786`).
- **What a lane is:** `owns` lanes guard against accidental or out-of-scope edits across parallel shards; they are not an OS sandbox, since `node_modules` and `.venv` are symlinked into each worktree (shared, for build speed).
- **Integration:** `integrateWorktrees` (`src/team/Worktrees.ts:361`) refuses when any shard broke its lane or the main checkout has uncommitted changes, resolves the project check before merging, and on a conflict aborts and resets to the starting HEAD (earlier shards too), then runs the check once. From a chat not in Auto-approve, `/parallel` never integrates. `finishWorktree` lists files with `--no-renames`, so a `git mv` into the lane shows its source too.

## Sources

- The files above, read 2026-11-18.
- House rules: `.relay/rules.md`.
