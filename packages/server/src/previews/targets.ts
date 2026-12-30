// The branches/worktrees a preview can run: the project's git worktrees, each a folder with the branch checked out in it.
import type { PreviewTarget } from '@relay-v3/contract';
import { execFile } from 'node:child_process';

const LIST_MS = 10_000;

/** The project's worktrees, its own checkout first; a folder that is not a git checkout has none. */
export function gitWorktrees(folder: string): Promise<PreviewTarget[]> {
  return new Promise((resolve) => {
    execFile('git', ['-C', folder, 'worktree', 'list', '--porcelain'], { timeout: LIST_MS }, (error, stdout) => {
      // The own checkout (listed first) holds every landed slice's commits, so it never names one.
      resolve(error ? [] : Promise.all(parseWorktrees(stdout).map((target, index) => (index === 0 ? target : withSlice(target)))));
    });
  });
}

/** An older Relay's `relay/<slice uuid>/<run>` (a build worktree) or `relay/slice-<id prefix>` (its pull-request branch). */
const LEGACY_SLICE_BRANCH = /^relay\/(?:slice-([0-9a-f]{8})$|([0-9a-f]{8}-[0-9a-f-]{27})\/)/;

/**
 * A slice's worktree names its slice without the server opening `project.db`: an older Relay's branch says it outright;
 * a human-friendly branch (`quick/fix-the-header`, `M42/ENG-1/...`) by the `Slice:` trailer of its newest commit found on no
 * other branch, so a fresh build still sitting on its base names nothing. A matching trailer also labels it with that commit's subject.
 */
async function withSlice(target: PreviewTarget): Promise<PreviewTarget> {
  if (target.branch === null) return target;
  const match = LEGACY_SLICE_BRANCH.exec(target.branch);
  const fromBranch = match?.[1] ?? match?.[2];
  const commit = await lastCommit(target.path, fromBranch === undefined ? target.branch : null);
  const trailed = commit !== null && (fromBranch === undefined || commit.sliceId.startsWith(fromBranch));
  const sliceId = trailed ? commit.sliceId : fromBranch;
  if (sliceId === undefined) return target;
  return { ...target, sliceId, ...(trailed && commit.subject !== '' ? { label: commit.subject } : {}) };
}

/**
 * The newest commit's subject and `Slice:` trailer, or null when there is no commit or trailer yet. Given `ownBranch`, only
 * commits on no other local branch (or remote copy of one) count, so a base inherited from the target branch is not read as the slice's.
 */
function lastCommit(folder: string, ownBranch: string | null): Promise<{ readonly subject: string; readonly sliceId: string } | null> {
  // `--exclude` before `--branches`/`--remotes` takes names relative to `refs/heads/` and `refs/remotes/`.
  const only = ownBranch === null ? [] : ['--not', `--exclude=${ownBranch}`, '--branches', `--exclude=*/${ownBranch}`, '--remotes'];
  return new Promise((resolve) => {
    execFile('git', ['-C', folder, 'log', '-1', '--format=%s%x00%(trailers:key=Slice,valueonly,separator=%x00)', 'HEAD', ...only], { timeout: LIST_MS }, (error, stdout) => {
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
