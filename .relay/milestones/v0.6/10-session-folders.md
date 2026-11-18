---
title: Sessions Follow Their Chat's Folder
milestone: v0.6
slice: 10
lanes: [src/core/SessionManager.ts, src/team/Handoffs.ts, src/team/Worktrees.ts, src/workflows/AcceptanceVerify.ts, src/chat/RelayChatSessions.ts, src/test/sessionFolders.test.ts, .vscode-test.mjs]
agreed-hash: 4363c#36b03480
---

# Sessions Follow Their Chat's Folder

## Summary

A chat can run in a folder other than the workspace (`StoredChat.sessionCwd`), and from slice 11 every slice run does: it runs in its own worktree. Today only some sessions follow. Parallel shards, consults, review loops and workflow stages take their caller's folder; a sequential hand-off (`subSession`, `src/team/Handoffs.ts:1132`) and `startNewSession` (`src/core/SessionManager.ts:516`) use the workspace folder, and the acceptance verifier (`src/workflows/AcceptanceVerify.ts:223`) reads specs and code from one root. So a slice run would build in one folder and hand off or verify in another. This slice makes every session follow its chat.

**The folder is Relay's to say.** `subSession` takes it from `sessionManager.getSession(from.sessionId)?.cwd`, on the server side. No tool gains a folder argument and `resources/handoff-mcp.js` is not touched. `startNewSession`, including the first connect of a runner (`connectToAgent`), takes the folder of the chat it is started for.

**Reuse needs the same folder.** An existing sub-session is reused only when its folder equals the caller's; otherwise a new one is made.

**Fail closed.** When a chat's `sessionCwd` is no longer a folder on disk, the turn or hand-off is refused with a message that names it. Relay never falls back to the first workspace folder: work meant for a slice branch must not land in the main checkout. A chat without `sessionCwd` uses the workspace folder, as today.

**Read-only stays first.** A read-only agent's session is locked before its first prompt in whichever folder it runs; the order in `SessionManager` does not change.

**Two roots in the verifier.** `runAcceptanceVerify` takes `roadmapRoot` (where the spec and knowledge are read, uncommitted edits included) apart from `codeRoot` (the session folder: the tree stamp, the project check and every evidence path are taken and confined there). Both default to the workspace folder, so a plain chat behaves as before.

**Relay's links stay out of git.** A worktree gets `node_modules` and `.venv` as symbolic links, and a `.gitignore` line `node_modules/` does not match a link, so the link shows as untracked. Relay adds the anchored names it linked to the repository's exclude file, found with `git rev-parse --git-path info/exclude` and never built by hand: in a linked worktree `.git` is a file, and the exclude file is the repository's shared one. Each name is added once. Before an integration merge or a worktree removal Relay removes its own links, so `integrateWorktrees` also works when the caller's folder is itself a slice worktree.

Deliberately left out: any change to sessions that already follow; a folder argument on any tool; choosing among several workspace folders (slice 07).

## Acceptance

- [ ] `src/test/sessionFolders.test.ts` (new, added to the `unit` list in `.vscode-test.mjs`) works on temporary folders and git repositories it builds: a sequential hand-off from a chat whose session runs in folder X creates the sub-session in X, and `resources/handoff-mcp.js` is byte for byte unchanged.
- [ ] A sub-session in the same folder is reused; the same agent called from a chat in another folder gets a new session.
- [ ] `startNewSession` and a runner's first connect use the chat's folder, not the workspace folder.
- [ ] A `sessionCwd` that no longer exists refuses the turn and the hand-off: no session is created, the message names the folder, and nothing is written in the workspace folder.
- [ ] A read-only agent running in another folder is refused a write before any auto-approve, as in the workspace folder.
- [ ] The verifier, given a `roadmapRoot` and a different `codeRoot`, reads an uncommitted spec from the first, stamps and checks the second, and marks evidence that points outside `codeRoot` as `unknown`.
- [ ] In a new worktree with linked `node_modules`, `git status --porcelain` is empty and `treeStamp` is the same with and without the link. The exclude file is the one `git rev-parse --git-path info/exclude` names, and a second worktree adds no second line.
- [ ] `integrateWorktrees` called with a linked worktree as the caller's folder merges the shards and runs the check there; a shard worktree holding only Relay's links counts as clean and is removed without force.
- [ ] `npm test` and `npm run test:e2e` pass.
