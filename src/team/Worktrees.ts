import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { relayDir } from '../utils/RelayHome';

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run('git', ['-C', cwd, ...args], { maxBuffer: 16 * 1024 * 1024 })).stdout.trim();

/** A separate checkout of the repo on its own branch, for one agent of a parallel hand-off. */
export interface Worktree {
  /** The main checkout's top folder. */
  root: string;
  path: string;
  branch: string;
  /** Commit the branch started from. */
  base: string;
  /** Where the agent starts: the worktree's copy of the folder the caller works in. */
  cwd: string;
  /** Whether the main checkout's node_modules was linked in (so builds and tests run without an install). */
  linkedNodeModules?: boolean;
}

/**
 * Link the main checkout's node_modules into a new worktree (a fresh checkout has none, and
 * installing per hand-off is slow). Nothing is linked when there is none or the worktree has one.
 */
async function linkNodeModules(root: string, path: string): Promise<boolean> {
  const from = nodePath.join(root, 'node_modules');
  const to = nodePath.join(path, 'node_modules');
  try { if (!(await fs.stat(from)).isDirectory()) { return false; } } catch { return false; }
  if (await fs.lstat(to).then(() => true, () => false)) { return false; }
  return fs.symlink(from, to, 'dir').then(() => true, () => false);
}

/** Remove the node_modules link (never a real folder), so it is never committed, even where it is not ignored. */
async function unlinkNodeModules(path: string): Promise<void> {
  const link = nodePath.join(path, 'node_modules');
  const st = await fs.lstat(link).catch(() => undefined);
  if (st?.isSymbolicLink()) { await fs.unlink(link).catch(() => undefined); }
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent';

/**
 * A new worktree of the repo holding `cwd`, branched from HEAD, under
 * `~/.relay/worktrees/<repo>-<hash>/` (outside the repo, so it never shows as
 * untracked files there). Undefined when `cwd` is not in a git repo.
 */
/** Worktree creation per repo runs one at a time (concurrent `git worktree add` can hit git's locks). */
const queues = new Map<string, Promise<unknown>>();

export async function createWorktree(cwd: string, agent: string): Promise<Worktree | undefined> {
  let root: string;
  try { root = await git(cwd, 'rev-parse', '--show-toplevel'); } catch { return undefined; }
  const prev = queues.get(root) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => addWorktree(root, cwd, agent));
  queues.set(root, next);
  return next;
}

async function addWorktree(root: string, cwd: string, agent: string): Promise<Worktree> {
  const base = await git(root, 'rev-parse', 'HEAD');
  const id = crypto.randomBytes(3).toString('hex');
  const branch = `relay/${slug(agent)}-${id}`;
  const repoKey = `${nodePath.basename(root)}-${crypto.createHash('sha1').update(root).digest('hex').slice(0, 8)}`;
  const path = nodePath.join(relayDir(), 'worktrees', repoKey, `${slug(agent)}-${id}`);
  await git(root, 'worktree', 'add', '-b', branch, path, base);
  const linkedNodeModules = await linkNodeModules(root, path);
  const real = await git(cwd, 'rev-parse', '--show-prefix').catch(() => '');
  return { root, path, branch, base, cwd: nodePath.join(path, real), linkedNodeModules };
}

/**
 * Commit what the agent left uncommitted on its branch, and list the files the
 * branch changed since it started (paths relative to the repo).
 */
export async function finishWorktree(wt: Worktree, agent: string): Promise<{ files: string[]; note?: string }> {
  let note: string | undefined;
  await unlinkNodeModules(wt.path);
  try {
    if (await git(wt.path, 'status', '--porcelain')) {
      await git(wt.path, 'add', '-A');
      await git(wt.path, '-c', 'user.name=Relay', '-c', 'user.email=relay@localhost', 'commit', '-m', `${agent}: work from a Relay hand-off`, '--no-verify');
      note = 'Relay committed the changes it left uncommitted.';
    }
  } catch (e: any) {
    note = `Relay could not commit the changes left in the worktree: ${e?.message ?? e}`;
  }
  const out = await git(wt.root, 'diff', '--name-only', `${wt.base}..${wt.branch}`).catch(() => '');
  return { files: out ? out.split('\n') : [], note };
}

/** What a worktree agent is told before its task. */
export function worktreeBrief(wt: Worktree): string {
  return [
    `You are working in your own git worktree: ${wt.path} (branch ${wt.branch}), a separate checkout made from the current commit,`,
    'so other agents working at the same time cannot overwrite your changes. Uncommitted changes in the main checkout are not here.',
    'Work only inside this folder, and commit your changes on this branch when you are done.',
    ...(wt.linkedNodeModules ? ['node_modules is already linked from the main checkout and removed again when you finish: do not link or remove it yourself.'] : []),
  ].join(' ');
}

/** Remove a worktree and its branch (one a hand-off never got to use). */
export async function removeWorktree(wt: Worktree): Promise<void> {
  await unlinkNodeModules(wt.path);
  await git(wt.root, 'worktree', 'remove', '--force', wt.path).catch(() => undefined);
  await git(wt.root, 'branch', '-D', wt.branch).catch(() => undefined);
}
