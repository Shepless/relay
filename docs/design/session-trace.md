# Session trace ("flight recorder"): design

Status: Slice 1 (the spine and live event bus, `src/trace/Trace.ts`) is built in v0.5; Slices 2–6 remain proposed. Written by Architect on 2026-11-17 from reading the code at v0.3.0 (`bf8df74`); nothing was run.
Line numbers are from that commit.

## Why

Every Relay session should be analysable after the fact: lost context between stages and hand-offs, wasted rounds,
refused permissions, wrong routing, panels that disagree with reality, knowledge that was or was not given to an agent.
Today there is a prose log (`src/utils/Logger.ts`), protocol traffic that is not on disk, and chats that store only the
lead's text. `scripts/attach.mjs` has to guess which response closes which prompt.

The incident this must make obvious in one look: a workflow's Design stage ran on a read-only agent, the turn ended
`cancelled` with no result, the workflow went on, the next stage handed off to the same agent name (a different session
that knew nothing), and the Work panel dropped the running tree 30 minutes after an earlier stage ended.

## What is there today

- Ids that exist: chat id (`src/chat/RelayChatSessions.ts:43`, `:621`), ACP session id, instance name
  (`SessionInfo.agentName`), hand-off id (`src/team/Handoffs.ts:254`, never logged), hand-off round (`:241`), stage round
  (`src/workflows/WorkflowRunner.ts:180`), a per-window turn counter (`src/chat/RelayChatParticipant.ts:188`), process id
  (`src/core/AgentManager.ts:92`).
- Ids that do not exist: a window run id, a workflow run id, and any link from a turn to its chat or caller. `runTurn`
  and `sendPrompt` only know the session.
- Always-on prose already carries content: the first 50 characters of every prompt (`src/core/SessionManager.ts:673`)
  and runner stderr (`AgentManager.ts:132`).

## Where the files live

| Place | For | Against |
|---|---|---|
| `context.logUri` | One folder per window; VS Code cleans it; `attach.mjs` already walks it | Retention is VS Code's; people zip that folder for bug reports |
| **Extension storage** `(storageUri ?? globalStorageUri)/trace/` | Same place and privacy class as `relay-chats`; one folder per project; retention is ours; `attach.mjs` already resolves it; tests get `.vscode-test/user-data` | Awkward path for an agent; a window with no folder falls back to global storage shared by windows |
| Relay folder | Easy for agents; `RELAY_HOME` isolates tests | `<project>/.relay` sits in git; `~/.relay` mixes every project and window |

**Recommendation: extension storage, for events and content.** Each extension host start writes its own files: one
writer per file, no locking, including across windows and during a reload.

## Files, format, bounds

- `trace/events-<yyyymmdd>-<run>.jsonl`: always on, no content. `run` is 6 random characters made at activation.
- `trace/content-<yyyymmdd>-<run>.jsonl`: only when the setting is on. Records are `{v, cid, t, session, kind, text}`;
  events point to them by `cid`.
- `trace/state-<stamp>-<run>.json`: state dumps, the last 20 kept.
- JSON Lines; every line starts `{"v":1,"t":<ISO>,"seq":<n>,"run":…,"type":…}`. Readers skip unknown types and fields;
  a breaking change bumps `v`.
- Envelope, when known: `chat, session, parentSession, agent, as` (instance, such as `Architect#2`), `runner, model, turn, wf,
  stage, round, handoff`.
- Text appears only as `chars` plus `fingerprint()` (`src/utils/Logger.ts:67`). Equal hashes show that the report the
  caller received is the reply the callee gave.
- Writer: `emit()` pushes an object onto an array; a 250 ms timer stringifies and appends through one chained
  `fs.promises.appendFile`. It flushes synchronously in `deactivate` (`src/extension.ts:560`), never throws, and
  switches itself off after repeated write failures.
- No event per `session/update`: tool calls and updates are counted in `TurnState` and reported once in `turn.end`.
- A ring of the last 2,000 events stays in memory for the debug report and for tests.
- Rotation: a new file at 8 MB. Pruning at activation and daily: events older than 14 days or beyond 50 MB, content
  older than 7 days or beyond 200 MB, oldest first, never a file modified in the last hour.

## Ids: how they are threaded

- Add `trace?: TurnTrace` to `TurnOptions` (`RelayChatParticipant.ts:125`), holding `{kind, chat, parentSession, parentTurn,
  wf, stage, round, handoff, task}`.
- `runTurn` gives it its turn number and stores it on `ActiveTurn` (`src/chat/TurnRouter.ts:14`).
- Lower layers that only know a session (`sendPrompt`, permissions, the hub) resolve the envelope through
  `router.get(sessionId)?.trace`. Its lifetime ends with the turn: no new registry to leak.
- Who fills it: chat `sessionHandler` (`RelayChatSessions.ts:777`; kind `task` through `runInBackground`, `:869`);
  `runWorkflow` makes a `wf` id (`WorkflowRunner.ts:131`) and passes it (`:192`); the hub copies the caller's trace and
  adds `parentSession`, `handoff`, `round` (`Handoffs.ts:375`; the nudge turn is kind `nudge`, `:389`); a side question sets a
  small context around its direct `sendPrompt` (`src/chat/SideQuestion.ts:131`).
- `parentSession` is the one parent link: every turn run for another agent's session carries its caller's session
  (hand-offs, `review_loop`, `consult`, `signoff_spec`, workflow stages). `TurnRouter.begin` receives the trace and
  emits it with `begin`; when a caller forgot the link and the turn writes into another running turn's stream, that
  turn's session is taken and `parentInferred: true` is set. The Dashboard's work tree (`WorkTree`) and the Run
  Theater (`TheaterModel`) both nest on it.
- Events outside a turn (process, session) carry `session` and `as` only and join on the session id.

## Events and hook points

| Event | Main fields | Emitted at |
|---|---|---|
| `trace.open` | versions, pid, project folder, `logUri`, relevant settings | `extension.ts:105` |
| `proc.spawn / exit / kill / error` | process id, pid, code, signal, reason | `AgentManager.ts:93`, `:143`, `:161`, `:137` |
| `session.new / attach / fork / close / lost` | detached, cwd, load or resume, ok, error | `SessionManager.ts:553`, `:978`, `:1076`, `:1152`, `:486` |
| `session.restoreFailed` | old session, new session (context lost) | `RelayChatSessions.ts:561` |
| `config.problem` | file, what, wanted, offered | `src/config/AgentConfig.ts:26`, `:81`; `SessionManager.ts:260`, `:267`, `:271`; `src/chat/TeamTurn.ts:64`; `WorkflowRunner.ts:134` |
| `instance.claim` | wanted, got, previous, why not the base | `AgentConfig.ts:133` |
| `route.choice` | routes, chosen index, skipped with limit and percent, user's pick | `RelayChatSessions.ts:641-644`, `Handoffs.ts:306-313` |
| `route.fallback` | from, to, reason class, fresh session, catch-up kind | `TeamTurn.ts:58-66`, `RelayChatSessions.ts:759`, `:717` |
| `turn.start` | kind, prompt chars and hash, native, autoApprove, skills, pinned areas, `cid` | `RelayChatParticipant.ts:189` |
| `turn.end` | ms, `stopReason`, error, reply chars and hash, tool counts by kind and failures, permission counts, files changed, ms to first update, `cid` | `RelayChatParticipant.ts:274-280` |
| `prompt.start` | chars as sent; `injected: {rules, instructions, knowledge, areas[]}` or null | `SessionManager.ts:673-685` (`knowledgeFor` must also return area names, `src/team/AgentKnowledge.ts:41`) |
| `prompt.end` | `stopReason`, ms, or process ended | `SessionManager.ts:713` and its `finally` |
| `turn.cancel` | by: user, caller ended, stop command | `SessionManager.ts:731`, `RelayChatParticipant.ts:212`, `Handoffs.ts:349-354` |
| `perm.ask` | tool id, kind, title (first line, 120 characters), locations count | `TurnRouter.ts:187` |
| `perm.decided` | answer, ms waited, `mechanism` | see below |
| `handoff.request / refused` | caller, callee, parallel, task chars and hash, refusal reason | `Handoffs.ts:226`; refusals at `:228`, `:231`, `:235`, `:236`, `:242`, `:276` |
| `handoff.session` | callee session, `as`, **`reused`**, worktree, round | `Handoffs.ts:315-318`, `:366`, `:435-441` |
| `handoff.nudge / orphaned / result` | status, ok, report chars and hash, files, ms, worktree note | `Handoffs.ts:385`, `:353`, `:413` |
| `team.tool` | `ask_user`, `propose_*`, `write_report`, `remote_run`; ok | `Handoffs.ts:208`, `:216`, `:219` |
| `wf.start / end` | name, stages with agent and gate, status, rounds, ms | `WorkflowRunner.ts:139`, `:240-249` |
| `wf.stage.start` | stage, round, session, **`sessionReused`**, agent read-only, prompt chars, earlier results clipped | `WorkflowRunner.ts:183-190` |
| `wf.stage.end` | `stopReason`, error, result chars, **`empty`** | `WorkflowRunner.ts:193-197` |
| `wf.gate / goto` | kind, passed, verdict found or missing, user action, ms waited, from, to | `WorkflowRunner.ts:173`, `:202-218`, `:226`, `:235` |
| `work.drop / settle`, `team.stop` | node, status, `liveChildren`, `workflowRunning`, killed | `src/team/WorkTree.ts:186`, `:299`, `:146`; `src/team/TeamTracker.ts:154-182` |
| `error` | message, error name, first stack frame | once, inside `logError` (`Logger.ts:81`) |
| `state.dump` | file | the command |

`perm.decided` mechanisms: `read-only` (`src/handlers/PermissionHandler.ts:32`), `setting-allowAll` (`:43`), `chat-auto`
(`TurnRouter.ts:197`), `native-confirm` (`TurnRouter.ts:239-248`), `inline` (`TurnRouter.ts:207`), `quickpick`
(`PermissionHandler.ts:60`), `turn-ended` (`TurnRouter.ts:101`). The runner's own mode is a separate `session.mode`
event (`SessionManager.ts:227`).

The incident then reads in order: `perm.decided {mechanism: read-only}` → `wf.stage.end {stopReason: cancelled, empty:
true}` → `wf.gate {passed: true}` → `handoff.session {reused: false}` for the same agent name → `work.drop
{workflowRunning: true, liveChildren: 2}`.

**Prose and events.** Events are the source. `emit()` also writes a one-line rendering to the Relay channel, and the
hand-written `log()` at that site is deleted in the same edit, so each fact has one line. Sites with no event keep
`log()`, including the `[edits]` lines. No bulk conversion.

## Content setting

- `relay.trace.content`: `"off"` (default) or `"on"`, scope `machine`, so a cloned repo's workspace settings cannot
  switch it on.
- When on: prompt text as given to `runTurn`, the final reply, the hand-off task and report, each stage result.
- Never: tool output, diffs, the injected rules and knowledge blocks (those stay sizes, hashes and area names).
- Each text capped at 256 KB with `cut: true`.
- A new command **Relay: Delete Trace** removes the folder.

## State dump

- Command `relay.dumpState` ("Relay: Dump State") writes one JSON file and emits `state.dump`.
- Each owner gets a `debugState()` returning ids, counts and statuses only; `src/trace/StateDump.ts` collects them the
  way `DebugReportSources` does (`src/utils/DebugReport.ts:7`).
- Holds: `SessionManager` (sessions, `agentSessions`, busy counters, `instructed`, connecting and spawning,
  `SessionManager.ts:108-157`); `AgentManager` processes; `instances` and `reserved` (`AgentConfig.ts:111-113`);
  `TurnRouter` turns and `autoApproveNext` (`TurnRouter.ts:48-53`); `TeamHub` `callers`, `subSessions`, pinned keys
  (`Handoffs.ts:69-71`, `:131`); `WorkTree` raw `nodes` and `workflows` next to `snapshot()` (`WorkTree.ts:74-76`), the
  same for `TeamTracker` (`:60-64`); `TaskQueue`, chat metadata, usage limits, pending change paths.
- Raw beside view is what shows a panel disagreeing with reality.
- Node `task` and `activity` strings are replaced by hashes unless content is on. The hub's `rounds` and `records` are
  WeakMaps and are left out.

## Rejected

- **Structured lines in the output channel:** it is the human surface, VS Code owns its file and retention, and every
  call site would change at once.
- **Traffic on disk:** holds file contents by construction, is large, and knows nothing of chats, stages or routes.
- **OpenTelemetry:** SDK weight and an exporter whose purpose is sending data away, against "no telemetry, ever".
- **SQLite:** a native module per platform in the `.vsix`, multi-writer locking, and agents cannot grep it.
- **Sub-agent text in `RelayChatStore`:** each chat file is rewritten whole on save; it would mix replay data with
  diagnostics.
- **The `sendEvent` call sites in `TelemetryManager`:** a local trace must not share a name or path with telemetry.

## Risks

- **Privacy.** Events carry paths, agent and model names, and clipped tool titles (a title can be a shell command;
  today's log has the same). Content sits unencrypted in workspace storage, and a reply can quote a file. Not checked:
  whether uninstalling removes that folder. The debug report gets a third choice: events come with the log, content
  only when that choice is picked. An ESLint `no-restricted-imports` rule bans `http`, `https`, `net` in `src/trace/`.
- **Performance.** A permission storm of 2,000 tool calls is about 1 MB and no synchronous work. A unit test times
  10,000 emits.
- **VS Code.** Stable API only. `storageUri` is undefined in an empty window (windows share global storage there;
  per-run file names cover it). In a remote window the trace lives on the remote machine.
- **Tests.** Nothing is written to the Relay folder. Storage under `.vscode-test/user-data` persists between runs, so
  tests filter by `run`. Unit tests build the writer on a temp folder.

## Slices

1. **Spine**, useful alone. Records `trace.open`, `turn.*`, `prompt.*` with `injected`, `perm.*`, `handoff.*`, `wf.*`,
   `error`. New `src/trace/Trace.ts` (types, writer, pruning, ring). Touches `extension.ts`, `RelayChatParticipant.ts`,
   `TurnRouter.ts`, `RelayChatSessions.ts`, `SessionManager.ts`, `PermissionHandler.ts`, `Handoffs.ts`,
   `WorkflowRunner.ts`, `AgentKnowledge.ts`, `Logger.ts`. Tests: unit (batching, rotation, pruning, never throws); e2e
   with the fake agent: a hand-off must produce `handoff.request → handoff.session → turn.start(kind handoff) →
   turn.end → handoff.result` with matching ids, a marker string placed in the task must appear nowhere in the events
   file, and a scenario returning `cancelled` with no text must produce `wf.stage.end {empty: true}`.
2. **`attach.mjs` reads events:** turns paired by session instead of the guess, a per-chat tree, falls back to prose
   when there is no trace folder. It still never opens content files.
3. **State dump** command, `work.*` and `team.stop` events, events in the debug report.
4. **Routing and lifecycle:** `route.*`, `instance.claim`, `session.*`, `proc.*`, `config.problem`.
5. **Content** setting, content files, Delete Trace, the debug report's third choice.
6. **Session review:** pure detection rules in `src/trace/Review.ts` (empty stage that passed, new session for a known
   agent, refusal counts, fallbacks, rounds, a drop with live children) and a way to hand the digest to an agent.

## Open questions for the owner

1. Retention: are 14 days and 50 MB for events, 7 days and 200 MB for content, right?
2. Is `off`/`on` at user level enough for content, or per project, or a middle value covering only hand-offs and stages?
3. Are tool titles (first line, 120 characters) acceptable in the always-on file, or hashed unless content is on?
4. May the opt-in content file hold reply text that quotes files, given the rule that file contents never enter logs?
   (Treated here as a transcript like `relay-chats`, not a log.)
5. Should a state dump be written automatically when Stop has to kill processes (`TeamTracker.ts:182`)?
6. For slice 6, how should a review agent get the trace: an MCP tool in `resources/handoff-mcp.js`, or a digest written
   to `.relay/reports/`?
7. Should the two existing content leaks in the prose log be removed (the prompt prefix; runner stderr)?
