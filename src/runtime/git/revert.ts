import type { GitRunner } from './Git';

/**
 * Takes a slice's change back out of a copy (stage 5, Revert): `git revert --no-commit` of the commit Relay recorded
 * when it added the slice, with `-m 1` when that is a merge (Relay always merges with one; a plain commit is reverted
 * as it is). History is never rewritten: the revert is new work, committed and added like any slice's. A clash is
 * left in the files with git's markers, named, for the slice's builder to settle.
 */
export async function revertIn(git: GitRunner, folder: string, commit: string): Promise<{ ok: true; clash: string[] } | { ok: false; detail: string }> {
  const parents = await git.run(folder, ['rev-list', '--parents', '-n', '1', commit]);
  const count = parents.code === 0 ? parents.stdout.trim().split(/\s+/).length - 1 : -1;
  if (count < 1) {
    return { ok: false, detail: `the commit ${commit} is not in this copy` };
  }
  const reverted = await git.run(folder, ['revert', '--no-commit', ...(count > 1 ? ['-m', '1'] : []), commit]);
  if (reverted.code === 0) {
    return { ok: true, clash: [] };
  }
  const clash = (await git.run(folder, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  return clash.length ? { ok: true, clash } : { ok: false, detail: (reverted.stderr || reverted.stdout).trim().split('\n').at(-1) || 'git could not revert it' };
}
