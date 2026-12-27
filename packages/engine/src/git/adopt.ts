// Bringing a remote worker's commits onto a build's branch. The verified result is kept as a private ref, named for its
// run, job and input commit, until it has landed. The working files are updated first and the branch moves last, so a
// crash leaves the branch on the input commit with the ref still there, and finishing applies the same result again.
// The other order would leave old files under the new commit, and the next commit would reverse the worker's work.
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { JOB_REF, unpackBundle } from './bundle';
import { currentBranch, deleteRefs, refOf, runGit, writeRefs } from './git';

const PREFIX = 'refs/relay/adopt/';

/** The build a result lands on. */
export interface AdoptTarget {
  readonly path: string;
  readonly branch: string;
  readonly runId: string;
  /** Told of a result just before its files move, so what it changes for the build is recorded before a crash could hide it. */
  readonly beforeLanding?: (adoption: Adoption) => Promise<void>;
}

/** What a worker sent back: the bundle file, the job it answers, the commit that job started from and the commit it ended on. */
export interface ReturnedWork {
  readonly file: string;
  readonly jobId: string;
  readonly inputCommit: string;
  readonly tip: string;
}

/** A verified result that has not finished landing. */
export interface Adoption {
  readonly runId: string;
  readonly jobId: string;
  readonly inputCommit: string;
  readonly tip: string;
}

export class AdoptionRefusedError extends Error {
  constructor(reason: string) {
    super(`The returned work was not adopted: ${reason}`);
    this.name = 'AdoptionRefusedError';
  }
}

const adoptionRef = ({ runId, jobId, inputCommit }: Adoption): string => `${PREFIX}${runId}/${jobId}/${inputCommit}`;

/** The commit the build's branch is on, or null when the build is not checked out on it. */
async function standing({ path, branch }: AdoptTarget): Promise<string | null> {
  return (await currentBranch(path)) === `refs/heads/${branch}` ? refOf(path, `refs/heads/${branch}`) : null;
}

/** Files and index first, the branch last (and only from the input commit); then the result needs no ref of its own. */
async function land(repoDir: string, { path, branch, beforeLanding }: AdoptTarget, adoption: Adoption): Promise<void> {
  await beforeLanding?.(adoption);
  await runGit(path, ['read-tree', '--reset', '-u', adoption.tip]);
  await runGit(path, ['update-ref', `refs/heads/${branch}`, adoption.tip, adoption.inputCommit]);
  await forget(repoDir, adoption);
}

function forget(repoDir: string, adoption: Adoption): Promise<void> {
  return deleteRefs(repoDir, [adoptionRef(adoption), JOB_REF(adoption.jobId)]);
}

/**
 * Unpacks a worker's bundle and lands it on the build, leaving its branch and files at the returned commit and its base
 * as it was; one that has already landed is a success. Refused, with nothing moved, unless the bundle carries exactly
 * this job's commit on top of `inputCommit` and the build still stands there with nothing uncommitted. `signal` stops it
 * only before anything moves.
 */
export async function adoptReturned(repoDir: string, target: AdoptTarget, work: ReturnedWork, signal?: AbortSignal): Promise<void> {
  const { file, jobId, inputCommit, tip } = work;
  await unpackBundle(repoDir, { file, ref: JOB_REF(jobId), tip, base: inputCommit }, signal);
  const adoption: Adoption = { runId: target.runId, jobId, inputCommit, tip };
  try {
    const at = await standing(target);
    const clean = (await runGit(target.path, ['status', '--porcelain'], signal)).trim() === '';
    if (!clean || (at !== inputCommit && at !== tip)) throw new AdoptionRefusedError(`${target.branch} is no longer clean at ${inputCommit}`);
    if (at === tip) return await forget(repoDir, adoption);
    signal?.throwIfAborted();
    await writeRefs(repoDir, [[adoptionRef(adoption), tip]]);
  } catch (error) {
    // Until the adoption is recorded nothing else knows of the job's ref, so it would keep these commits for good.
    await forget(repoDir, adoption);
    throw error;
  }
  await land(repoDir, target, adoption);
}

/** The results still landing: those of `runId`, or every run's. */
export async function pendingAdoptions(repoDir: string, runId?: string): Promise<Adoption[]> {
  const under = runId === undefined ? PREFIX : `${PREFIX}${runId}/`;
  const out = await runGit(repoDir, ['for-each-ref', '--format=%(refname) %(objectname)', under]);
  return out.split('\n').filter(Boolean).map((line) => {
    const [ref = '', tip = ''] = line.split(' ');
    const [run = '', jobId = '', inputCommit = ''] = ref.slice(PREFIX.length).split('/');
    return { runId: run, jobId, inputCommit, tip };
  });
}

/** Removes the locks a killed git left on `names`, which would fail every later attempt. */
async function dropStaleLocks(dir: string, names: readonly string[]): Promise<void> {
  for (const name of names) {
    const lock = (await runGit(dir, ['rev-parse', '--git-path', `${name}.lock`])).trim();
    await rm(resolve(dir, lock), { force: true });
  }
}

/** Whether the build still waits on its input commit, its files possibly half way to the returned ones. */
export async function isUnfinished(target: AdoptTarget, adoption: Adoption): Promise<boolean> {
  return (await standing(target)) === adoption.inputCommit;
}

/**
 * Finishes an interrupted adoption: a build still on the input commit is brought to the returned one. One that has
 * already got there, moved on since, or is gone (`target` undefined) keeps its files and the result is forgotten. Only
 * for a build nothing else is working in, and nothing has edited since: its files are overwritten. Returns whether it
 * moved the branch.
 */
export async function finishAdoption(repoDir: string, target: AdoptTarget | undefined, adoption: Adoption): Promise<boolean> {
  await dropStaleLocks(repoDir, [adoptionRef(adoption), JOB_REF(adoption.jobId)]);
  if (target && existsSync(target.path)) {
    const at = await standing(target);
    // Moving the branch also locks the HEAD that points to it, and a git killed just after the move leaves that lock too.
    if (at === adoption.inputCommit || at === adoption.tip) await dropStaleLocks(target.path, ['index', 'HEAD', `refs/heads/${target.branch}`]);
    if (at === adoption.inputCommit) {
      await land(repoDir, target, adoption);
      return true;
    }
  }
  await forget(repoDir, adoption);
  return false;
}

/** Forgets every result of `runId` still landing: for a run that is not worked in again. */
export async function dropAdoptions(repoDir: string, runId: string): Promise<void> {
  for (const adoption of await pendingAdoptions(repoDir, runId)) await forget(repoDir, adoption);
}
