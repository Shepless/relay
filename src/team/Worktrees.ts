import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type * as vscode from 'vscode';
import { relayDir } from '../utils/RelayHome';
import { resolveProjectCheck, runProjectCheck } from '../workflows/ProjectCheck';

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
  /** Whether the main checkout's Python .venv was linked in. */
  linkedVenv?: boolean;
  /** Shared Cargo target folder in the main checkout, when Cargo.toml + target/ exist. */
  rustTargetDir?: string;
  /** Repo-relative glob patterns this shard is allowed to create or modify. */
  owns?: string[];
}

export interface SwarmLane {
  shardId: string;
  agent: string;
  owns?: string[];
}

export interface LaneOverlap {
  laneA: string;
  laneB: string;
  patternA: string;
  patternB: string;
}

export interface IntegrateShardInput {
  agent: string;
  worktree: Worktree;
  files: string[];
  violations?: string[];
}

export interface IntegrateOptions {
  checkCommand?: string;
  token?: vscode.CancellationToken;
  cleanupOnSuccess?: boolean;
}

export interface IntegrateResult {
  ok: boolean;
  mergedBranches: string[];
  mergedFiles: string[];
  conflictedBranch?: string;
  violatingShards?: Array<{ agent: string; branch: string; violations: string[] }>;
  check?: { command: string; ok: boolean; output: string; durationMs: number };
  cleanedUp: boolean;
  summary: string;
}

async function linkSharedDir(root: string, wtPath: string, dirName: string): Promise<boolean> {
  const from = nodePath.join(root, dirName);
  const to = nodePath.join(wtPath, dirName);
  try { if (!(await fs.stat(from)).isDirectory()) { return false; } } catch { return false; }
  if (await fs.lstat(to).then(() => true, () => false)) { return false; }
  return fs.symlink(from, to, 'dir').then(() => true, () => false);
}

async function unlinkSharedDir(wtPath: string, dirName: string): Promise<void> {
  const link = nodePath.join(wtPath, dirName);
  const st = await fs.lstat(link).catch(() => undefined);
  if (st?.isSymbolicLink()) { await fs.unlink(link).catch(() => undefined); }
}

function linkNodeModules(root: string, wtPath: string): Promise<boolean> {
  return linkSharedDir(root, wtPath, 'node_modules');
}

function unlinkNodeModules(wtPath: string): Promise<void> {
  return unlinkSharedDir(wtPath, 'node_modules');
}

function linkVenv(root: string, wtPath: string): Promise<boolean> {
  return linkSharedDir(root, wtPath, '.venv');
}

function unlinkVenv(wtPath: string): Promise<void> {
  return unlinkSharedDir(wtPath, '.venv');
}

async function detectRustTargetDir(root: string): Promise<string | undefined> {
  const hasCargo = await fs.stat(nodePath.join(root, 'Cargo.toml')).then(s => s.isFile(), () => false);
  if (!hasCargo) { return undefined; }
  const targetDir = nodePath.join(root, 'target');
  const hasTarget = await fs.stat(targetDir).then(s => s.isDirectory(), () => false);
  return hasTarget ? targetDir : undefined;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent';

/** Worktree creation per repo runs one at a time (concurrent `git worktree add` can hit git's locks). */
const queues = new Map<string, Promise<unknown>>();

/**
 * A new worktree of the repo holding `cwd`, branched from HEAD, under
 * `~/.relay/worktrees/<repo>-<hash>/` (outside the repo, so it never shows as
 * untracked files there). Undefined when `cwd` is not in a git repo.
 */
export async function createWorktree(cwd: string, agent: string, opts?: { owns?: string[] }): Promise<Worktree | undefined> {
  let root: string;
  try { root = await git(cwd, 'rev-parse', '--show-toplevel'); } catch { return undefined; }
  const prev = queues.get(root) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => addWorktree(root, cwd, agent, opts?.owns));
  queues.set(root, next);
  return next;
}

async function addWorktree(root: string, cwd: string, agent: string, owns?: string[]): Promise<Worktree> {
  const base = await git(root, 'rev-parse', 'HEAD');
  const id = crypto.randomBytes(3).toString('hex');
  const branch = `relay/${slug(agent)}-${id}`;
  const repoKey = `${nodePath.basename(root)}-${crypto.createHash('sha1').update(root).digest('hex').slice(0, 8)}`;
  const path = nodePath.join(relayDir(), 'worktrees', repoKey, `${slug(agent)}-${id}`);
  await git(root, 'worktree', 'add', '-b', branch, path, base);
  const linkedNodeModules = await linkNodeModules(root, path);
  const linkedVenv = await linkVenv(root, path);
  const rustTargetDir = await detectRustTargetDir(root);
  const real = await git(cwd, 'rev-parse', '--show-prefix').catch(() => '');
  const cleanOwns = owns?.map(o => o.trim()).filter(Boolean);
  return {
    root,
    path,
    branch,
    base,
    cwd: nodePath.join(path, real),
    linkedNodeModules,
    ...(linkedVenv ? { linkedVenv } : {}),
    ...(rustTargetDir ? { rustTargetDir } : {}),
    ...(cleanOwns?.length ? { owns: cleanOwns } : {}),
  };
}

/**
 * Commit what the agent left uncommitted on its branch, and list the files the
 * branch changed since it started (paths relative to the repo).
 */
export async function finishWorktree(wt: Worktree, agent: string): Promise<{ files: string[]; note?: string }> {
  let note: string | undefined;
  await unlinkNodeModules(wt.path);
  await unlinkVenv(wt.path);
  try {
    if (await git(wt.path, 'status', '--porcelain')) {
      await git(wt.path, 'add', '-A');
      await git(wt.path, '-c', 'user.name=Relay', '-c', 'user.email=relay@localhost', 'commit', '-m', `${agent}: work from a Relay hand-off`, '--no-verify');
      note = 'Relay committed the changes it left uncommitted.';
    }
  } catch (e: any) {
    note = `Relay could not commit the changes left in the worktree: ${e?.message ?? e}`;
  }
  // (--no-renames: a file moved into the lane from outside it shows both paths, so the lane check sees the source)
  const out = await git(wt.root, 'diff', '--no-renames', '--name-only', `${wt.base}..${wt.branch}`).catch(() => '');
  return { files: out ? out.split('\n').filter(Boolean) : [], note };
}

/** What a worktree agent is told before its task. */
export function worktreeBrief(wt: Worktree): string {
  return [
    `You are working in your own git worktree: ${wt.path} (branch ${wt.branch}), a separate checkout made from the current commit,`,
    'so other agents working at the same time cannot overwrite your changes. Uncommitted changes in the main checkout are not here.',
    'Work only inside this folder, and commit your changes on this branch when you are done.',
    ...(wt.linkedNodeModules ? ['node_modules is already linked from the main checkout and removed again when you finish: do not link or remove it yourself.'] : []),
    ...(wt.linkedVenv ? ['.venv is already linked from the main checkout and removed again when you finish: do not link or remove it yourself.'] : []),
    ...(wt.rustTargetDir ? [`For Rust builds and tests, reuse the shared build cache with CARGO_TARGET_DIR=${wt.rustTargetDir}.`] : []),
    ...(wt.owns?.length ? [`Only create or modify files matching your assigned lane: ${wt.owns.join(', ')}. Do not touch files outside your lane.`] : []),
  ].join(' ');
}

/** Remove a worktree and its branch (one a hand-off never got to use, or after integration). */
export async function removeWorktree(wt: Worktree): Promise<void> {
  await unlinkNodeModules(wt.path);
  await unlinkVenv(wt.path);
  await git(wt.root, 'worktree', 'remove', '--force', wt.path).catch(() => undefined);
  await git(wt.root, 'branch', '-D', wt.branch).catch(() => undefined);
}

// ---- Swarm lane ownership & integration -------------------------------------

/** Limits on `owns` lanes: crafted globs must not make brace expansion explode. */
export const MAX_OWNS_PATTERNS = 32;
export const MAX_GLOB_LENGTH = 256;
export const MAX_BRACE_GROUPS = 2;

/** Why an `owns` list is refused (too many patterns, too long, too many `{…}` groups), else undefined. */
export function ownsProblem(owns: string[] | undefined): string | undefined {
  if (!owns?.length) { return undefined; }
  if (owns.length > MAX_OWNS_PATTERNS) { return `at most ${MAX_OWNS_PATTERNS} owns patterns per lane (got ${owns.length})`; }
  for (const o of owns) {
    if (o.length > MAX_GLOB_LENGTH) { return `owns pattern longer than ${MAX_GLOB_LENGTH} characters`; }
    if ((o.match(/\{/g) ?? []).length > MAX_BRACE_GROUPS) { return `owns pattern "${o.slice(0, 60)}" has more than ${MAX_BRACE_GROUPS} {…} groups`; }
  }
  return undefined;
}

function expandBraces(pattern: string): string[] {
  const m = /\{([^{}]+)\}/.exec(pattern);
  if (!m) { return [pattern]; }
  const prefix = pattern.slice(0, m.index);
  const suffix = pattern.slice(m.index + m[0].length);
  return m[1].split(',').flatMap(alt => expandBraces(`${prefix}${alt.trim()}${suffix}`));
}

function normalizeGlob(pattern: string): string {
  const clean = pattern.trim().replace(/\\/g, '/').replace(/^\/+|^\.\//, '');
  if (!clean) { return ''; }
  return clean.endsWith('/') ? `${clean}**` : clean;
}

function normalizeRelPath(filePath: string): string {
  return filePath.trim().replace(/\\/g, '/').replace(/^\/+|^\.\//, '').replace(/\/+$/, '');
}

function collapseDoubleStars(segs: string[]): string[] {
  const out: string[] = [];
  for (const s of segs) {
    if (s === '**' && out[out.length - 1] === '**') { continue; }
    out.push(s);
  }
  return out;
}

function segmentMatches(seg: string, pat: string): boolean {
  const rx = new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
  return rx.test(seg);
}

function matchSegments(pathSegs: string[], patSegs: string[]): boolean {
  const memo = new Map<string, boolean>();
  const walk = (pi: number, gi: number): boolean => {
    const k = `${pi}:${gi}`;
    const hit = memo.get(k);
    if (hit !== undefined) { return hit; }
    let res = false;
    if (pi === pathSegs.length && gi === patSegs.length) {
      res = true;
    } else if (gi < patSegs.length && patSegs[gi] === '**') {
      if (gi === patSegs.length - 1 && patSegs.length > 1) {
        res = pi < pathSegs.length;
      } else {
        res = walk(pi, gi + 1) || (pi < pathSegs.length && walk(pi + 1, gi));
      }
    } else if (pi < pathSegs.length && gi < patSegs.length) {
      res = segmentMatches(pathSegs[pi], patSegs[gi]) && walk(pi + 1, gi + 1);
    }
    memo.set(k, res);
    return res;
  };
  return walk(0, 0);
}

/** Whether repo-relative `filePath` matches glob `pattern`. */
export function matchLaneGlob(filePath: string, pattern: string): boolean {
  const normFile = normalizeRelPath(filePath);
  const normPat = normalizeGlob(pattern);
  if (!normFile || !normPat) { return false; }
  const pathSegs = normFile.split('/').filter(Boolean);
  return expandBraces(normPat).some(expanded => {
    const patSegs = collapseDoubleStars(expanded.split('/').filter(Boolean));
    return patSegs.length > 0 && matchSegments(pathSegs, patSegs);
  });
}

function segmentsCanMatch(a: string, b: string): boolean {
  const memo = new Map<string, boolean>();
  const walk = (i: number, j: number): boolean => {
    const k = `${i}:${j}`;
    const hit = memo.get(k);
    if (hit !== undefined) { return hit; }
    let res = false;
    if (i === a.length && j === b.length) {
      res = true;
    } else if (i < a.length && a[i] === '*') {
      res = walk(i + 1, j) || (j < b.length && walk(i, j + 1));
    } else if (j < b.length && b[j] === '*') {
      res = walk(i, j + 1) || (i < a.length && walk(i + 1, j));
    } else if (i < a.length && j < b.length && (a[i] === '?' || b[j] === '?' || a[i] === b[j])) {
      res = walk(i + 1, j + 1);
    }
    memo.set(k, res);
    return res;
  };
  return walk(0, 0);
}

function patternsOverlap(rawA: string, rawB: string): boolean {
  const normA = normalizeGlob(rawA);
  const normB = normalizeGlob(rawB);
  if (!normA || !normB) { return false; }
  const listA = expandBraces(normA);
  const listB = expandBraces(normB);
  for (const a of listA) {
    const segA = collapseDoubleStars(a.split('/').filter(Boolean));
    if (!segA.length) { continue; }
    for (const b of listB) {
      const segB = collapseDoubleStars(b.split('/').filter(Boolean));
      if (!segB.length) { continue; }
      const memo = new Map<string, boolean>();
      const walk = (i: number, j: number): boolean => {
        const k = `${i}:${j}`;
        const hit = memo.get(k);
        if (hit !== undefined) { return hit; }
        let res = false;
        if (i === segA.length && j === segB.length) {
          res = true;
        } else if (i < segA.length && segA[i] === '**') {
          res = walk(i + 1, j) || (j < segB.length && walk(i, j + 1));
        } else if (j < segB.length && segB[j] === '**') {
          res = walk(i, j + 1) || (i < segA.length && walk(i + 1, j));
        } else if (i < segA.length && j < segB.length) {
          res = segmentsCanMatch(segA[i], segB[j]) && walk(i + 1, j + 1);
        }
        memo.set(k, res);
        return res;
      };
      if (walk(0, 0)) { return true; }
    }
  }
  return false;
}

/** Detect any pair of lanes whose `owns` globs can match the same file path. */
export function findLaneOverlaps(lanes: SwarmLane[]): LaneOverlap[] {
  const overlaps: LaneOverlap[] = [];
  for (let i = 0; i < lanes.length; i++) {
    const a = lanes[i];
    if (!a.owns?.length) { continue; }
    for (let j = i + 1; j < lanes.length; j++) {
      const b = lanes[j];
      if (!b.owns?.length) { continue; }
      for (const patternA of a.owns) {
        for (const patternB of b.owns) {
          if (patternsOverlap(patternA, patternB)) {
            overlaps.push({ laneA: a.shardId, laneB: b.shardId, patternA, patternB });
          }
        }
      }
    }
  }
  return overlaps;
}

/** Files in `changedFiles` that fall outside every glob in `owns` (empty when `owns` is unset). */
export function checkLaneViolations(changedFiles: string[], owns: string[] | undefined): string[] {
  if (!owns?.length) { return []; }
  return changedFiles.filter(f => !owns.some(pattern => matchLaneGlob(f, pattern)));
}

const NOOP_TOKEN: vscode.CancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose() { /* noop */ } }),
};

/**
 * Integrate completed swarm worktree branches into `root`:
 * 1. Refuse if any shard violated its file-ownership lane.
 * 2. Refuse unless `root` has no uncommitted changes; resolve the check before merging.
 * 3. Merge each branch with changes (`--no-edit`); on a conflict abort and reset `root` to where it
 *    started, so earlier shards are rolled back too and `root` is left untouched.
 * 4. Run `ProjectCheck` once on `root` after merging (unless `checkCommand === 'none'`).
 * 5. Remove merged worktrees and branches when `ok && cleanupOnSuccess !== false`.
 */
export async function integrateWorktrees(
  root: string,
  shards: IntegrateShardInput[],
  opts?: IntegrateOptions,
): Promise<IntegrateResult> {
  const violating = shards
    .map(s => ({
      agent: s.agent,
      branch: s.worktree.branch,
      violations: s.violations ?? checkLaneViolations(s.files, s.worktree.owns),
    }))
    .filter(v => v.violations.length > 0);

  if (violating.length > 0) {
    return {
      ok: false,
      mergedBranches: [],
      mergedFiles: [],
      violatingShards: violating,
      cleanedUp: false,
      summary: `Integration refused due to lane violations:\n${violating.map(v => `- ${v.agent} (${v.branch}): ${v.violations.join(', ')}`).join('\n')}`,
    };
  }

  // Only a clean main checkout: a rollback after a conflict must never touch the user's edits
  const dirty = await git(root, 'status', '--porcelain').catch(e => `(git status failed: ${e?.message ?? e})`);
  if (dirty) {
    return {
      ok: false, mergedBranches: [], mergedFiles: [], cleanedUp: false,
      summary: `Integration refused: ${root} has uncommitted changes. Commit or stash them, then merge the shard branches by hand.`,
    };
  }
  // The check is chosen before any shard's files reach the checkout (a shard cannot pick it)
  const checkCmdSpec = opts?.checkCommand?.trim();
  const resolvedCheck = checkCmdSpec?.toLowerCase() === 'none' ? undefined : resolveProjectCheck(root, checkCmdSpec).command;
  const initialHead = await git(root, 'rev-parse', 'HEAD');

  const mergedBranches: string[] = [];
  const mergedFileSet = new Set<string>();

  for (const shard of shards) {
    if (!shard.files.length) { continue; }
    try {
      await git(
        root,
        '-c', 'user.name=Relay',
        '-c', 'user.email=relay@localhost',
        'merge', '--no-edit', shard.worktree.branch,
      );
      mergedBranches.push(shard.worktree.branch);
      shard.files.forEach(f => mergedFileSet.add(f));
    } catch (e: any) {
      await git(root, 'merge', '--abort').catch(() => undefined);
      // (the shards merged before it go too: the checkout was clean, so this loses nothing of the user's)
      const rolledBack = await git(root, 'reset', '--hard', initialHead).then(() => true, () => false);
      return {
        ok: false,
        mergedBranches: rolledBack ? [] : mergedBranches,
        mergedFiles: rolledBack ? [] : [...mergedFileSet],
        conflictedBranch: shard.worktree.branch,
        cleanedUp: false,
        summary: `Merge conflict on branch ${shard.worktree.branch} (${shard.agent}); aborted${rolledBack ? ` and reset ${root} to ${initialHead.slice(0, 8)}, so no shard is merged` : ` the merge, but ${root} could not be reset to ${initialHead.slice(0, 8)}`} (${e?.message ?? e}).`,
      };
    }
  }

  const mergedFiles = [...mergedFileSet];
  let check: IntegrateResult['check'];
  {
    const resolved = { command: resolvedCheck };
    if (resolved.command) {
      const res = await runProjectCheck(resolved.command, root, opts?.token ?? NOOP_TOKEN);
      check = { command: resolved.command, ...res };
      if (!res.ok) {
        return {
          ok: false,
          mergedBranches,
          mergedFiles,
          check,
          cleanedUp: false,
          summary: [
            `Merged ${mergedBranches.length} branch(es) (${mergedBranches.join(', ') || 'none'}), but project check \`${resolved.command}\` failed:`,
            '',
            check.output,
          ].join('\n'),
        };
      }
    }
  }

  let cleanedUp = false;
  if (opts?.cleanupOnSuccess !== false) {
    for (const shard of shards) {
      await removeWorktree(shard.worktree);
    }
    cleanedUp = true;
  }

  const checkLine = check ? ` Project check \`${check.command}\` passed (${check.durationMs}ms).` : '';
  const cleanLine = cleanedUp ? ' Worktrees and temporary branches cleaned up.' : '';
  return {
    ok: true,
    mergedBranches,
    mergedFiles,
    ...(check ? { check } : {}),
    cleanedUp,
    summary: `Integrated ${mergedBranches.length} branch(es) (${mergedFiles.length} file(s) changed).${checkLine}${cleanLine}`,
  };
}
