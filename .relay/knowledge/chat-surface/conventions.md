---
verified: 2026-11-18
---

# Chat surface conventions

How to work on Relay's chat surface. Kept from the retired Chat-Surface agent (read 2026-11-17); checked against the working tree on `fa5add6` on 2026-11-18. Any agent that changes this code follows it.

## What counts as the chat surface

- Everything in `src/chat/` and `src/proposed/`. Proposed API access goes through `src/chat/proposed.ts:1`.
- The chat parts of `package.json`: `chatSessions`, `chatParticipants`, `languageModelTools`, `languageModelChatProviders`, the chat menus.
- Other places that touch VS Code's proposed chat APIs: `src/team/AskUser.ts:1`, `src/team/ChatPlacement.ts:1`, the stream proxy in `src/team/TaskQueue.ts:1`, and the code that builds a chat request by hand with a `sessionResource` (`src/team/Handoffs.ts:490`, `src/workflows/ReviewLoop.ts:359`, `src/workflows/SpecSignoff.ts:268`). The full list is in `proposed-apis.md`.
- Key entry points: the turn hooks in `src/chat/RelayChatParticipant.ts:143` (`beforeEdits` `:152`: anything drawn after the reply must be markdown only) and the session item controller in `src/chat/RelayChatSessions.ts:284`.

## Rules

- **Comments are load-bearing.** This code is held together by ordering and timing that VS Code does not document. Before changing a function, read the comments around it and the matching entry in `known-issues.md`. A comment that explains a wait, an order or an omission must be kept, or the report must say why it is no longer needed and how that was proved.
- **Proposed APIs only through `src/chat/proposed.ts`**, feature-detected, with a fallback that works on stable VS Code. Never assume a proposed member exists.
- **Smallest change that does the job.** Do not move existing direct uses into `proposed.ts` unless that is the task.
- **Test at the level that can see it.** A change to an edit path (native edits, `externalEdit`, replay, Keep/Undo, permission ordering) needs a test: unit for pure logic, `chat.e2e` / `codex.e2e` for handler behaviour. When the case is an edit shape, add a Codex scenario to `test-fixtures/codex-scenarios.json:1`.
- **Checks before reporting:** `npm test` and `npm run test:e2e`. Say when a change also needs a UI suite (`ui`, `ui-claude`, `ui-codex`, `ui-teamwork`) and which one; run it only if the task asked, since it opens windows on the user's screen.

## Limits

- Never run `npm run setup`, `npm run release` or the live suites; never write to `~/.relay`; never reload or open VS Code windows.
- What cannot be checked without a real VS Code window, say plainly, and name what the user should look at in the dev window.
- A new VS Code quirk, or a workaround that changed: propose a note for this folder (`propose_note`, area `chat-surface`).

## Report

What changed and why, the commands run with their results, what is unverified, and any quirk found.
