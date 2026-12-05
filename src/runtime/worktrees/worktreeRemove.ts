import * as fs from 'node:fs';
import type { Worktree } from '../../shared/contracts/worktrees';
import type { GitJob, SliceChanges } from '../../shared/contracts/git';
import { changesBetween } from '../git/changes';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import type { WorktreesHost } from './worktreesTypes';
import { relayOut } from './relayFolder';
import { links as linksIn } from './worktreeCreate';

// A build copy's git for its side panel, handing it over, and removing it or letting it go (moved from Worktrees.ts).

/**
 * One copy's git, for its job's side panel: where it started, whether the user's branch has moved on
 * since, its commits and changed files (Relay's links shown apart), and a dry run of adding it.
 */
export async function describe(host: WorktreesHost, id: string): Promise<Omit<GitJob, 'tested' | 'actions'> | undefined> {
  const { git } = host.deps;
  const worktree = host.get(id);
  if (!worktree || worktree.state !== 'ready' || !fs.existsSync(worktree.path)) {
    return undefined;
  }
  const base = (await git.run(host.into(worktree), ['merge-base', 'HEAD', worktree.branch])).stdout.trim() || worktree.baseCommit;
  const yourBranch = (await git.run(host.into(worktree), ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim() || null;
  const behind = Number((await git.run(host.into(worktree), ['rev-list', '--count', `${worktree.branch}..HEAD`])).stdout.trim()) || 0;
  const commits = (await git.run(host.into(worktree), ['log', '--format=%h%x09%s%x09%an', '-20', `${base}..${worktree.branch}`])).stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, subject, author] = line.split('\t');
      return { sha: sha ?? '', subject: subject ?? '', author: author ?? '' };
    });
  const links = linksIn(host, worktree);
  const skip = new Set(links);
  const counted = (await git.run(worktree.path, ['diff', '--numstat', base])).stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [added, removed, ...file] = line.split('\t');
      return { path: file.join('\t'), added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) };
    });
  const fresh = (await git.run(worktree.path, ['ls-files', '--others', '--exclude-standard'])).stdout
    .split('\n')
    .filter(Boolean)
    .map((file) => ({ path: file, added: null, removed: null }));
  const files = [...counted, ...fresh].filter((file) => !skip.has(file.path));
  const uncommitted = (await git.run(worktree.path, ['status', '--porcelain'])).stdout.split('\n').filter((line) => line.length > 3 && !skip.has(line.slice(3).replace(/\/$/, ''))).length;
  const started = (await git.run(host.into(worktree), ['log', '-1', '--format=%h%x09%s', base])).stdout.trim().split('\t');
  return { worktreeId: worktree.id, branch: worktree.branch, path: worktree.path, startedFrom: { sha: started[0] ?? base.slice(0, 7), subject: started[1] ?? '' }, yourBranch, behind, commits, uncommitted, files, links, preview: (await host.preview(id))?.yours ?? [] };
}

/** A copy is handed to another job: a stopped slice's next build carries on in the copy that holds its work. */
export function handOver(host: WorktreesHost, id: string, runId: string): void {
  host.deps.core.run('UPDATE worktrees SET run_id = ? WHERE id = ?', runId, id);
  host.deps.core.emit({ table: 'worktrees', op: 'update', id, runId });
}

/** A copy's changes, line by line, from where it started to its files as they are now (docs/plans/relay-app.md, A.7). */
export async function changes(host: WorktreesHost, id: string): Promise<SliceChanges | undefined> {
  const worktree = host.get(id);
  if (!worktree || worktree.state !== 'ready' || !fs.existsSync(worktree.path)) {
    return undefined;
  }
  const base = (await host.deps.git.run(host.into(worktree), ['merge-base', 'HEAD', worktree.branch])).stdout.trim() || worktree.baseCommit;
  return { from: 'copy', base: base.slice(0, 7), tip: null, files: await changesBetween(host.deps.git, worktree.path, base, null, linksIn(host, worktree)) };
}

/**
 * Removes a worktree and its branch. Refused while it holds unmerged work, unless `discard` says
 * the user has confirmed that the work is to be thrown away.
 */
export async function remove(host: WorktreesHost, id: string, options: { discard?: boolean; byItself?: boolean; /** An earlier build of a slice, replaced by a newer one that is merged. */ superseded?: boolean } = {}): Promise<Outcome<Worktree>> {
  const { git } = host.deps;
  const worktree = host.get(id);
  if (!worktree) {
    return refuse('not_found', `worktree ${id} does not exist`);
  }
  if (worktree.state === 'removed') {
    return ok(worktree);
  }
  if (!host.ours(worktree)) {
    host.deps.log.warn('worktree.not_this_home', { worktreeId: id });
    return refuse('conflict', `this copy was made by another Relay (${worktree.path}): it is that Relay's to remove`);
  }
  if (!options.discard && (await host.hasUnmergedWork(id))) {
    return refuse('conflict', 'this worktree holds work that has not been merged; removing it would throw that work away');
  }
  // (whatever happens to the job's work, what was changed in Relay's folder here is kept, in the project's own)
  if (worktree.state === 'ready' && fs.existsSync(worktree.path)) {
    await relayOut(host, worktree).catch(() => undefined);
  }
  // (the product, when it runs from this copy, is stopped with its own stop command while the folder is still there)
  await host.leaving?.(worktree.path).catch(() => undefined);
  await host.queued(worktree.repoRoot, async () => {
    await git.run(worktree.repoRoot, ['worktree', 'remove', '--force', worktree.path]);
    await fs.promises.rm(worktree.path, { recursive: true, force: true });
    await git.run(worktree.repoRoot, ['worktree', 'prune']);
    await git.run(worktree.repoRoot, ['branch', '-D', worktree.branch]);
  });
  await host.deps.changes.unpin(worktree.repoRoot, `worktrees/${id}`);
  host.deps.changes.forget(worktree.path);
  host.syncHeads.delete(id);
  host.deps.core.run('UPDATE worktrees SET removed_at = ? WHERE id = ?', host.deps.core.clock.now(), id);
  host.move(id, 'removed');
  host.deps.log.info('worktree.removed', { worktreeId: id, discarded: !!options.discard });
  host.note(
    worktree,
    'copy',
    'copy_removed',
    worktree.kind === 'milestone' ? 'Removed the milestone\'s own worktree and branch: it is merged' : options.superseded ? 'Removed an earlier build of a slice, by itself: a newer build of it is merged' : options.discard ? 'Threw away a job\'s copy of the project and its work, as you asked' : options.byItself ? 'Removed a finished job\'s copy of the project, by itself: it held nothing that is not in your project' : 'Removed the job\'s copy of the project: its work is in your project',
    { ref: worktree.branch },
  );
  return ok(host.get(id) as Worktree);
}

/**
 * A copy let go when its project is removed from Relay: what runs from it is stopped, its folder goes and git
 * forgets it. Nothing is carried anywhere, so nothing in the project's folder changes. `kept`: its work was saved
 * with Relay's data to come back (`keepCopy` in src/app/engine/removal.ts), so its record stays as it is and its
 * branch and pin are left for the caller; otherwise it is removed with its branch.
 */
export async function letGo(host: WorktreesHost, id: string, kept = false): Promise<void> {
  const { git } = host.deps;
  const worktree = host.get(id);
  if (!worktree || worktree.state === 'removed') {
    return;
  }
  // (another Relay's copy, in a store copied from it: never removed here)
  if (!host.ours(worktree)) {
    host.deps.log.warn('worktree.not_this_home', { worktreeId: id });
    return;
  }
  await host.leaving?.(worktree.path).catch(() => undefined);
  await host.queued(worktree.repoRoot, async () => {
    await git.run(worktree.repoRoot, ['worktree', 'remove', '--force', worktree.path]);
    await fs.promises.rm(worktree.path, { recursive: true, force: true });
    await git.run(worktree.repoRoot, ['worktree', 'prune']);
    if (!kept) {
      await git.run(worktree.repoRoot, ['branch', '-D', worktree.branch]);
    }
  });
  if (kept) {
    host.deps.changes.forget(worktree.path);
    host.syncHeads.delete(id);
    return;
  }
  await host.deps.changes.unpin(worktree.repoRoot, `worktrees/${id}`);
  host.deps.changes.forget(worktree.path);
  host.syncHeads.delete(id);
  host.deps.core.run('UPDATE worktrees SET removed_at = ? WHERE id = ?', host.deps.core.clock.now(), id);
  if (worktree.state === 'ready' || worktree.state === 'failed') {
    host.move(id, 'removed');
  } else {
    host.deps.core.run("UPDATE worktrees SET state = 'removed' WHERE id = ?", id);
  }
  host.note(worktree, 'copy', 'copy_removed', 'Removed the copy and its branch: the project was removed from Relay', { ref: worktree.branch });
}
