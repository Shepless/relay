---
title: Parallel Hand-Offs across Repositories
milestone: v0.6
slice: 07
lanes: [src/team/**, resources/handoff-mcp.js, test-fixtures/**, src/test/**]
agreed-hash: 3930c#e5400358
---

# Parallel Hand-Offs across Repositories

## Summary

`handoff_parallel` learns to put each shard in its own repository's worktree, on the core of slice 06.

- The tool (`resources/handoff-mcp.js`): each entry of `handoffs` may carry `repo`, the name of a folder of the open workspace. The names are listed in the tool's description when more than one folder is open; they come with the roster the script already fetches. A call with any `repo` goes to the hub's `/parallel` route, as calls with `owns` or `integrate` do.
- The hub (`parallelHandoff`, `src/team/Handoffs.ts:682`): the folders come from a provider, the open workspace's folders by default, so a test can supply its own. `resolveSwarmRepos` and the per-repository lane check run before any worktree is made. A shard that may edit gets a worktree of its repository; a read-only shard gets a session whose working folder is its repository's folder. A shard without `repo` works where the caller works, as today.
- Only the hub chooses a folder. The `/handoff` route ignores a `repo` or any path in a request's body, so a single hand-off cannot be pointed at another folder.
- Integration with `integrate: true` goes through `integrateRepos`, grouped by repository, and still never happens from a chat that is not on Auto-approve. Files that were merged are added to the turn's delegated paths under their own repository.
- The report names each shard's repository, and the journal's `handoff.request` and `handoff.session` events carry `repo` (the folder's name, clipped like a title).

The fake agent gets one scenario above the file-edit fallback, `in parallel across: <repo>> <Agent>: <task> | <repo>> <Agent>: <task>`, which calls `/parallel` with a `repo` per shard, `owns` and `integrate`. It stands for a lead on a real runner calling `handoff_parallel` with `repo`.

A new tool argument reaches git and a shell check in another folder: Security reviews this slice.

Deliberately left out: receipts, ledger check items and verification for such runs (slice 08); a repository per lane in roadmap and spec files, whose `lanes` stay plain globs; the Run Theater and the Changes tab, which show these hand-offs as they show any other.

## Acceptance

- [ ] End to end with the fake agents (`src/test/chat.e2e.test.ts`): two git repositories built in temporary folders are given to the hub's folder provider through a test hook on `RelayExtensionApi`; the new scenario runs one editing shard in each; each file is changed on a branch of its own repository's worktree, and with `integrate` both repositories end with the merge and no worktree left. The temporary repositories are removed in teardown.
- [ ] The same run from a chat that is not on Auto-approve merges nothing and keeps both worktrees.
- [ ] An unknown `repo` refuses the whole call before any worktree exists (none under the test's `RELAY_HOME`), and the refusal lists the allowed names.
- [ ] A `/handoff` request whose body carries `repo` or a path runs in the caller's folder, exactly as without it.
- [ ] A read-only shard with `repo` gets a session whose working folder is that folder and no worktree.
- [ ] A call without any `repo` behaves as in v0.5: the existing parallel and lane tests pass unchanged.
- [ ] The tool is tested by running it: `resources/handoff-mcp.js` is started over stdio as in `src/test/handoffWait.test.ts`; its `handoff_parallel` schema has `repo`, its description lists the folder names the hub gives it, and a call with `repo` reaches `/parallel`.
- [ ] The journal's `handoff.session` events of the run carry each shard's folder name and no path.
- [ ] `npm test` and `npm run test:e2e` pass.
- [ ] To look at in the dev window, since no suite opens a window with several folders: open a workspace with two repositories, ask Lead for a parallel hand-off with one shard in each, and check that the report names both repositories and each has its own worktree branch.
