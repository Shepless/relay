import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GitRunner } from '../git/Git';
import { AS_RELAY, NO_HOOKS, gitDirOf, gitSaid, hookless, uncommitted } from './folder';
import { mergeCopyPath, tidyFolder, type MergeNote } from './merge';

/**
 * Bringing the project folder up to date FROM THE REMOTE (docs/plans/relay-core.md, decision 6): the last step of
 * pull-request mode. A slice's pull request was merged on the remote by the project's own checks, so the commit that
 * holds its work was made there, not here. The folder is moved forward to it; the slice's branch is not merged a
 * second time (that would give the project two commits for one change, and a main that no longer matches its remote).
 *
 * - On the new core (`moveToRemote`): the folder is put right and what was changed in it outside Relay is committed
 *   first, by the merge's own `tidyFolder`; then main is fast-forwarded to the remote's commit in one step, noted
 *   first so a crash during it is finished at the next go (the merge's own `finishMove` reads the same note). When
 *   the folder holds commits the remote does not (outside changes Relay committed), the two are brought together in
 *   a copy first, and the folder moves to that.
 * - On the old core (`pullForward`): a plain `git pull --ff-only`, only when nothing in the folder is uncommitted.
 *
 * Nothing is pushed, and none of the project's hooks run.
 */

/** Where the merge notes a move of the folder it has begun, and the ref that keeps its commit: `finishMove` in merge.ts reads both (the same names, kept the same by update.test.ts). */
const MOVE_FILE = 'relay-move.json';
const MOVING_REF = 'refs/relay/moving';
const SLOW = { timeoutMs: 10 * 60_000 };

export type UpToDate =
  /** The folder is at (or past) what was merged on the remote. `files`: what the move changed in it. */
  | { state: 'moved'; commit: string; files: string[] }
  /** It could not be done, said plainly; the folder is as it was. */
  | { state: 'blocked'; text: string };

const out = async (git: GitRunner, cwd: string, args: string[]): Promise<string> => {
  const result = await git.run(cwd, args);
  return result.code === 0 ? result.stdout.trim() : '';
};
const within = async (git: GitRunner, cwd: string, commit: string, tip: string): Promise<boolean> => (await git.run(cwd, ['merge-base', '--is-ancestor', commit, tip])).code === 0;

/**
 * Fetches the remote's copy of a branch and says which commit the folder should reach: the tip of that branch, once
 * it holds the commit the pull request was merged as. A sentence when it cannot be said.
 */
async function remoteTip(git: GitRunner, project: string, remote: string, branch: string, mergeCommit: string | null): Promise<{ tip: string; merged: string } | { problem: string }> {
  const fetched = await git.run(project, [...NO_HOOKS, 'fetch', '-q', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], { timeoutMs: 120_000 });
  if (fetched.code !== 0) {
    return { problem: `Its pull request was merged, but Relay could not read the remote to bring the project folder up to date: ${gitSaid(fetched)}` };
  }
  const tip = await out(git, project, ['rev-parse', '-q', '--verify', `refs/remotes/${remote}/${branch}^{commit}`]);
  const merged = mergeCommit ? await out(git, project, ['rev-parse', '-q', '--verify', `${mergeCommit}^{commit}`]) : tip;
  if (!tip || !merged || !(await within(git, project, merged, tip))) {
    return { problem: `Its pull request was merged on the remote, but not into ${branch}, the branch this project is built on, so the project folder was not changed.` };
  }
  return { tip, merged };
}

export interface MoveToRemoteInput {
  git: GitRunner;
  /** The project folder, and its main branch: the one it is kept on. */
  project: string;
  main: string;
  /** Relay's own folder for this project's copies. */
  home: string;
  remote: string;
  /** The commit the pull request was merged as on the remote, when its host said. */
  mergeCommit: string | null;
  /** The slice's branch, for the note of the move. */
  branch: string;
  note?(note: MergeNote): void;
  /** Called as each step is reached (tests cut the move short here, as a crash would). */
  at?(step: 'tidied' | 'marked' | 'moved'): void | Promise<void>;
}

/**
 * The new core's way: the folder put right and outside changes committed (`tidyFolder`), then main fast-forwarded to
 * what was merged on the remote, in one step. Safe to run again after a crash at any point.
 */
export async function moveToRemote(input: MoveToRemoteInput): Promise<UpToDate> {
  const { project, main, remote, home } = input;
  const git = hookless(input.git);
  const read = await remoteTip(git, project, remote, main, input.mergeCommit);
  if ('problem' in read) {
    return { state: 'blocked', text: read.problem };
  }
  const copy = path.join(path.dirname(mergeCopyPath(home, project)), 'update');
  const removeCopy = async () => {
    await git.run(project, ['worktree', 'remove', '--force', copy]);
    await fs.promises.rm(copy, { recursive: true, force: true }).catch(() => undefined);
    await git.run(project, ['worktree', 'prune']);
  };
  // (the folder is looked at again just before it moves: changed meanwhile, it is worked out again)
  for (let round = 0; round < 3; round++) {
    const tidy = await tidyFolder({ git, project, main, note: input.note });
    if (tidy.problem) {
      return { state: 'blocked', text: `${tidy.problem.charAt(0).toUpperCase()}${tidy.problem.slice(1)}.` };
    }
    await input.at?.('tidied');
    const base = await out(git, project, ['rev-parse', '-q', '--verify', 'HEAD']);
    if (!base) {
      return { state: 'blocked', text: 'The project has no commit yet.' };
    }
    if (await within(git, project, read.tip, base)) {
      // (an earlier go got that far, or the folder was already there)
      return { state: 'moved', commit: read.merged, files: [] };
    }
    let to = read.tip;
    try {
      if (!(await within(git, project, base, read.tip))) {
        // The folder holds commits the remote does not (what was changed outside Relay, committed by Relay): the two
        // are brought together in a copy, and the folder moves to that
        await removeCopy();
        await fs.promises.mkdir(path.dirname(copy), { recursive: true });
        const added = await git.run(project, [...NO_HOOKS, 'worktree', 'add', '--detach', copy, base], SLOW);
        if (added.code !== 0) {
          return { state: 'blocked', text: `Relay could not make a copy to bring the project folder up to date in: ${gitSaid(added)}` };
        }
        const merged = await git.run(copy, [...NO_HOOKS, ...AS_RELAY, 'merge', '--no-ff', '--no-verify', '-q', '-m', `Bring in what was merged on ${remote}/${main}`, read.tip], SLOW);
        if (merged.code !== 0) {
          const clash = (await git.run(copy, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout.split('\0').filter(Boolean);
          return {
            state: 'blocked',
            text: clash.length
              ? `Its pull request was merged on the remote, but the project folder holds changes made outside Relay that are not there, and they clash with it in ${clash.slice(0, 3).join(', ')}${clash.length > 3 ? ` and ${clash.length - 3} more` : ''}. The folder was left as it is.`
              : `Its pull request was merged on the remote, but it could not be brought together with what is in the project folder: ${gitSaid(merged)}`,
          };
        }
        to = await out(git, copy, ['rev-parse', 'HEAD']);
      }
      // The folder moves forward, in one step. Only from exactly where it was worked out, with nothing uncommitted
      const still = (await out(git, project, ['symbolic-ref', '-q', '--short', 'HEAD'])) === main && (await out(git, project, ['rev-parse', 'HEAD'])) === base && !(await uncommitted(git, project)).length;
      if (!still) {
        continue;
      }
      const gitDir = (await gitDirOf(git, project)) as string;
      await git.run(project, ['update-ref', MOVING_REF, to]);
      fs.writeFileSync(path.join(gitDir, MOVE_FILE), JSON.stringify({ from: base, to, branch: input.branch }));
      await input.at?.('marked');
      const moved = await git.run(project, [...NO_HOOKS, 'merge', '--ff-only', '-q', to], SLOW);
      if (moved.code !== 0 && (await out(git, project, ['rev-parse', 'HEAD'])) !== to) {
        // (git checks everything before it writes anything: refused, the folder is as it was)
        fs.rmSync(path.join(gitDir, MOVE_FILE), { force: true });
        await git.run(project, ['update-ref', '-d', MOVING_REF]);
        return { state: 'blocked', text: `The project folder could not be moved forward to what was merged on the remote: ${gitSaid(moved)}` };
      }
      await input.at?.('moved');
      fs.rmSync(path.join(gitDir, MOVE_FILE), { force: true });
      await git.run(project, ['update-ref', '-d', MOVING_REF]);
      const files = (await git.run(project, ['diff', '--name-only', '-z', base, to])).stdout.split('\0').filter(Boolean);
      return { state: 'moved', commit: read.merged, files };
    } finally {
      await removeCopy().catch(() => undefined);
    }
  }
  return { state: 'blocked', text: 'The project folder kept changing while it was being brought up to date, so it was left as it is. It is tried again.' };
}

/**
 * The old core's way: `git pull --ff-only` of the branch the folder has checked out, and only when nothing in the
 * folder is uncommitted. Otherwise why not, in plain words: nothing is set aside, and nobody's changes are touched.
 */
export async function pullForward(input: { git: GitRunner; project: string; remote: string; mergeCommit: string | null }): Promise<UpToDate> {
  const { git, project, remote } = input;
  const branch = await out(git, project, ['symbolic-ref', '-q', '--short', 'HEAD']);
  if (!branch) {
    return { state: 'blocked', text: 'Its pull request was merged on the remote, but the project folder has no branch checked out, so Relay did not bring it up to date.' };
  }
  // (Relay's own records, where a project still keeps them inside it, are not somebody's changes)
  const changed = (await uncommitted(git, project)).filter((file) => !file.startsWith('.relay/'));
  if (changed.length) {
    return { state: 'blocked', text: `Its pull request was merged on the remote, but the project folder has changes that are not committed (${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ` and ${changed.length - 3} more` : ''}), so Relay did not bring it up to date: it never writes over them.` };
  }
  const read = await remoteTip(git, project, remote, branch, input.mergeCommit);
  if ('problem' in read) {
    return { state: 'blocked', text: read.problem };
  }
  const base = await out(git, project, ['rev-parse', 'HEAD']);
  if (await within(git, project, read.tip, base)) {
    return { state: 'moved', commit: read.merged, files: [] };
  }
  const pulled = await git.run(project, ['pull', '--ff-only', '-q', remote, branch], SLOW);
  if (pulled.code !== 0) {
    return { state: 'blocked', text: `Its pull request was merged on the remote, but the project folder holds commits the remote does not, so it could not simply be moved forward: ${gitSaid(pulled)}` };
  }
  const files = (await git.run(project, ['diff', '--name-only', '-z', base, 'HEAD'])).stdout.split('\0').filter(Boolean);
  return { state: 'moved', commit: read.merged, files };
}
