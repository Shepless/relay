# Chat surface: files and flows

Read 2026-11-17 at v0.3.0; updated 2026-11-18 for 0.4.0 (knowledge pins, `editor/title` buttons).

## Files in `src/chat/`

- `RelayChatParticipant.ts`: the `@relay` participant and `runTurn` (`:180`), the engine that renders ACP updates (`renderUpdate` `:309`) and reconciles file edits.
- `RelayChatSessions.ts`: the "relay" chat session type: toolbar pickers, instance claiming, routing across models and runners, workflows, background chats, saving. `sessionHandler` is at `:617`.
- `RelayChatStore.ts`: one JSON file per chat under `<storageUri>/relay-chats`, atomic temp-file rename, a tombstone set so a running turn cannot bring back a deleted chat.
- `ChatTranscript.ts`: `recordTurn` (what is saved of a turn) and `historyOf` (rebuilds history for a reopened chat, `:51`).
- `TurnRouter.ts`: session id -> active turn; routes `fs/write_text_file` to native edits (`:130`); `prepareAnswer` (`:160`) and permission prompts (`:181`).
- `TurnActivity.ts`: a one-second ticker that delays drawing tool rows until their title settles and shows a waiting row after 60 s of quiet.
- `TeamTurn.ts`: runs a turn across fallback routes (`runOnRoutes` `:41`), catch-up prompts, the end-of-turn team summary, follow-up chips.
- `RelayModel.ts` and `ModelCatalog.ts`: the `relay` language-model vendor that fills VS Code's model picker in Relay chats.
- `ChatImporter.ts` and `ChatPruning.ts`: list and replay sessions made outside Relay (the runner's own CLI), prune stale ones.
- `PermissionTool.ts`: the internal `relay_permission` tool that shows VS Code's native Allow/Skip.
- `ReplayedEditUndo.ts`: saves a file when VS Code's Undo left it dirty after a replayed edit.
- `SideQuestion.ts`: read-only side questions on a forked session (or, on runners without `session.fork`, a new session given the recent turns and the running request). `latestActiveChat` picks the chat when none is given, counting a chat still in its first turn.
- `KnowledgeSelection.ts`: the Knowledge Packs pinned onto Relay chats (shared by every chat, kept until unpinned). Drawn as the toolbar's Knowledge group (`src/chat/RelayChatSessions.ts:381`); set by `relay.knowledge.pin` (`src/extension.ts:546`) and the Knowledge view; sent to `resolveKnowledge` as `explicitAreas` with any `#pack` prompt references.
- `ActionRow.ts`, `OpenChatAndSend.ts`, `ChatGroups.ts`, `Skill*.ts`: card links, open-a-chat-and-submit, picker ids, skills.

Used from outside: `src/extension.ts`, `src/team/Handoffs.ts` (`TurnRouter`, `runOnRoutes`, `pushSubagent`), `src/handlers/FileSystemHandler.ts`, `src/core/ConnectionManager.ts`, and every module that shows a card (`actionRow`).

## `package.json` pieces

`chatSessions` type `relay` with workflow and agent slash commands gated by the context keys `relay.workflows` and `relay.agentCommands` (`package.json:68`); `chatParticipants` `relay.agent` (`:229`); `languageModelTools` `relay_permission` (`:41`); `languageModelChatProviders` vendor `relay` hidden with `when: false` (`:879`); `editor/title` buttons on Relay chat tabs (`when: resourceScheme == relay`, `package.json:702`): `relay.sideQuestion` and `relay.toggleTeam*`. Not `chat/input/status`: see known-issues. Side questions are also in the Agent picker's commands and the Team panel. Card commands (`relay.permission.answer`, `relay.workflow.gate`, `relay.review.*`, `relay.remote.answer`) are registered in code only.

## Storage, reload, replay

- Before a turn: the chat is saved with `pendingPrompt` set, so a reload mid-turn keeps it (`src/chat/RelayChatSessions.ts:682`). After: the recorded turn is pushed and `pendingPrompt` cleared (`:790`).
- Reopening a chat rebuilds history from the JSON only (`provideChatSessionContent` `:819`); the runner is not reconnected until the next message, which prefers `session/resume` over `session/load` (`restoreSession` `:551`).
- A leftover `pendingPrompt` shows as "still working" or "cut off" (`src/chat/ChatTranscript.ts:69`).
- Pending changes survive a reload (workspace state plus blobs); `ReplayedEditUndo` state does not.

## The four edit paths

1. Client writes (`fs/write_text_file`): `TurnRouter.nativeWrite` -> `textEdit` (`src/chat/TurnRouter.ts:130`).
2. Runner edit tool calls: wrapped in `externalEdit` for the tool's lifetime, then `markEdited` (`src/chat/RelayChatParticipant.ts:431`, `:493`).
3. Edits nobody announced (shell commands, write-first runners such as Codex): found at turn end by diffing a git snapshot, then replayed as an `externalEdit` (`reportUntrackedEdits` `:544`, `replayAsExternalEdit` `:602`). Not while another turn runs.
4. Fallback diff card with Keep / Undo / Open diff backed by `ChangeTracker` (`reportEdits` `:677`): deletions, dirty buffers, `relay.chat.nativeEdits` off, concurrent turns, background tasks.

## Permission prompts

`PermissionHandler.requestPermission` (`src/handlers/PermissionHandler.ts:31`): read-only sessions are rejected first; then `TurnRouter.prepareAnswer` ALWAYS runs, auto-approved requests included; then auto-approve (setting or the chat's picker); then, in order of preference, the native confirmation through `PermissionTool`, a markdown action row (no tool token: workflow stages, background tasks), or a window QuickPick (no active turn).

## Tests for this area

Unit: `activity`, `changes`, `chatPruning`, `modelChooser`, `modelRouting`, `skills`, `extension`. e2e: `chat.e2e.test.ts`, `codex.e2e.test.ts`. UI: `ui`, `ui-side`, `ui-sessions`, `ui-models`, `ui-subagents`, `ui-team`, `ui-teamwork`, `ui-claude`, `ui-codex`. Filter with `npx vscode-test --label unit --grep "<suite name>"` after `npm run compile && npm run compile-tests`. See the Test harness knowledge folder.
