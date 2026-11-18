---
verified: 2026-11-18
---

# Fragile points and VS Code quirks

Each of these is a workaround in the code. Read the comment at the reference before changing anything near it. Code read 2026-11-18 from the working tree on top of `fa5add6` (v0.4.0). The VS Code behaviour was seen on VS Code 1.146 (the version installed on 2026-11-18); none of it was re-checked on 1.147, released that day.

## Ordering and timing (the ones that break silently)

- **Snapshot before any permission answer.** Agents write right after an approval. `prepareAnswer` waits up to 3 s for VS Code to snapshot the files for their `externalEdit`; otherwise an instant approval lets the write land first and VS Code sees no change (`src/chat/TurnRouter.ts:188`, the wait at `:209`). Covered by `src/test/changes.test.ts:308`.
- **`externalEdit` must settle before the response completes** (`src/chat/RelayChatParticipant.ts:320`).
- **Open editors must show the pre-turn content before VS Code snapshots it** during a replay; waits up to 3 s (`src/chat/RelayChatParticipant.ts:763`, `documentShows` `:833`). A file whose editor did not reload gets a diff card.
- **No replay while another turn runs**: the replay rewrites the file for a moment and could undo the other turn's edit (`src/chat/RelayChatParticipant.ts:692`).
- **Anything drawn after the agent's reply must be markdown only.** VS Code folds every response part before a turn's last non-markdown part (a `ChatResponseMultiDiffPart` or an anchor included) into "Completed N steps", which would hide the reply. So: `TurnState.ending` is set when the prompt returns (`src/chat/RelayChatParticipant.ts:316`) and from then on diff cards are markdown with Keep / Undo / Open diff links (`reportEdits(..., afterReply)` `:860`, `:876`; file links as plain markdown, `:892`); the `beforeEdits` writer runs just before the end-of-turn edit rows and writes markdown only (`:146`, called at `:325`; `writeEndOfTurn`, `src/chat/RelayChatSessions.ts:912`). Cards drawn during the turn, and a hand-off's cards inside its block, are still `ChatResponseMultiDiffPart`.

## Rows and titles

- VS Code keeps a row's FIRST title. So: a runner's own subagent block is drawn only once its name and task are known (`src/chat/RelayChatParticipant.ts:505`); the waiting row shows a clock time, not a counter (`src/chat/TurnActivity.ts:119`); a new tool call is drawn on the next tick with the title it has by then (`src/chat/TurnActivity.ts:60`).
- A changed title can add a second row inside a subagent block: rows there are drawn once (`src/chat/TurnActivity.ts:89`).

## Edits

- A file the user kept earlier in the chat stays "kept" after an `externalEdit` unless `textEdit(uri, true)` follows: that is `markEdited` (`src/chat/proposed.ts:110`). Only `acceptAgentEdits` sets an entry back to modified.
- **An `externalEdit` must never cover a file whose snapshot already equals the agent's result.** `startExternalEdits` pushes a `<vscode_codeblock_uri isEdit>` code block before its callback runs; when no edit is computed, nothing uses that block and it shows as raw text once the turn is complete (read in VS Code 1.146's `workbench.desktop.main.js`, 2026-11-17). So: a tool call that wrote before reporting is not tracked while running (`src/chat/RelayChatParticipant.ts:544`), an unchanged file is not replayed (`:735`), and an editor still showing the agent's result sends the file to a diff card (`:763`).
- **Deletions are tracked natively at turn end.** The file is put back for a moment and deleted again through `stream.workspaceEdit([{ oldResource }])` (`replayDeletions`, `src/chat/RelayChatParticipant.ts:804`; `deleteAsAgentEdit`, `src/chat/proposed.ts:98`). VS Code reads the file from disk first and skips one that is already gone, so the file must exist when VS Code gets to it. A file that cannot be put back (its folder is gone) or is still there after 3 s gets a diff card, and the agent's deletion is left on disk (`:808`, `:821`).
- VS Code saves a file itself when an `externalEdit` starts tracking it: such a save is not counted as the user's (`src/chat/RelayChatParticipant.ts:269`). A file with unsaved editor changes is never replayed; it gets a diff card (`:736`).
- VS Code's Undo saves a file only while every buffer change came from the chat. A replayed edit breaks that, leaving the file dirty with the agent's content on disk; `ReplayedEditUndo` saves it (`src/chat/ReplayedEditUndo.ts:8`, noted at `src/chat/RelayChatParticipant.ts:786`).
- Agent-host chat sessions reject extension edits: native edits are off there (`src/chat/TurnRouter.ts:76`, `:88`).
- A runner's own files (`~/.claude/plans`) and hand-off worktrees are never the chat's edits: no `externalEdit` and no native write for them (`src/chat/RelayChatParticipant.ts:539`, `src/chat/TurnRouter.ts:170`).

## Toolbar pickers and the model picker

- Relay's own option updates echo back as change events; re-applying them makes chats overwrite each other in a loop. Only values that differ from what was last shown are treated as the user's (`src/chat/RelayChatSessions.ts:304`, `:490`), with a loop breaker on repeated sets (`:442`).
- Without the handler that names the source chat, VS Code applies a toolbar change to every open chat of the type (`src/chat/RelayChatSessions.ts:1103`).
- VS Code creates a chat's input after its state, so a model switch is repeated at 750 ms and 2000 ms (`src/chat/RelayChatSessions.ts:527`).
- Picker items carry no description, slash command or icon on purpose: each changes what the picker shows or how `/feature <request>` is parsed (`src/chat/RelayChatSessions.ts:50`, `:319`, `:358`). Thoroughness items put their detail in the tooltip for the same reason.
- Not `kind: 'permissions'`: VS Code hides that picker in sessions locked to an extension agent (`src/chat/RelayChatSessions.ts:410`).
- VS Code shows only the pickers that have a value for an existing session (`src/chat/RelayChatSessions.ts:1099`).
- A toolbar group's command is called with `{ inputState, sessionResource }` instead of its declared arguments (`src/chat/RelayChatSessions.ts:1134`).
- VS Code learns a vendor's models only when asked; until then the chat type shows "No models available", so Relay asks at start and on change (`src/chat/RelayModel.ts:75`). Effort is Relay's own picker because VS Code keeps a model's effort itself (`src/chat/RelayModel.ts:32`).
- Model family matching is order-sensitive (`src/chat/ModelCatalog.ts:19`).

## Chat buttons and plan mode

- **No extension commands on `chat/input/status`.** In VS Code 1.146 the chat input toolbars run their commands with `{ widget: ChatWidget }` as the argument (`shouldForwardArgs: true`); serialising it for the extension host throws "Converting circular structure to JSON" in the renderer, so the click never reaches Relay and nothing is logged. Chat buttons live on `editor/title` (`resourceScheme == relay`, which passes the `relay:/<id>` Uri, `package.json:698`) and in a toolbar group's `commands` (passes `sessionResource`). Commands must also accept a Uri, a chat id, or nothing (keybinding, palette): see `SideQuestions.open` (`src/chat/SideQuestion.ts:73`).
- **Claude Code 2.1+ answers read-only work as a plan file.** Read-only sessions run in its `plan` mode; it writes `~/.claude/plans/<slug>.md` and sends an empty `ExitPlanMode`, which Relay refuses (`src/handlers/PermissionHandler.ts:69`), cancelling the turn. Relay hides those rows (`src/chat/RelayChatParticipant.ts:442`) and delivers the plan, or the plan file, as the agent's answer (`rescuedPlan` `:400`, called at `:301`). The first prompt also tells read-only sessions to answer in chat (`READ_ONLY_ANSWER`, `src/core/SessionManager.ts:118`); side questions say the same in their prompt.

## Messages to a busy chat

- **A message sent while the chat's turn runs does not start a second turn.** It is queued as a steering note for the next turn boundary, with an Interrupt now link (`src/chat/RelayChatSessions.ts:794`); without steering the user is told to wait.
- **A leftover steering note gets one more turn, except when VS Code asked the request to yield** (`ChatContext.yieldRequested`, read through `isYieldRequested`, `src/chat/proposed.ts:195`; used at `src/chat/RelayChatSessions.ts:1047`). On yield the user's next message arrives as a request of its own and takes the note. Inferred from the code and its comment; not seen in a window during this read.

## Other

- "Skip" on the native permission prompt resolves the tool call with VS Code's own text instead of throwing (`src/chat/PermissionTool.ts:6`, handled at `src/chat/TurnRouter.ts:284`).
- VS Code reports the last text editor as active while a chat tab has focus; chat tabs are detected through `TabInputChat` (`src/chat/OpenChatAndSend.ts:5`). Sending into a chat waits for the tab, then 300 ms for focus (`:27`).
- Chat buttons each take their own line, so card choices are command links on one row (`src/chat/ActionRow.ts:6`). A background task's stream gets real buttons instead (`:11`).
- A stop pressed while the runner is still connecting is honoured before the prompt is sent: a cancel sent earlier finds nothing to cancel (`src/chat/RelayChatParticipant.ts:289`).
