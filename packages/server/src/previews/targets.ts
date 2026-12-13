// The branches/worktrees a preview can run: the project's git worktrees, each a folder with the branch checked out in it.
import type { PreviewTarget } from '@relay-v3/contract';
import { execFile } from 'node:child_process';

const LIST_MS = 10_000;

/** The project's worktrees, its own checkout first; a folder that is not a git checkout has none. */
export function gitWorktrees(folder: string): Promise<PreviewTarget[]> {
  return new Promise((resolve) => {
    execFile('git', ['-C', folder, 'worktree', 'list', '--porcelain'], { timeout: LIST_MS }, (error, stdout) => {
      resolve(error ? [] : parseWorktrees(stdout));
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
