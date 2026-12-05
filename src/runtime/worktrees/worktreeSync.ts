import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import type { Worktree } from '../../shared/contracts/worktrees';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import type { WorktreesHost } from './worktreesTypes';
import { links as linksIn } from './worktreeCreate';
import { gitSaid, stage } from './worktreeMerge';

// Keeping a build copy in step: what it changed, what it holds that is not merged, committing its work, and bringing
// the project's latest into it (moved from Worktrees.ts).

/** What the run changed: the worktree as it is now against where it started, untracked files included. */
export async function diff(host: WorktreesHost, id: string): Promise<Outcome<FileChange[]>> {
  const worktree = host.get(id);
  if (!worktree || worktree.state !== 'ready' || !worktree.baseTree) {
    return refuse('not_found', `worktree ${id} is not ready`);
  }
  const now = await host.deps.changes.snapshot(worktree.path, { worktreeId: id });
  // (Relay's folder is never a job's work: see relayOut)
  return now ? ok((await host.deps.changes.diff(worktree.path, worktree.baseTree, now)).filter((file) => !file.path.replace(/\\/g, '/').startsWith('.relay/'))) : refuse('conflict', 'the worktree could not be read');
}

/** True when the worktree holds work that is not in the checkout it came from: uncommitted changes, or commits not merged. */
export async function hasUnmergedWork(host: WorktreesHost, id: string): Promise<boolean> {
  const left = await host.unmerged(id);
  return !!left && (left.commits > 0 || left.files.length > 0);
}

/**
 * What a copy holds that is not in the checkout it came from: its uncommitted files (Relay's own links, such
 * as node_modules, are not work) and how many of its commits are not merged. With no commits left, its branch
 * is in the project (merged by an agent, say) and the files are all that is still to add. Asked of git directly
 * rather than by snapshotting the copy: this is asked every few seconds while Relay tidies up.
 */
export async function unmerged(host: WorktreesHost, id: string): Promise<{ files: string[]; commits: number; /** Commits made on its branch since it began, merged or not. */ made: number } | undefined> {
  const worktree = host.get(id);
  if (!worktree || worktree.state !== 'ready') {
    return undefined;
  }
  const links = linksIn(host, worktree);
  const dirty = await host.deps.git.run(worktree.path, ['status', '--porcelain', '-z', '--untracked-files=all']);
  const entries = dirty.stdout.split('\0').filter(Boolean);
  const files: string[] = [];
  for (let at = 0; at < entries.length; at++) {
    const file = entries[at].slice(3).replace(/\\/g, '/');
    // (a rename or copy is followed by its old name, which is not a file of its own)
    if (/^[RC]/.test(entries[at])) {
      at++;
    }
    // (Relay's folder is never a job's work: it goes to the project's own when the job is committed)
    if (!file.startsWith('.relay/') && !links.some((link) => file === link || file.startsWith(`${link.replace(/\/$/, '')}/`))) {
      files.push(file);
    }
  }
  const ahead = await host.deps.git.run(host.into(worktree), ['rev-list', '--count', `HEAD..${worktree.branch}`]);
  const made = await host.deps.git.run(worktree.path, ['rev-list', '--count', `${worktree.baseCommit}..HEAD`]);
  return { files, commits: ahead.code === 0 ? Number(ahead.stdout.trim()) || 0 : 0, made: made.code === 0 ? Number(made.stdout.trim()) || 0 : 0 };
}

/**
 * Merge: commits whatever the run left uncommitted on its branch, then merges the branch into the
 * checkout it came from. A merge that conflicts is undone and refused; nothing is half-merged.
 */
/**
 * Commits what a job has changed, on the job's own branch. Nothing reaches the project until the
 * branch is merged. Returns whether there was anything to commit.
 */
export async function commit(host: WorktreesHost, id: string, message: string): Promise<Outcome<{ committed: boolean }>> {
  const { git } = host.deps;
  const worktree = host.get(id);
  if (!worktree || worktree.state !== 'ready') {
    return refuse('not_found', `worktree ${id} is not ready`);
  }
  if (!(await stage(host, worktree))) {
    return ok({ committed: false });
  }
  // (on the new core none of the project's hooks run for Relay's commits, so no message is held to its rule)
  const hookless = host.hookless(worktree.repoRoot);
  const said = hookless.length ? ok(message) : await host.messageFor(worktree.path, message);
  if (!said.ok) {
    return refuse('conflict', `the run's changes could not be committed on its branch: ${said.detail}`);
  }
  // (the user's own git identity when they have one; Relay's only as a fallback)
  const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
  const committed = await git.run(worktree.path, [...hookless, 'commit', ...(hookless.length ? ['--no-verify'] : []), '-m', said.value], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
  if (committed.code === 0) {
    host.note(worktree, 'copy', 'committed', `Committed the job's work in its copy`, { ref: await host.headOf(worktree.path) });
  }
  return committed.code === 0 ? ok({ committed: true }) : refuse('conflict', `the run's changes could not be committed on its branch: git said ${gitSaid(committed)}`);
}

/** The commit SHA of the branch this worktree merges into: `mainOf` on the new core (when not targeting a milestone worktree), else live `HEAD`. */
export async function targetHead(host: WorktreesHost, worktree: Worktree): Promise<string> {
  const { git } = host.deps;
  if (!worktree.targetId && host.core?.on(worktree.repoRoot)) {
    const main = await host.core.mainOf(worktree.repoRoot);
    if (main) {
      const resolved = (await git.run(worktree.repoRoot, ['rev-parse', '-q', '--verify', `refs/heads/${main}^{commit}`])).stdout.trim();
      if (resolved) {
        return resolved;
      }
    }
  }
  return (await git.run(host.into(worktree), ['rev-parse', 'HEAD'])).stdout.trim();
}

/**
 * Brings a job's branch up to date with the checkout it came from, in the job's own copy: what
 * was added to the project since the job began is merged into the job's branch. The project is
 * not touched. A clash is undone and its files named: nothing is left half-merged, nothing guessed.
 */
export async function sync(host: WorktreesHost, id: string, options: { /** On a clash, leave the merge under way in the worktree, with git's markers in the files, for an agent to settle (see `settled`). */ keep?: boolean } = {}): Promise<Outcome<{ updated: boolean; clash: string[] }>> {
  const { git } = host.deps;
  const worktree = host.get(id);
  if (!worktree || worktree.state !== 'ready') {
    return refuse('not_found', `worktree ${id} is not ready`);
  }
  const head = await targetHead(host, worktree);
  const behind = await git.run(host.into(worktree), ['rev-list', '--count', `${worktree.branch}..${head}`]);
  if (!head || Number(behind.stdout.trim()) === 0) {
    return ok({ updated: false, clash: [] });
  }
  const hookless = host.hookless(worktree.repoRoot);
  const said = hookless.length ? ok(`Merge your project's latest (${head.slice(0, 7)}) into ${worktree.branch}`) : await host.messageFor(worktree.path, `Merge your project's latest (${head.slice(0, 7)}) into ${worktree.branch}`);
  if (!said.ok) {
    return refuse('conflict', `your project's latest could not be brought into the job's copy: ${said.detail}`);
  }
  const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
  const merged = await git.run(worktree.path, [...hookless, 'merge', ...(hookless.length ? ['--no-verify'] : []), '-m', said.value, head], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
  if (merged.code !== 0) {
    const clash = (await git.run(worktree.path, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    if (options.keep && clash.length) {
      host.syncHeads.set(id, head);
      host.deps.log.info('worktree.sync_clash_kept', { worktreeId: id, files: clash.length });
      return ok({ updated: false, clash });
    }
    await git.run(worktree.path, ['merge', '--abort']);
    host.deps.log.info('worktree.sync_clash', { worktreeId: id, files: clash.length });
    host.note(worktree, 'copy', 'synced', `Tried to bring your project's latest commit into the job's copy; it clashes in ${clash.length || 'some'} file${clash.length === 1 ? '' : 's'}`, { outcome: 'failed', detail: clash.join(', ') || null, ref: head.slice(0, 7) });
    return ok({ updated: false, clash: clash.length ? clash : ['(git did not say which files)'] });
  }
  // What the job changed is now measured from the project's state it was just combined with: other
  // jobs' files, merged in, are not this job's changes
  const base = (await git.run(worktree.path, ['rev-parse', `${head}^{tree}`])).stdout.trim();
  if (/^[0-9a-f]{40,64}$/.test(base)) {
    host.deps.core.run('UPDATE worktrees SET base_tree = ? WHERE id = ?', base, id);
    await host.deps.changes.pin(worktree.repoRoot, `worktrees/${id}`, base);
  }
  host.deps.log.info('worktree.synced', { worktreeId: id });
  host.note(worktree, 'copy', 'synced', `Brought your project's latest commit into the job's copy, to test them together`, { ref: head.slice(0, 7) });
  return ok({ updated: true, clash: [] });
}

/**
 * After an agent was asked to settle a clash left by `sync(…, { keep })`: true when it is settled,
 * with the commit `sync()` merged (`expectedHead`, or `MERGE_HEAD` / stored sync head) now part of its branch.
 * Files the agent settled but did not commit are committed here. Markers still in a file, or a merge the agent
 * gave up, mean it is not: the merge is undone and the worktree is as it was before.
 */
export async function settled(host: WorktreesHost, id: string, expectedHead?: string): Promise<boolean> {
  const { git } = host.deps;
  const worktree = host.get(id);
  if (!worktree || worktree.state !== 'ready') {
    return false;
  }
  const mergeHead = (await git.run(worktree.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).stdout.trim();
  const head = expectedHead || mergeHead || host.syncHeads.get(id) || (await targetHead(host, worktree));
  const undo = async () => {
    host.syncHeads.delete(id);
    await git.run(worktree.path, ['merge', '--abort']);
    host.note(worktree, 'copy', 'synced', 'A clash could not be settled; the merge was undone', { outcome: 'failed', ref: head.slice(0, 7) });
    return false;
  };
  if (mergeHead) {
    await stage(host, worktree);
    const touched = (await git.run(worktree.path, ['diff', '--cached', '--name-only', 'HEAD'])).stdout.split('\n').filter(Boolean);
    const marked = touched.filter((file) => {
      try {
        return /^(<{7}|>{7}) /m.test(fs.readFileSync(path.join(worktree.path, file), 'utf8'));
      } catch {
        return false;
      }
    });
    if (marked.length) {
      return undo();
    }
    const merging = mergeHead.slice(0, 7);
    const hookless = host.hookless(worktree.repoRoot);
    const said = hookless.length ? ok(`Merge your project's latest (${merging || head.slice(0, 7)}) into ${worktree.branch}`) : await host.messageFor(worktree.path, `Merge your project's latest (${merging || head.slice(0, 7)}) into ${worktree.branch}`);
    if (!said.ok) {
      return undo();
    }
    const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
    const committed = await git.run(worktree.path, [...hookless, 'commit', ...(hookless.length ? ['--no-verify'] : []), '-m', said.value], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
    if (committed.code !== 0) {
      return undo();
    }
  }
  // (given up by the agent, or never merged: what it is merged into is not part of its branch)
  if (!head || Number((await git.run(worktree.path, ['rev-list', '--count', `HEAD..${head}`])).stdout.trim()) !== 0) {
    host.syncHeads.delete(id);
    return false;
  }
  // Whoever finished the merge (Relay above, or the agent with its own commit, which leaves no MERGE_HEAD to look
  // at), no file the job brings into the project may still hold a clash's markers: they would reach the owner's
  // branch in a file the tests never read
  const brought = (await git.run(worktree.path, ['diff', '--name-only', head, 'HEAD'])).stdout.split('\n').filter(Boolean);
  const left = brought.filter((file) => {
    try {
      return /^(<{7}|>{7}) /m.test(fs.readFileSync(path.join(worktree.path, file), 'utf8'));
    } catch {
      return false;
    }
  });
  if (left.length) {
    host.syncHeads.delete(id);
    host.note(worktree, 'copy', 'synced', `A clash was left unsettled in ${left.join(', ')}: its markers are still in the file${left.length === 1 ? '' : 's'}`, { outcome: 'failed', ref: head.slice(0, 7) });
    return false;
  }
  host.syncHeads.delete(id);
  const base = (await git.run(worktree.path, ['rev-parse', `${head}^{tree}`])).stdout.trim();
  if (/^[0-9a-f]{40,64}$/.test(base)) {
    host.deps.core.run('UPDATE worktrees SET base_tree = ? WHERE id = ?', base, id);
    await host.deps.changes.pin(worktree.repoRoot, `worktrees/${id}`, base);
  }
  host.deps.log.info('worktree.clash_settled', { worktreeId: id });
  host.note(worktree, 'copy', 'synced', 'Settled a clash with what was merged before it, and brought that in', { ref: head.slice(0, 7) });
  return true;
}
