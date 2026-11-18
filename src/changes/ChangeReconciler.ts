import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';

import type { ChangeTracker, PendingChange } from './ChangeTracker';
import { gitCommittedText, gitRepoHead } from './WorkspaceSnapshot';

export interface ReconcileIO {
  read(p: string): Promise<string | null>;
  readDisk?(p: string): Promise<string | null>;
}

export interface ReconcileOptions {
  /**
   * At startup: entries saved before commits were remembered on them (no `headAtCapture`)
   * whose file already matches `HEAD`, and differs from the baseline, were committed: dropped.
   * So are provisional entries a turn cut off by the window closing left behind.
   */
  startup?: boolean;
  /**
   * The commit a repository was on when the current turn started (its workspace snapshot):
   * the commit assumed for entries in that repository not yet stamped, so a commit made later
   * in the same turn is seen as one.
   */
  turnStart?: { root: string; head: string };
}

/**
 * Bring the pending changes in line with the files and the repository: drop an entry whose
 * file is back to its baseline (undone or reverted by hand, a new file deleted again), and
 * one whose change was committed (`HEAD` moved since it was seen uncommitted and the file
 * now matches the commit, deleted files included). Every other entry in a repository gets the
 * current commit remembered (`headAtCapture`). Commits are matched by the file's content at
 * `HEAD` once `HEAD` has moved, not by commit history. Returns the paths dropped. Never touches a file.
 */
export async function reconcilePendingChanges(tracker: ChangeTracker, io: ReconcileIO, options: ReconcileOptions = {}): Promise<string[]> {
  const entries = tracker.list();
  if (!entries.length) { return []; }
  const readDisk = (p: string) => io.readDisk ? io.readDisk(p) : io.read(p);
  const repos = new Map<string, Promise<{ root: string; head: string } | undefined>>();
  const repoOf = (dir: string) => {
    let r = repos.get(dir);
    if (!r) { r = existingDir(dir).then(d => d ? gitRepoHead(d) : undefined).catch(() => undefined); repos.set(dir, r); }
    return r;
  };
  const dropped: string[] = [];
  for (const [path] of entries) {
    const gone = await tracker.settle(path, async entry => {
      // (a turn cut off before it decided how to show the edit: never shown, never counted)
      if (options.startup && entry.provisional) { return 'drop'; }
      const current = await readDisk(path);
      if (current === entry.baseline) { return 'drop'; }
      const repo = await repoOf(nodePath.dirname(path));
      if (!repo) { return undefined; }
      // Seen uncommitted on this very commit: nothing can have been committed since (no git call)
      if (!options.startup && entry.headAtCapture === repo.head) { return undefined; }
      const rel = await repoRelative(repo.root, path);
      if (rel === undefined) { return undefined; }
      const committed = await gitCommittedText(repo.root, repo.head, rel);
      if (committed === undefined) { return undefined; } // binary in the commit: nothing to compare
      const seenAt = seenAtOf(entry, repo, options);
      // A deletion is committed only when the file was in the commit it was seen on: a deleted
      // untracked or ignored file stays undoable across unrelated commits
      const deletedByCommit = current === null && committed === null && entry.baseline !== null
        && seenAt !== undefined && seenAt !== repo.head && await gitCommittedText(repo.root, seenAt, rel) !== null;
      return verdict(entry, current, committed, repo, options, deletedByCommit);
    }).catch(() => false);
    if (gone) { dropped.push(path); }
  }
  return dropped;
}

/** What to do with an entry whose file differs from its baseline, given the file in `HEAD`. */
function verdict(
  entry: PendingChange, current: string | null, committed: string | null,
  repo: { root: string; head: string }, options: ReconcileOptions, deletedByCommit: boolean,
): 'drop' | { headAtCapture: string } {
  const matchesHead = current === committed;
  const seenAt = seenAtOf(entry, repo, options);
  if (seenAt !== undefined && seenAt !== repo.head) {
    // Committed as it is now: a changed or new file in the commit, or a deletion the commit made
    if (current !== null && matchesHead) { return 'drop'; }
    if (deletedByCommit) { return 'drop'; }
  }
  if (seenAt === undefined && options.startup && current !== null && matchesHead && committed !== entry.baseline) {
    return 'drop'; // saved before commits were remembered, and committed since
  }
  return { headAtCapture: repo.head };
}

/** The commit an entry was seen uncommitted on: remembered, else the commit its turn started on. */
function seenAtOf(entry: PendingChange, repo: { root: string; head: string }, options: ReconcileOptions): string | undefined {
  return entry.headAtCapture ?? (options.turnStart?.root === repo.root ? options.turnStart.head : undefined);
}

/** `dir`, or its nearest ancestor that exists (a deleted file's folder may be gone too). */
async function existingDir(dir: string): Promise<string | undefined> {
  for (let d = dir; ; d = nodePath.dirname(d)) {
    try { if ((await fs.stat(d)).isDirectory()) { return d; } } catch { /* missing */ }
    if (nodePath.dirname(d) === d) { return undefined; }
  }
}

/**
 * `path` relative to the repository root, with forward slashes; undefined outside it. Git
 * reports the root with symlinks resolved (`/private/var` on macOS), so the path is too.
 */
async function repoRelative(root: string, path: string): Promise<string | undefined> {
  const dir = await existingDir(nodePath.dirname(path));
  if (!dir) { return undefined; }
  const real = nodePath.join(await fs.realpath(dir).catch(() => dir), nodePath.relative(dir, path));
  const realRoot = await fs.realpath(root).catch(() => root);
  const rel = nodePath.relative(realRoot, real);
  if (!rel || rel === '..' || rel.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(rel)) { return undefined; }
  return rel.split(nodePath.sep).join('/');
}
