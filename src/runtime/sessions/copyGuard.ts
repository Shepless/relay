import * as path from 'node:path';
import * as fs from 'node:fs';
import { relativeInside } from '../../shared/contracts/changes';
import { NO_HOOKS } from '../core/folder';
import { git as defaultGit, type GitRunner } from '../git/Git';
import type { Live, SessionHost } from './sessionTypes';

/** The guard that keeps an agent inside its own copy of the project (`SessionManager`'s copy guard). */

function gitRunner(manager: SessionHost): GitRunner {
  return manager.deps.git ?? defaultGit;
}

async function gitOutput(manager: SessionHost, folder: string, args: string[]): Promise<string | undefined> {
  const res = await gitRunner(manager).run(folder, args);
  return res.code === 0 ? res.stdout : undefined;
}

export async function gitHead(manager: SessionHost, folder: string): Promise<string> {
  return (await gitOutput(manager, folder, ['rev-parse', '-q', '--verify', 'HEAD']))?.trim() ?? '';
}

/**
 * Files currently dirty or untracked in `folder` relative to `HEAD`, as paths relative to `folder`.
 * Distinguishes a non-git folder (`not_git`) from a git failure (`failed`) so `keepToCopy` never
 * falls back to reverting `project` against a stale snapshot when git inspection errors or times out.
 */
async function dirtyFilesIn(
  manager: SessionHost,
  folder: string,
  headBefore: string,
): Promise<{ kind: 'ok'; files: Set<string> } | { kind: 'not_git' } | { kind: 'failed' }> {
  const inside = await gitRunner(manager).run(folder, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0) {
    if (!headBefore && /not a git repository/i.test(inside.stderr)) {
      return { kind: 'not_git' };
    }
    return { kind: 'failed' };
  }
  if (inside.stdout.trim() !== 'true') {
    return headBefore ? { kind: 'failed' } : { kind: 'not_git' };
  }
  const [prefixRaw, status] = await Promise.all([
    gitOutput(manager, folder, ['rev-parse', '--show-prefix']),
    gitOutput(manager, folder, ['status', '--porcelain', '--untracked-files=all', '-z', '--', '.']),
  ]);
  if (prefixRaw === undefined || status === undefined) {
    return { kind: 'failed' };
  }
  const prefix = prefixRaw.trim();
  const dirty = new Set<string>();
  const entries = status.split('\0').filter(Boolean);
  for (let at = 0; at < entries.length; at++) {
    const raw = entries[at].slice(3);
    const rel = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    dirty.add(rel);
    // A rename or copy entry is followed by its source path, which is also dirty relative to HEAD.
    if (/^[RC]|^.[RC]/.test(entries[at]) && at + 1 < entries.length) {
      const oldRaw = entries[++at];
      const oldRel = prefix && oldRaw.startsWith(prefix) ? oldRaw.slice(prefix.length) : oldRaw;
      dirty.add(oldRel);
    }
  }
  return { kind: 'ok', files: dirty };
}

async function restoreProjectFile(
  manager: SessionHost,
  project: string,
  before: string,
  headBefore: string,
  headNow: string,
  filePath: string,
): Promise<boolean> {
  const inside = relativeInside(project, filePath);
  if (!inside) {
    return false;
  }
  const changes = manager.deps.changes as NonNullable<typeof manager.deps.changes>;
  // If HEAD did not advance during the turn, or this path did not change between headBefore and headNow,
  // restore from the pre-turn snapshot (preserving any pre-turn uncommitted user state in `before`).
  if (!headNow || headNow === headBefore) {
    return changes.restoreFile(project, before, inside);
  }
  if (headBefore) {
    const unchangedInCommits = await gitRunner(manager).run(project, ['diff', '--quiet', headBefore, headNow, '--', inside]);
    if (unchangedInCommits.code === 0) {
      return changes.restoreFile(project, before, inside);
    }
  }
  // HEAD advanced and changed this path: restore to current HEAD so concurrent merges are never reverted.
  const inHead = await gitRunner(manager).run(project, ['cat-file', '-e', `HEAD:./${inside}`]);
  if (inHead.code === 0) {
    const checkedOut = await gitRunner(manager).run(project, [...NO_HOOKS, 'checkout', '-q', 'HEAD', '--', inside]);
    return checkedOut.code === 0;
  }
  await fs.promises.rm(path.join(project, inside), { force: true });
  return true;
}

/**
 * An agent working in a job's own copy that wrote in the project folder instead (a full path given to
 * a tool, say): what it wrote goes into its copy, where its work belongs, and the project is put back
 * as it was. Only files its own steps in that reply named, by their full path in the project, and that
 * are actually dirty in the project working tree relative to current `HEAD` are touched: committed
 * changes from concurrent merges into `main` or anything else changed there are left alone.
 */
export async function keepToCopy(
  manager: SessionHost,
  sessionId: string,
  turnId: string,
  live: Live,
  project: string,
  before: string,
  headBefore: string,
  copy: string,
): Promise<void> {
  const { journal, log } = manager.deps;
  const changes = manager.deps.changes as NonNullable<typeof manager.deps.changes>;
  const after = await changes.snapshot(project, { sessionId, turnId });
  if (!after || after === before) {
    return;
  }
  const steps = journal
    .listTurnItems(turnId)
    .filter((item) => item.kind === 'tool_call')
    .map((item) => JSON.stringify(item.payload).replace(/\\\\/g, '/'));
  const root = project.replace(/\\/g, '/').replace(/\/+$/, '');
  const named = (file: string) => steps.some((step) => step.includes(`${root}/${file}`));
  const candidates = (await changes.diff(project, before, after)).filter((candidate) => named(candidate.path));
  if (!candidates.length) {
    return;
  }
  const scan = await dirtyFilesIn(manager, project, headBefore);
  if (scan.kind === 'failed') {
    log.warn('session.outside_copy_check_failed', { sessionId, turnId });
    return;
  }
  const dirty = scan.kind === 'ok' ? scan.files : undefined;
  const headNow = dirty ? await gitHead(manager, project) : '';
  if (dirty && headBefore && !headNow) {
    log.warn('session.outside_copy_check_failed', { sessionId, turnId });
    return;
  }
  const moved: string[] = [];
  for (const file of candidates) {
    // Ignore files that match current HEAD (e.g. introduced or updated by a concurrent merge onto main).
    if (dirty && !dirty.has(file.path)) {
      continue;
    }
    const there = path.join(project, file.path);
    const mine = path.join(copy, file.path);
    if (file.status !== 'deleted' && fs.existsSync(there)) {
      fs.mkdirSync(path.dirname(mine), { recursive: true });
      fs.copyFileSync(there, mine);
    }
    if (await restoreProjectFile(manager, project, before, headBefore, headNow, file.path)) {
      moved.push(file.path);
    }
  }
  if (!moved.length) {
    return;
  }
  live.wroteOutside = { project, files: moved };
  journal.upsertItem({ sessionId, itemId: `${turnId}:outside-copy`, turnId, kind: 'notice', payload: { noticeKind: 'outside_copy', files: moved } });
  manager.deps.guarded?.(sessionId);
  log.warn('session.wrote_outside_copy', { sessionId, turnId, files: moved.length });
}
