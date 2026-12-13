// The branches/worktrees a preview can run: the project's git worktrees, each a folder with the branch checked out in it.
import type { PreviewTarget } from '@relay-v3/contract';
import { execFile } from 'node:child_process';

const LIST_MS = 10_000;

/** The project's worktrees, its own checkout first; a folder that is not a git checkout has none. */
export function gitWorktrees(folder: string): Promise<PreviewTarget[]> {
  return new Promise((resolve) => {
    execFile('git', ['-C', folder, 'worktree', 'list', '--porcelain'], { timeout: LIST_MS }, (error, stdout) => {
      resolve(error ? [] : Promise.all(parseWorktrees(stdout).map(withSlice)));
    });
  });
}

/** `relay/<slice uuid>/<run>` (a build worktree) or `relay/slice-<id prefix>` (its pull-request branch). */
const SLICE_BRANCH = /^relay\/(?:slice-([0-9a-f]{8})$|([0-9a-f]{8}-[0-9a-f-]{27})\/)/;

/**
 * A slice's worktree names its slice (from the branch alone, so the server never opens `project.db`) and, when its newest
 * commit carries that slice's `Slice:` trailer, labels it with the commit's subject; other worktrees pass through.
 */
async function withSlice(target: PreviewTarget): Promise<PreviewTarget> {
  const match = target.branch === null ? null : SLICE_BRANCH.exec(target.branch);
  const fromBranch = match?.[1] ?? match?.[2];
  if (fromBranch === undefined) return target;
  const commit = await lastCommit(target.path);
  const trailed = commit?.sliceId.startsWith(fromBranch) === true;
  return { ...target, sliceId: trailed ? commit.sliceId : fromBranch, ...(trailed && commit.subject !== '' ? { label: commit.subject } : {}) };
}

/** The newest commit's subject and `Slice:` trailer, or null when there is no commit or trailer yet. */
function lastCommit(folder: string): Promise<{ readonly subject: string; readonly sliceId: string } | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', folder, 'log', '-1', '--format=%s%x00%(trailers:key=Slice,valueonly,separator=%x00)'], { timeout: LIST_MS }, (error, stdout) => {
      const [subject = '', sliceId = ''] = error ? [] : stdout.split('\0').map((part) => part.trim());
      resolve(sliceId === '' ? null : { subject, sliceId });
    });
  });
}

/** `git worktree list --porcelain`: blank-line separated records of `worktree <path>` and `branch refs/heads/<name>` (or `detached`). */
function parseWorktrees(text: string): PreviewTarget[] {
  return text
    .split(/\n\n+/)
    .map((record) => {
      const lines = record.split('\n');
      const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
      const ref = lines.find((line) => line.startsWith('branch '))?.slice('branch '.length);
      return path ? { branch: ref ? ref.replace(/^refs\/heads\//, '') : null, path } : null;
    })
    .filter((target): target is PreviewTarget => target !== null);
}

/** The checkout's current `HEAD` commit, or null when the folder is not a git checkout (or has no commit yet). */
export function headCommit(folder: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', folder, 'rev-parse', '--short', 'HEAD'], { timeout: LIST_MS }, (error, stdout) => {
      resolve(error ? null : stdout.trim() || null);
    });
  });
}
