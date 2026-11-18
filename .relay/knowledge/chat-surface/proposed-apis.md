# Proposed VS Code chat APIs

Read 2026-11-17 at v0.3.0. Relay enables four proposals (`package.json:7`): `chatParticipantAdditions`, `chatParticipantPrivate`, `chatSessionsProvider`, `chatProvider`. Typings for the first three are vendored in `src/proposed/`; `chatProvider` has none and is used through casts (`src/chat/RelayModel.ts:32`).

## Versions

- `engines.vscode` is `^1.146.0` (`package.json:20`). `warnIfUntestedVsCode` warns once per VS Code version that is not that minor (`src/extension.ts:546`).
- The vendored `.d.ts` files were taken from VS Code 1.143; the doc comment at `src/chat/proposed.ts:13` still says 1.143. Uncertain whether the typings were refreshed for 1.146.
- `@types/vscode` resolves to 1.109, far older than the engine.
- Tests run against the VS Code installed on the machine, so the proposed API under test is whatever is installed (`.vscode-test.mjs:18`).
- The README tells users to keep `update.mode` manual, because a VS Code update can change these APIs.

## The wrapper: `src/chat/proposed.ts`

Feature-detects and wraps, with stable fallbacks: `hasChatSessions` (`:28`), `requestTurn` / `responseTurn` (`ChatRequestTurn2`, `ChatResponseTurn2`; the constructor gains parameters between releases, `:40`), native edits (`hasNativeEdits`, `createFile`, `pushTextEdits`, `trackExternalEdit`, `markEdited`), `pushThinking`, `pushDiffs` (`ChatResponseMultiDiffPart`), `pushToolCall` (`ChatToolInvocationPart`), `pushSubagent` (`ChatSubagentToolInvocationData`), `pushTodoList`, and `registerKnowledgeVariables` (`:256`): `#` completions of the project's Knowledge Packs through `participant.participantVariableProvider` (`ChatCompletionItem`, `ChatVariableLevel`); a picked pack arrives as a prompt reference with id `relay.knowledge:<name>`. Without `ChatCompletionItem` it does nothing (typing `#pack` still pins through the prompt text).

`hasChatSessions()` can throw on first use when the proposal is not enabled, so callers also catch registration errors (`src/extension.ts:432`): on failure Relay falls back to the `@relay` participant only.

## Direct uses outside the wrapper (the README's "one file to fix" is not accurate)

When VS Code changes a proposal, check all of these:

1. `src/chat/RelayChatSessions.ts`: the whole `chatSessionsProvider` surface (`createChatSessionItemController` `:213`, input state `:512`-`:533`, `registerChatSessionContentProvider` `:818`). Also reads an undocumented `untitledSessionResource` (`:472`) and still uses the deprecated `provideHandleOptionsChange` (`:829`) and `isUntitled` (`:881`). Guarded as a whole by `hasChatSessions()` plus try/catch.
2. `src/chat/RelayModel.ts:30`: `isUserSelectable` and `targetChatSessionType` (`chatProvider`), by cast.
3. `src/team/AskUser.ts:28`: `ChatQuestion`, `ChatQuestionType`, `stream.questionCarousel`, with runtime checks.
4. `src/chat/PermissionTool.ts:52`: `presentation: 'hiddenAfterComplete'`.
5. `sessionResource` read by cast: `src/chat/RelayChatParticipant.ts:188`, `src/chat/TurnRouter.ts:70`, `src/team/Handoffs.ts:374`, `src/chat/SideQuestion.ts:60`.
6. `src/team/TaskQueue.ts:219`: a hardcoded set of proposed stream method names its background stream hides.
7. `vscode.TabInputChat` (undocumented) in `src/chat/OpenChatAndSend.ts:7` and `src/team/ChatPlacement.ts:10`.

New uses belong in `proposed.ts`. Moving the existing ones there is a reasonable clean-up, not yet done.

## When VS Code updates: a checklist

1. Diff the three proposal files against the new VS Code release's `src/vscode-dts/` and refresh `src/proposed/`.
2. Fix `proposed.ts`, then the seven places above.
3. Bump `engines.vscode` and the comment at `src/chat/proposed.ts:13`.
4. Run `npm test`, `npm run test:e2e`, then the UI suites that touch the real Chat view (`ui`, `ui-claude`, `ui-codex`).
