// Moving commits between the main computer and a remote worker as Git bundle files. Git streams them to and from disk,
// so size costs no memory. A received bundle is untrusted: it moves no ref until it holds exactly what was asked for.
import { resolve } from 'node:path';
import { deleteRefs, isAncestor, refOf, runGit, writeRefs } from './git';

/** The one ref a job's bundles carry; unpacking leaves it on the tip, so the commits outlive Git's cleanup. */
export const JOB_REF = (jobId: string): string => `refs/relay/job/${jobId}`;

interface Bundle {
  readonly file: string;
  readonly ref: string;
  /** The commit the bundle must deliver. */
  readonly tip: string;
  /** A commit the receiver already has: left out of the bundle, and required to be in the tip's history. */
  readonly base?: string | undefined;
}

/** Deletes every job's ref: for a starting engine, when no job is live and a killed one's would keep its commits for good. */
export async function clearJobRefs(repoDir: string): Promise<void> {
  const refs = await runGit(repoDir, ['for-each-ref', '--format=%(refname)', JOB_REF('')]);
  await deleteRefs(repoDir, refs.split('\n').filter(Boolean));
}

export class BundleRejectedError extends Error {
  constructor(reason: string) {
    super(`The bundle was rejected: ${reason}`);
    this.name = 'BundleRejectedError';
  }
}

/**
 * Writes `tip` to `file`: its whole history, or only what `base` does not reach. A `tip` with nothing new is Git's error.
 * `ref` names the tip only meanwhile: it may already keep commits unpacked here, so it is put back as it was.
 */
export async function createBundle(repoDir: string, { file, ref, tip, base }: Bundle, signal?: AbortSignal): Promise<void> {
  const kept = await refOf(repoDir, ref);
  await writeRefs(repoDir, [[ref, tip]]);
  try {
    await runGit(repoDir, ['bundle', 'create', '--quiet', resolve(file), ref, ...(base === undefined ? [] : [`^${base}`])], signal);
  } finally {
    await (kept === null ? deleteRefs(repoDir, [ref]) : writeRefs(repoDir, [[ref, kept]]));
  }
}

/**
 * Adds the bundle's objects to the repository, then points `ref` at `tip`. The bundle must name `ref` at `tip` and
 * nothing else; with a `base`, the tip must descend from it and bring in no unrelated history. A refused bundle leaves
 * every ref as it was (objects already read are unreferenced, for Git to clean up).
 */
export async function unpackBundle(repoDir: string, { file, ref, tip, base }: Bundle, signal?: AbortSignal): Promise<void> {
  const path = resolve(file);
  const heads = (await runGit(repoDir, ['bundle', 'list-heads', path], signal)).trim();
  if (heads !== `${tip} ${ref}`) throw new BundleRejectedError(`it must carry ${ref} at ${tip} and no other ref`);
  await runGit(repoDir, ['bundle', 'unbundle', path], signal); // writes objects only; fails on a missing prerequisite
  if (base !== undefined) {
    if (!(await isAncestor(repoDir, base, tip))) throw new BundleRejectedError(`${tip} does not descend from ${base}`);
    const roots = await runGit(repoDir, ['rev-list', '--max-parents=0', tip, `^${base}`], signal);
    if (roots.trim() !== '') throw new BundleRejectedError('it brings in unrelated history');
  }
  await runGit(repoDir, ['rev-list', '--objects', '--quiet', tip, '--not', '--all'], signal); // every new object is there
  await writeRefs(repoDir, [[ref, tip]]);
}
