---
verified: 2026-11-18
---

# Security boundaries

The invariants that keep agents inside what the user allowed. A change that weakens any of them needs Security's review and a test that would have caught the weakening. Read 2026-11-18 on `main` at `c3906e6` (v0.5.0); line numbers drift, so search for the named symbol when one is off.

```mermaid
flowchart LR
  A[Agent session] -->|MCP stdio| M[handoff-mcp.js]
  M -->|POST + Bearer token<br/>127.0.0.1 only| H[TeamHub]
  H -->|read-only caller?| R{readOnlyHandoffRefusal}
  H -->|/consult| C[session locked read-only]
  H -->|/remote| T[RemoteTool.run]
  T -->|isReadOnly?| S[SSH]
  A -->|ACP permission request,<br/>file write, terminal| P[PermissionHandler / AgentClientImpl]
  P -->|read-only session| X[refused]
```

## 1. Read-only sessions stay read-only

An agent with `read-only: true` (for example Reviewer, Security) must never change files or run changing commands, by any route. The same holds for two kinds of session whatever their agent: side questions and `consult` sessions.

- **One definition of "read-only session":** `isReadOnlySession` (`src/extension.ts:160`): a side question, a consult session, a session whose sticky flag is set, or one whose agent file says `read-only: true`. It is given to the ACP client (`:170`) and to `TeamHub` (`:254`).
- **Sticky per session:** `SessionInfo.readOnly` (`src/core/SessionManager.ts:59`) is set once the session's agent ever was read-only (`isReadOnlySession`, `:282`; `applyDefinition`, `:316`) or by `markReadOnly` (`:274`), and is never cleared, so switching agents in the same chat cannot lift it.
- **Cautious mode or refuse:** a read-only session that offers modes is put in its runner's most cautious mode (`setCautiousMode`, `src/core/SessionManager.ts:251`; the mode lists are `UNSAFE_MODE` and `CAUTIOUS`, `:1393`); when none fits, `enforceReadOnly` throws and Relay refuses to run it (`:292`, the error at `:303`). A read-only agent's own `mode:` is ignored (`:321`), and any later change to a mode that is not cautious is refused, whoever asks (`refuseUnsafeMode`, `:843`). Sessions without modes rely on the refusals below.
- **Permissions refused first:** `PermissionHandler.requestPermission` (`src/handlers/PermissionHandler.ts:58`) refuses every request from a read-only session (`:69`) before the snapshot wait and before any auto-approve. A plan sent as an exit-plan request is kept as the turn's answer, never allowed (allowing would leave plan mode).
- **Client-side writes and terminals refused:** `fs/write_text_file` and `terminal/create` from a read-only session throw (`src/core/AgentClientImpl.ts:80`, `:99`).
- **Chat pickers:** `isReadOnlyAgent` (`src/chat/RelayChatSessions.ts:88`) covers an instance, a runner copy and the agent itself. A read-only agent gets no mode picker (`:343`) and no Permissions picker (`:413`); a stale or crafted mode pick is not applied (`:448`); "auto" permissions never reach it (`:811`, `:997`).
- **Hand-off lock:** a read-only caller may only hand off to read-only agents: `readOnlyHandoffRefusal` (`src/team/Handoffs.ts:1183`), applied to `handoff` (`:834`), `handoff_parallel` (`:695`) and `review_loop` (`:597`). The caller counts as read-only when its definition or its session is. `review_loop` is refused for a read-only caller outright, since it edits and runs the project check (`:590`).
- **Consult:** `consult` (`src/team/Handoffs.ts:399`) lets any agent, read-only callers included, ask any other agent a question. That is safe only because the consult session is locked before it is prompted (`:449`): added to `consultSessions`, `markReadOnly`, auto-approve off, cautious mode set and enforced; when the lock fails the session is closed and nothing is asked. A consult session cannot consult again (`:402`).
- **Side questions and consult sessions only answer:** a side question cannot hand off (`src/team/Handoffs.ts:582`, `:685`, `:828`); neither can write a report (`:164`) or sign off a spec (`:527`).
- **Spec sign-off writes files:** `signoff_spec` is refused for a read-only caller (`src/team/Handoffs.ts:531`).
- Read-only sessions are told on their first prompt to answer in chat (`READ_ONLY_ANSWER`, `src/core/SessionManager.ts:119`). That is guidance, not enforcement.

## 2. Remote SSH commands

`remote_run` runs a command on a configured server.

- **What "only looks" means:** `isReadOnly` (`src/remotes/Remotes.ts:341`) is conservative. Any shell syntax beyond plain words and pipes (`SHELL`, `:310`), unbalanced or joined quoting, `sudo`, a `VAR=value` prefix, a command or option not in the `READ` allow-list, anything matching `SECRETS` (`:298`), or a word naming a credential, history or `/proc/<pid>` path (`SENSITIVE_SEGMENT`, `:300`) makes it a change.
- **Server policy:** `read-only` (the default), `ask` or `trusted` (`src/remotes/Remotes.ts:21`). A project's `remotes.json` cannot make a server `trusted` (it becomes `ask`, `:51`), and a project's entry for a shared server keeps the stricter of the two policies (`:56`): otherwise an agent that can write files could give itself every command.
- **Who is asked:** `RemoteTool.run` (`src/remotes/RemoteTool.ts:40`) runs at once when the server is `trusted`, when it is `read-only` and the command only looks, or when the user already allowed this server for this chat (`:52`). Anything else needs the user's answer in the chat (once, for this chat, or deny); with no chat stream it is refused (`:54`). A grant belongs to one agent in one chat.
- **Read-only agents:** a changing command from a read-only agent is refused outright, whatever the server's policy or an earlier grant (`src/remotes/RemoteTool.ts:47`); TeamHub works out read-only-ness for `/remote` from the definition or the session (`src/team/Handoffs.ts:329`).
- **No output redaction:** the guard keeps secret-bearing commands from running unasked; it does not scrub what a command prints. Do not describe it as redaction.
- SSH uses key login only: `BatchMode=yes`, so a password prompt fails at once (`src/remotes/Remotes.ts:362`). The host must pass `isSshHost` and is passed after `--`, so it can never be an option (`:31`).

## 3. The local hand-off server (TeamHub)

- **Loopback only:** the server listens on `127.0.0.1` on a random port (`src/team/Handoffs.ts:198`).
- **Bearer token:** a 24-byte random token per extension host (`src/team/Handoffs.ts:92`), given to each session's MCP server as `RELAY_TEAM_TOKEN` (`:296`). Every request must be a `POST` to a path in the allow-list with `Authorization: Bearer <token>`, or it gets 403 (`:309`). The allow-list is in that line; read it there.
- **The caller is named by the request, not by the token:** every session holds the same token and its own registration id (`RELAY_TEAM_CALLER`, `:297`). Each route looks the caller up in `callers` and applies its own checks, so a new route must do the same: resolve the caller's session, then decide what a read-only caller, a side question and a consult session may do there.
- `/roadmap` is read-only and open to read-only agents (`src/team/Handoffs.ts:337`); it returns structure only (see the Roadmap pack).
- Never log the token, never put it in a URL, never add a path to the allow-list without the same check.

## 4. Webviews

- **Nonce CSP:** `webviewHtml` (`src/ui/WebviewHtml.ts:10`) builds every page with `default-src 'none'` and `script-src 'nonce-…'` (a fresh nonce per render, `:20`; policy at `:27`). Inline scripts and remote sources do not run. `'unsafe-inline'` is allowed for styles only, and only when the page asks: the Cockpit (`src/team/CockpitPanel.ts:276`), the Roadmap Board (`src/roadmap/RoadmapBoard.ts:68`) and the report viewer (`src/reports/Reports.ts:118`). Remote `https:` images are allowed only in the report viewer and the side question pane (`src/chat/SideQuestion.ts:240`).
- **Escape everything:** webview scripts build HTML from strings, so every value from data goes through `esc()` (`resources/common/webview.js:6`, taken from `window.RelayUI` in each page script, for example `resources/team/team.js:9`). `resources/**` is outside TypeScript and ESLint: read a change there twice.
- The pages that put agent-written HTML into `innerHTML`, and the rule that page messages are untrusted input to the host, are in the Webviews pack (`known-issues.md`, `conventions.md`).

## 5. Parallel worktree lanes

- Each writable parallel hand-off works in its own git worktree under `<relay folder>/worktrees/` (`~/.relay/worktrees/` for the installed extension; outside the repo), created one at a time (`createWorktree`, `src/team/Worktrees.ts:118`).
- **Bounded globs:** an `owns` list with too many patterns, an over-long pattern or too many `{…}` groups is refused before anything else, so a crafted glob cannot make brace expansion explode (`ownsProblem`, `src/team/Worktrees.ts:203`; limits at `:198`).
- **Disjoint lanes:** `owns` globs are checked for overlap before any worktree is made (`findLaneOverlaps`, `src/team/Worktrees.ts:340`; refused at `src/team/Handoffs.ts:714`). The agent is told its lane (`worktreeBrief`, `src/team/Worktrees.ts:175`).
- **Out-of-lane edits fail the shard:** `checkLaneViolations` (`src/team/Worktrees.ts:361`, applied at `src/team/Handoffs.ts:1054`). `finishWorktree` lists files with `--no-renames` (`src/team/Worktrees.ts:170`), so a `git mv` into the lane shows its source too.
- **What a lane is:** `owns` lanes guard against accidental or out-of-scope edits across parallel shards; they are not an OS sandbox. `node_modules` and `.venv` are symlinked into each worktree from the main checkout (`linkSharedDir`, `src/team/Worktrees.ts:70`; shared, for build speed, and unlinked before the branch is committed), and a Rust project's `target` folder is offered as a shared build cache (`worktreeBrief`).
- **Integration:** `integrateWorktrees` (`src/team/Worktrees.ts:380`) refuses when any shard broke its lane or the main checkout has uncommitted changes, resolves the project check before merging (a shard cannot pick it), and on a conflict aborts and resets to the starting HEAD (earlier shards too), then runs the check once. From a chat not in Auto-approve, `handoff_parallel` never integrates (`src/team/Handoffs.ts:737`).

## Not checked in this read

- Nothing here was exercised in a running window or by running the test suites on 2026-11-18; every statement is from reading the code.
- The `READ` allow-list of remote commands (`src/remotes/Remotes.ts`, above `:298`) was not audited entry by entry.
- A runner's own built-in tools (edits and shell inside the runner process) are held back by its cautious mode and by refused permission requests, not by Relay code that sees each call. How strictly each runner's cautious mode behaves was not tested.

## Sources

- The files above, read 2026-11-18 at `c3906e6` (v0.5.0).
- `git log` for `src/remotes/` and `src/core/AgentClientImpl.ts` (last changed 2026-11-17, `1a2cc44` and `afe6ea2`), read 2026-11-18.
- House rules: `.relay/rules.md` (changed 2026-11-18 in `142c11d`: a `check-command:` line and the chat-surface rule now points to its Knowledge Pack; nothing about these boundaries changed).

## Since the rewrite (2026-11-19)

- **No telemetry code** is left, and no proposed API is used.
- **The store** (`relay.db` in the extension's workspace storage) holds conversation content. Logs, receipts and reports hold ids, counts, hashes, states and paths only; `validate()` reports schema problems by path and kind, never by value. The ACP transport logs method names and ids, never message bodies, and drains a runner's stderr without logging it.
- **The agent tools** are served on `127.0.0.1` only, on a port chosen at start, behind a secret made fresh for each start and compared in constant time. Each tool checks its caller: a session reports only for its own dispatch, and only a run's coordinator starts or stops its workers.
- **Commands** from a project (worktree setup, the project check) run only with the user's consent: a question card, or a standing answer kept per project and listed in Settings. Nothing a run can reach while unattended opens a dialog.
- **Processes** are recorded with pid, start time and a hash of the command before use. An orphan from an earlier window is killed only when all three match; anything else is reported and left alone.
- **Paths.** Keep and Undo act only on paths inside the session's folder; a spec for sign-off is read only from inside the project; a report is created, never replaced.
- **Webviews** run under `default-src 'none'` with one nonce'd script and no injected HTML: markdown is drawn as elements, and raw HTML in an answer is shown as text.
- Relay offers runners no file or terminal service of its own; a runner uses its own tools. A read-only agent is therefore held to its runner's own permission mode, not enforced by Relay as before. Treat that as an open point.
