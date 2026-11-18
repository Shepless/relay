---
verified: 2026-11-18
---

# Proposed VS Code chat APIs

Read 2026-11-18 from the working tree on top of `fa5add6` (v0.4.0). Relay enables four proposals (`package.json:7`): `chatParticipantAdditions`, `chatParticipantPrivate`, `chatSessionsProvider`, `chatProvider`. Typings for the first three are vendored in `src/proposed/`; `chatProvider` has none and is used through casts (`src/chat/RelayModel.ts:30`).

## Versions

- `engines.vscode` is `^1.146.0` (`package.json:20`). `warnIfUntestedVsCode` warns once per VS Code version that is not that minor (`src/extension.ts:823`, called at `:251`). So on VS Code 1.147 every user gets the "tested with 1.146.x" warning once (inferred from `isSameMinor`, `src/chat/proposed.ts:19`; not seen in a window).
- The vendored `.d.ts` files were last changed in `92eff20` (2026-10-28, "Target VS Code 1.143"). Compared on 2026-11-18, ignoring line endings (the vendored copies use CRLF), each is identical to VS Code's file at the tags `1.143.0`, `1.146.0` and `1.147.0`. `vscode.proposed.chatProvider.d.ts` is also the same at those three tags. So the typings are current for 1.147 and nothing needs refreshing. The doc comments at `src/chat/proposed.ts:13` and `:18` still say 1.143: stale text only.
- Identical typings do not prove identical behaviour: the quirks in `known-issues.md` come from VS Code's workbench code, which was not compared between 1.146 and 1.147.
- `@types/vscode` is declared `^1.85.0` (`package.json:923`) and resolves to 1.109.0, far older than the engine.
- Tests run against the VS Code installed on the machine (`useInstallation`, `.vscode-test.mjs:57`), so the proposed API under test is whatever is installed. On 2026-11-18 that was 1.146.0.
- The README tells users to keep `update.mode` manual, because a VS Code update can change these APIs (`README.md:91`).

## VS Code 1.147 (released 2026-11-18)

- No change to the four proposal files (see above).
- The release notes page was read through a summary on 2026-11-18. It lists no extension-authoring or proposed-API section for chat. User-facing items near Relay's surface, none checked in a window: scheduled requests and drafts in the Agents window, inline attachment pills in the chat input (experimental), model routers in the model picker for Copilot sessions, an LLM permission reviewer for tool confirmations.
- Not done: running the UI suites on 1.147. Until then the behaviour claims in this folder stand for 1.146 only.

## The wrapper: `src/chat/proposed.ts`

Feature-detects and wraps, with stable fallbacks:

- `hasChatSessions` (`:28`).
- `requestTurn` / `responseTurn` (`:41`, `:46`; `ChatRequestTurn2`, `ChatResponseTurn2`; the constructor gains parameters between releases).
- Native edits: `hasNativeEdits` (`:57`), `createFile` (`:62`), `pushTextEdits` (`:66`), `trackExternalEdit` (`:78`), `deleteAsAgentEdit` (`:98`, a file deletion through `workspaceEdit`), `markEdited` (`:118`).
- `pushThinking` (`:124`), `pushDiffs` (`:132`, `ChatResponseMultiDiffPart`), `pushToolCall` (`:158`, `ChatToolInvocationPart`).
- `hasSubagentParts` (`:204`) and `pushSubagent` (`:212`, `ChatSubagentToolInvocationData`); `hasTodoParts` (`:235`) and `pushTodoList` (`:243`, `ChatTodoStatus`).
- `isYieldRequested` (`:195`): `ChatContext.yieldRequested` from `chatParticipantPrivate`; false when the field is missing.
- `registerKnowledgeVariables` (`:269`): `#` completions of the project's Knowledge Packs through `participant.participantVariableProvider` (`ChatCompletionItem`, `ChatVariableLevel`); a picked pack arrives as a prompt reference with id `relay.knowledge:<name>` (read at `src/chat/RelayChatSessions.ts:190`). Without `ChatCompletionItem` it does nothing (typing `#pack` still pins through the prompt text).

`hasChatSessions()` can throw on first use when the proposal is not enabled, so callers also catch registration errors (`src/extension.ts:591`): on failure Relay falls back to the `@relay` participant only.

## Direct uses outside the wrapper (the README's "one file to fix", `README.md:92`, is not accurate)

When VS Code changes a proposal, check all of these:

1. `src/chat/RelayChatSessions.ts`: the whole `chatSessionsProvider` surface: `createChatSessionItemController` (`:284`), `getChatSessionInputState` and `createChatSessionInputState` (`:620`, `:632`), `newChatSessionItemHandler` (`:641`), `ctx.chatSessionContext` (`:737`), `registerChatSessionContentProvider` (`:1094`). It also reads `untitledSessionResource`, which is not in the typings (`:580`), still implements `provideHandleOptionsChange` (`:1105`), deprecated in the typings (`src/proposed/vscode.proposed.chatSessionsProvider.d.ts:561`), and sets the deprecated `isUntitled` on the context it builds for a background task (`:1160`; it no longer reads it). Guarded as a whole by `hasChatSessions()` plus try/catch.
2. `src/chat/RelayModel.ts`: `isUserSelectable` (`:30`) and `targetChatSessionType` (`:35`) from `chatProvider`, by cast.
3. `src/team/AskUser.ts:28`: `ChatQuestion`, `ChatQuestionType`, `stream.questionCarousel`, with runtime checks.
4. `src/chat/PermissionTool.ts:52`: `presentation: 'hiddenAfterComplete'`.
5. `sessionResource`: read from the request by cast at `src/chat/RelayChatParticipant.ts:215` and from a command argument at `src/chat/SideQuestion.ts:83`; kept on the turn (`src/chat/TurnRouter.ts:40`, tested for agent-host at `:88`); copied onto requests built by hand in `src/team/Handoffs.ts:490`, `:567`, `:654`, `:1012`, `:1026`, `src/workflows/ReviewLoop.ts:359` and `src/workflows/SpecSignoff.ts:268`.
6. `src/team/TaskQueue.ts:241`: a hardcoded set of proposed stream method names its background stream hides.
7. `vscode.TabInputChat` (not in the typings) in `src/chat/OpenChatAndSend.ts:7`, `src/team/ChatPlacement.ts:10` and `src/extension.ts:668`.

New uses belong in `proposed.ts`. Moving the existing ones there is a reasonable clean-up, not yet done.

## When VS Code updates: a checklist

1. Compare the three proposal files with the new release's `src/vscode-dts/` (strip `\r` from the vendored copies first, or every line differs) and refresh `src/proposed/` when they differ.
2. Fix `proposed.ts`, then the seven places above.
3. Bump `engines.vscode` and the comments at `src/chat/proposed.ts:13` and `:18`.
4. Run `npm test`, `npm run test:e2e`, then the UI suites that touch the real Chat view (`ui`, `ui-claude`, `ui-codex`) on the new VS Code.

## Sources

- `src/chat/`, `src/proposed/`, `src/extension.ts`, `package.json`, `.vscode-test.mjs`: working tree on `fa5add6`, read 2026-11-18.
- https://github.com/microsoft/vscode/tree/1.147.0/src/vscode-dts (also tags `1.143.0` and `1.146.0`), the four `vscode.proposed.chat*.d.ts` files, fetched and compared 2026-11-18.
- https://api.github.com/repos/microsoft/vscode/releases/latest : tag `1.147.0`, published 2026-11-18, read 2026-11-18.
- https://code.visualstudio.com/updates/v1_147 : read 2026-11-18 through a summary, not in full.
