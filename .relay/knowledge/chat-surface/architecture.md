---
verified: 2026-11-18
---

# Chat surface: files and flows

Read 2026-11-18 from the working tree on top of `fa5add6` (v0.4.0). `src/chat/RelayChatSessions.ts`, `RelayChatParticipant.ts`, `TurnRouter.ts`, `proposed.ts`, `RelayChatStore.ts` and `TeamTurn.ts` had uncommitted changes on that date (steering, run journal, roadmap binding), so their line numbers are those of the working tree.

## Files in `src/chat/`

- `RelayChatParticipant.ts`: the `@relay` participant (`registerChatParticipant` `:185`) and `runTurn` (`:207`), the engine that renders ACP updates (`renderUpdate` `:406`) and reconciles file edits.
- `RelayChatSessions.ts`: the "relay" chat session type (`registerRelayChatSessions` `:199`): toolbar pickers (`buildGroups` `:312`), instance claiming, routing across models and runners, workflows, background chats, steering, saving. `sessionHandler` is at `:735`.
- `RelayChatStore.ts`: one JSON file per chat under `<storageUri>/relay-chats` (`src/chat/RelayChatSessions.ts:254`), atomic temp-file rename (`save` `:128`), a tombstone set so a running turn cannot bring back a deleted chat (`:71`). `StoredChat` (`:18`) is the saved shape.
- `ChatTranscript.ts`: `recordTurn` (`:12`, what is saved of a turn) and `historyOf` (`:51`, rebuilds history for a reopened chat).
- `TurnRouter.ts`: session id -> active turn (`ActiveTurn` `:15`, `begin` `:80`); routes `fs/write_text_file` to native edits (`nativeWrite` `:164`); `prepareAnswer` (`:195`) and permission prompts (`requestPermission` `:218`, `askPermission` `:232`).
- `TurnActivity.ts`: a one-second ticker that delays drawing tool rows until their title settles and shows a waiting row after 60 s of quiet (`QUIET_MS` `:10`).
- `TeamTurn.ts`: runs a turn across fallback routes (`runOnRoutes` `:60`), catch-up prompts (`catchUp` `:126`), the team summary (`summaryCard` `:138`), follow-up chips (`followupsFor` `:158`).
- `RelayModel.ts` and `ModelCatalog.ts`: the `relay` language-model vendor that fills VS Code's model picker in Relay chats.
- `ChatImporter.ts` and `ChatPruning.ts`: list and replay sessions made outside Relay (the runner's own CLI), prune stale ones.
- `PermissionTool.ts`: the internal `relay_permission` tool that shows VS Code's native Allow/Skip.
- `ReplayedEditUndo.ts`: saves a file when VS Code's Undo left it dirty after a replayed edit.
- `SideQuestion.ts`: read-only side questions on a forked session (or, on runners without `session.fork`, a new session given the recent turns). `latestActiveChat` (`:33`) picks the chat when none is given, counting a chat still in its first turn. Its pane is a webview: see the Webviews pack.
- `KnowledgeSelection.ts`: the Knowledge Packs pinned onto Relay chats (shared by every chat, kept until unpinned). Drawn as the toolbar's Knowledge group (`src/chat/RelayChatSessions.ts:393`); set by `relay.knowledge.pin` (`src/extension.ts:667`) and the Knowledge tab; sent to `resolveKnowledge` as `explicitAreas` together with `#pack` prompt references (`src/chat/RelayChatSessions.ts:850`).
- `proposed.ts`: every wrapped proposed API (see `proposed-apis.md`).
- `ActionRow.ts`, `OpenChatAndSend.ts`, `ChatGroups.ts`, `Skill*.ts`: card links, open-a-chat-and-submit, picker ids, skills.

Used from outside: `src/extension.ts`, `src/team/Handoffs.ts` (`TurnRouter`, `runOnRoutes`, `pushSubagent`), `src/handlers/FileSystemHandler.ts`, `src/core/ConnectionManager.ts`, `src/roadmap/RoadmapCommands.ts` (`bindSpecToNextChat`, `activeSpecs`), and every module that shows a card (`actionRow`).

## The toolbar (`buildGroups`, `src/chat/RelayChatSessions.ts:312`)

In order: Agent (`:331`), the runner's own model / effort / mode options once connected (`:343`), Workflow (`:364`), Skills (`:376`), Thoroughness (`:388`), Knowledge (`:400`, only when the project has packs or pins), Permissions (`:414`, only when the runner has no modes of its own). A read-only agent gets neither a mode nor a Permissions picker (`:343`, `:413`). Thoroughness is Relay's own and is never applied to the runner; it is saved with the chat, while Workflow and Knowledge picks are not (`:1073`).

## `package.json` pieces

`chatSessions` type `relay` with workflow and agent slash commands gated by the context keys `relay.workflows` and `relay.agentCommands` (`package.json:68`); `chatParticipants` `relay.agent` (`:229`); `languageModelTools` `relay_permission` (`:41`); `languageModelChatProviders` vendor `relay` hidden with `when: false` (`:862`); `editor/title` buttons on Relay chat tabs (`when: resourceScheme == relay`, `package.json:698`): `relay.sideQuestion` and `relay.toggleTeam*`. Not `chat/input/status`: see known-issues. Side questions are also in the Agent picker's commands (`src/chat/RelayChatSessions.ts:333`). `relay.steer.nudge` and `relay.steer.interrupt` are declared (`package.json:421`) and registered in `src/extension.ts:635`. Card commands (`relay.permission.answer`, `relay.workflow.gate`, `relay.review.*`, `relay.remote.answer`) are registered in code only.

## One turn in a Relay chat (`sessionHandler`, `src/chat/RelayChatSessions.ts:735`)

1. A new chat started by Run slice takes its spec binding (`:741`; the rules are in the Roadmap pack).
2. The agent, model route and instance are picked (`:747`-`:805`). A message to a chat whose turn is still running is queued as a steering note with an Interrupt now link, and the request ends there (`:794`).
3. The session is bound, the chat is saved with `pendingPrompt`, and the picks are applied (`:812`-`:829`).
4. Knowledge Packs are resolved (`:850`-`:883`), the thoroughness and effort floor are read (`:886`), a run ledger is opened (`:891`).
5. A workflow runs its stages (`:994`), otherwise `runOnRoutes` calls `runTurn` (`:1035`) with `beforeEdits: writeEndOfTurn` and the turn's `trace` envelope. A steering note queued while the chat was idle is prepended once (`:1032`).
6. `writeEndOfTurn` (`:918`) runs just before the turn's edit rows: report buttons, the Librarian check (`:963`, results go to the Knowledge tab and Dashboard, nothing is written in the chat) and the run receipt (`:942`). It writes markdown only.
7. A steering note nobody took gets one more turn (`:1047`), unless VS Code asked the request to yield.
8. `finally` (`:1060`): instances released, the recorded turn pushed, `pendingPrompt` cleared, the chat saved.

Inside `runTurn` (`src/chat/RelayChatParticipant.ts:207`): `router.begin` (`:216`), a git snapshot of the workspace (`:258`), `sendPrompt` (`:294`), then in `finally` (`:313`) the edit reconciliation in the order described under known-issues. `turn.start` and `turn.end` go to the run journal with character counts and hashes only, never text (`:242`, `:353`).

## Storage, reload, replay

- Before a turn: the chat is saved with `pendingPrompt` set, so a reload mid-turn keeps it (`src/chat/RelayChatSessions.ts:820`). After: the recorded turn is pushed and `pendingPrompt` cleared (`:1075`). A setup failure clears it too (`:834`).
- Reopening a chat rebuilds history from the JSON only (`provideChatSessionContent` `:1095`); the runner is not reconnected until the next message, which prefers `session/resume` over `session/load` (`restoreSession` `:659`).
- A leftover `pendingPrompt` shows as "still working" or "cut off" (`src/chat/ChatTranscript.ts:69`).
- Pending changes survive a reload (workspace state plus blobs); `ReplayedEditUndo` state does not.

## The four edit paths

1. Client writes (`fs/write_text_file`): `TurnRouter.nativeWrite` -> `textEdit` (`src/chat/TurnRouter.ts:164`).
2. Runner edit tool calls: wrapped in `externalEdit` for the tool's lifetime (`trackToolEdits`, `src/chat/RelayChatParticipant.ts:537`, the call at `:583`), then `markEdited` for the files that changed after VS Code's snapshot (`finishToolEdits` `:603`, `:618`).
3. Edits nobody announced (shell commands, write-first runners such as Codex): found at turn end by diffing the git snapshot (`reportUntrackedEdits` `:653`), then replayed (`replayAsExternalEdit` `:730`): edits and new files inside an `externalEdit` (`replayEdits` `:749`), deletions as a native file deletion (`replayDeletions` `:804`, through `deleteAsAgentEdit`, `src/chat/proposed.ts:98`). Not while another turn runs (`:694`).
4. Fallback diff card with Keep / Undo / Open diff backed by `ChangeTracker` (`reportEdits` `:860`), for what the native paths cannot show: a file with unsaved editor changes or changed on disk since (`:736`), an open editor that did not reload to the pre-turn content (`:763`), a deletion that could not be put back or was not applied in time (`:808`, `:821`), a rejected `externalEdit`, `relay.chat.nativeEdits` off or an agent-host session (`src/chat/TurnRouter.ts:87`), concurrent turns, background tasks (their stream hides the native methods, `src/team/TaskQueue.ts:241`). During the turn the card is a `ChatResponseMultiDiffPart`; after the agent's reply it is markdown (`:876`).

An edit shown natively is not kept in `ChangeTracker`: the provisional entry made before the edit is dropped at turn end (`dropProvisional` `:713`), so each edit has one Keep/Undo.

## Permission prompts

`PermissionHandler.requestPermission` (`src/handlers/PermissionHandler.ts:58`): read-only sessions are refused first (`:69`; an exit-plan request's plan is kept, never allowed); then `TurnRouter.prepareAnswer` ALWAYS runs, auto-approved requests included (`:83`); then the `relay.autoApprovePermissions` setting (`:88`); then the chat (`TurnRouter.askPermission`, `src/chat/TurnRouter.ts:232`), in this order: the chat's Auto-approve pick, the native confirmation through `PermissionTool` (needs the request's tool token), a markdown action row (no tool token: workflow stages, background tasks); with no active turn, a window QuickPick (`src/handlers/PermissionHandler.ts:97`). Every request and decision is a `perm.ask` / `perm.decided` journal event with the mechanism that decided it.

## Tests for this area

Unit: `activity`, `changes`, `chatPruning`, `modelChooser`, `modelRouting`, `skills`, `sideQuestion`, `extension`, and `steeringConsultSignoff` (`isYieldRequested`, `src/test/steeringConsultSignoff.test.ts:89`). e2e: `chat.e2e.test.ts`, `codex.e2e.test.ts`. UI: `ui`, `ui-side`, `ui-sessions`, `ui-models`, `ui-subagents`, `ui-team`, `ui-teamwork`, `ui-claude`, `ui-codex` (labels in `.vscode-test.mjs:84`-`:246`). Filter with `npx vscode-test --label unit --grep "<suite name>"` after `npm run compile && npm run compile-tests`. See the Test harness knowledge folder.
