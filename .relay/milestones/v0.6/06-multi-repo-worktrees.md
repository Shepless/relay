---
title: Multi-Repo Worktrees and Integration
milestone: v0.6
slice: 06
lanes:
  [
    src/team/Worktrees.ts,
    src/test/multiRepoSwarm.test.ts,
    src/test/swarmLanes.test.ts,
    .vscode-test.mjs,
  ]
agreed-hash: 3950c#e73b6573
---

# Multi-Repo Worktrees and Integration

## Summary

The core of swarms across repositories, in `src/team/Worktrees.ts` beside the single-repository code it extends (`createWorktree`, `findLaneOverlaps`, `integrateWorktrees`). No hub, tool or chat is touched (slice 07 wires it), and with one repository everything behaves as in v0.5.

- `resolveSwarmRepos(folders, shards)`: each shard's `repo` is matched against the names of the folders it is given (the open workspace's folders, by decision 5 of the milestone roadmap). A `repo` value is only ever compared with those names and never joined into a path. Refused, with the allowed names listed: a name that is not a folder's, a name shared by two folders, a name that is not plain (`^[A-Za-z0-9._ -]{1,64}$`), and, for a shard that may edit, a folder that is not in a git repository. The result gives each shard its folder and its repository's top folder with links resolved.
- Lanes per repository: `owns` globs stay relative to the shard's own repository, and overlap is checked only between shards of the same repository. Two folders inside one repository share its top folder and are compared.
- `integrateRepos(groups, options)`: integration across repositories in fixed steps. A lane violation in any repository refuses everything. Every repository must be clean before any merge. Each repository's check is resolved from that repository (`resolveProjectCheck`) before any merge, so no shard can choose it. Then all branches are merged; a conflict anywhere aborts and resets every repository to the commit it started from. Then each repository's check runs, one after another; a failed check leaves the merges in place and names the repository, as the single-repository path does today. Worktrees and branches are removed only when everything passed. `integrateWorktrees` stays, as the one-repository case.
- `worktreeBrief` names the repository an agent is working in.

Worktrees stay under the Relay folder (`relayDir()/worktrees/<repo key>/`), which already keeps repositories apart.

This is path handling for more than one repository and a shell check run in each: Security reviews this slice.

Deliberately left out: the `repo` argument of `handoff_parallel` and everything in the hub (slice 07); repositories outside the open workspace (open question 5); undoing other repositories' merges when one repository's check fails; submodules; a base branch per repository; pushing.

## Acceptance

- [ ] `src/test/multiRepoSwarm.test.ts` (new, added to the `unit` list in `.vscode-test.mjs`) builds its git repositories in temporary folders and runs with the test's own `RELAY_HOME`; nothing is written to `~/.relay`.
- [ ] `resolveSwarmRepos` refuses an unknown name, a duplicate name, a name holding `/` or `..`, and a folder outside any git repository for a shard that may edit; an absolute path given as `repo` is refused as an unknown name and reaches no file call.
- [ ] The same `owns` glob in two different repositories is accepted; in two shards of one repository it is refused, also when the two shards name different folders of that one repository.
- [ ] Two repositories with one shard each integrate: both branches merged, each repository's own check run once in its own folder (two different `check-command:` lines prove which ran where), worktrees and branches removed.
- [ ] A merge conflict in the second repository leaves both repositories at the commits they started from, with no merge in progress.
- [ ] A dirty checkout in either repository refuses integration before any merge in the other.
- [ ] A failing check in one repository gives `ok: false`, names that repository, keeps every worktree, and reports the other repository's check as passed.
- [ ] An out-of-lane edit in one repository refuses integration in all of them.
- [ ] The existing tests in `src/test/swarmLanes.test.ts` and `src/test/gitWorktrees.test.ts` pass with at most additions; `npm test` passes.
