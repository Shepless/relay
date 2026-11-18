# Fragile points and VS Code quirks

Each of these is a workaround in the code. Read the comment at the reference before changing anything near it. Read 2026-11-17 at v0.3.0, VS Code 1.146; updated 2026-11-18.

## Ordering and timing (the ones that break silently)

- **Snapshot before any permission answer.** Agents write right after an approval. `prepareAnswer` waits up to 3 s for VS Code to snapshot the files for their `externalEdit`; otherwise an instant approval lets the write land first and VS Code sees no change (`src/chat/TurnRouter.ts:154`). Covered by `src/test/changes.test.ts:273`.
- **`externalEdit` must settle before the response completes** (`src/chat/RelayChatParticipant.ts:263`).
- **Open editors must show the pre-turn content before VS Code snapshots it** during a replay; waits up to 3 s (`src/chat/RelayChatParticipant.ts:625`).
- **No replay while another turn runs**: the replay rewrites the file for a moment and could undo the other turn's edit (`src/chat/RelayChatParticipant.ts:575`).
- **End-of-turn cards are written just before the edit rows**, so VS Code keeps the lead's reply in view instead of folding it into "Completed N steps" (`src/chat/RelayChatParticipant.ts:129`).

## Rows and titles

- VS Code keeps a row's FIRST title. So: subagent blocks are drawn only once the name and task are known (`src/chat/RelayChatParticipant.ts:399`); the waiting row shows a clock time, not a counter (`src/chat/TurnActivity.ts:114`); a new tool call is drawn on the next tick with the title it has by then (`src/chat/TurnActivity.ts:57`).
- A changed title can add a second row inside a subagent block: rows there are drawn once (`src/chat/TurnActivity.ts:84`).

## Edits

- A file the user kept earlier in the chat stays "kept" after an `externalEdit` unless `textEdit(uri, true)` follows: that is `markEdited` (`src/chat/proposed.ts:92`).
- VS Code's Undo saves a file only while every buffer change came from the chat. A replayed edit breaks that, leaving the file dirty with the agent's content on disk; `ReplayedEditUndo` saves it (`src/chat/ReplayedEditUndo.ts:8`).
- `externalEdit` writes a deleted file back, and VS Code saves files itself when tracking starts: deletions and dirty buffers go to the diff card (`src/chat/RelayChatParticipant.ts:598`, `:227`).
- Agent-host chat sessions reject extension edits: native edits are off there (`src/chat/TurnRouter.ts:61`).

## Toolbar pickers and the model picker

- Relay's own option updates echo back as change events; re-applying them makes chats overwrite each other in a loop. Only values that differ are treated as the user's, with a loop breaker (`src/chat/RelayChatSessions.ts:234`, `:345`).
- Without the handler that names the source chat, VS Code applies a toolbar change to every open chat of the type (`src/chat/RelayChatSessions.ts:827`).
- VS Code creates a chat's input after its state, so a model switch is repeated at 750 ms and 2000 ms (`src/chat/RelayChatSessions.ts:419`).
- Picker items carry no description, slash command or icon on purpose: each changes what the picker shows or how `/feature <request>` is parsed (`src/chat/RelayChatSessions.ts:248`, `:285`).
- Not `kind: 'permissions'`: VS Code hides that picker in sessions locked to an extension agent (`src/chat/RelayChatSessions.ts:314`).
- VS Code learns a vendor's models only when asked; until then the chat type shows "No models available", so Relay asks at start and on change (`src/chat/RelayModel.ts:75`). Effort is Relay's own picker because VS Code keeps a model's effort itself (`src/chat/RelayModel.ts:32`).
- Model family matching is order-sensitive (`src/chat/ModelCatalog.ts:19`).

## Chat buttons and plan mode

- **No extension commands on `chat/input/status`.** In VS Code 1.146 the chat input toolbars run their commands with `{ widget: ChatWidget }` as the argument (`shouldForwardArgs: true`); serialising it for the extension host throws "Converting circular structure to JSON" in the renderer, so the click never reaches Relay and nothing is logged. Chat buttons live on `editor/title` (`resourceScheme == relay`, which passes the `relay:/<id>` Uri, `package.json:702`) and in a toolbar group's `commands` (passes `sessionResource`). Commands must also accept a Uri, a chat id, or nothing (keybinding, palette).
- **Claude Code 2.1+ answers read-only work as a plan file.** Read-only sessions run in its `plan` mode; it writes `~/.claude/plans/<slug>.md` and sends an empty `ExitPlanMode`, which Relay refuses, cancelling the turn. Relay hides those rows (`src/chat/RelayChatParticipant.ts:420`) and delivers the plan file as the agent's answer (`rescuedPlan`, `:379`, called at `:287`). The first prompt also tells read-only sessions to answer in chat (`READ_ONLY_ANSWER`, `src/core/SessionManager.ts:117`); side questions say the same in their prompt.

## Other

- "Skip" on the native permission prompt resolves the tool call with VS Code's own text instead of throwing (`src/chat/PermissionTool.ts:6`).
- VS Code reports the last text editor as active while a chat tab has focus; chat tabs are detected through `TabInputChat` (`src/chat/OpenChatAndSend.ts:5`). Sending into a chat waits for the tab, then 300 ms for focus (`:27`).
- Chat buttons each take their own line, so card choices are command links on one row (`src/chat/ActionRow.ts:6`).
