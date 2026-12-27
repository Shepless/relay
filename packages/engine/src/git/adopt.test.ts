import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { adoptReturned, AdoptionRefusedError, finishAdoption, pendingAdoptions } from './adopt';
import { BundleRejectedError, createBundle, JOB_REF } from './bundle';
import { commit, read, sh, tempRepo } from './fixture';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

/** A build on `relay/s1` at `main`, and the bundle of a commit a worker made on top of it. */
async function returned() {
  const inputCommit = sh(repo.repo, 'rev-parse', 'HEAD');
  const path = join(repo.root, 'build');
  sh(repo.repo, 'worktree', 'add', '--quiet', '-b', 'relay/s1', path, inputCommit);
  const worker = join(repo.root, 'worker');
  sh(repo.repo, 'worktree', 'add', '--quiet', '--detach', worker, inputCommit);
  sh(worker, 'rm', '--quiet', 'shared.txt');
  const tip = commit(worker, { 'new/file.txt': 'work' });
  const file = join(repo.root, 'returned.bundle');
  await createBundle(repo.repo, { file, ref: JOB_REF('job-1'), tip, base: inputCommit });
  return { target: { path, branch: 'relay/s1', runId: 'run-1' }, work: { file, jobId: 'job-1', inputCommit, tip } };
}

const relayRefs = (): string => sh(repo.repo, 'for-each-ref', 'refs/relay');

test('a returned commit becomes the build\'s branch and files, leaving no private ref', async () => {
  const { target, work } = await returned();

  await adoptReturned(repo.repo, target, work);

  expect([sh(target.path, 'rev-parse', 'HEAD'), sh(target.path, 'status', '--porcelain')]).toEqual([work.tip, '']);
  expect([read(target.path, 'new/file.txt'), read(target.path, 'shared.txt')]).toEqual(['work', null]);
  expect(relayRefs()).toBe('');
});

test('a result for another input commit, or for a build that has changed, is refused and moves nothing', async () => {
  const { target, work } = await returned();
  const refused = async (other: Partial<typeof work>, error: new (reason: string) => Error) => {
    await expect(adoptReturned(repo.repo, target, { ...work, ...other })).rejects.toThrow(error);
  };

  const unrelated = sh(repo.repo, 'commit-tree', '-m', 'unrelated', `${work.tip}^{tree}`);
  await refused({ inputCommit: unrelated }, BundleRejectedError);
  await refused({ jobId: 'job-2' }, BundleRejectedError);
  await expect(adoptReturned(repo.repo, { ...target, path: join(repo.root, 'gone') }, work)).rejects.toThrow();
  expect(relayRefs()).toBe(''); // a failure between unpacking and landing keeps no ref either
  writeFileSync(join(target.path, 'mine.txt'), 'uncommitted');
  await refused({}, AdoptionRefusedError);
  const moved = commit(target.path, {}, 'moved on');
  await refused({}, AdoptionRefusedError);

  expect([sh(target.path, 'rev-parse', 'HEAD'), read(target.path, 'mine.txt')]).toEqual([moved, 'uncommitted']);
  expect(relayRefs()).toBe('');
});

test('a half-written adoption is finished; one the build has moved past is only forgotten', async () => {
  const { target, work } = await returned();
  const { inputCommit, tip } = work;
  const ref = `refs/relay/adopt/run-1/job-1/${inputCommit}`;
  // As a killed git leaves it: the result recorded, some files written, the index, HEAD and the result's own ref still locked.
  sh(repo.repo, 'update-ref', ref, tip);
  writeFileSync(join(target.path, 'shared.txt'), 'torn');
  const headLock = join(repo.repo, '.git/worktrees/build/HEAD.lock');
  for (const lock of [headLock, join(repo.repo, '.git/worktrees/build/index.lock'), join(repo.repo, `.git/${ref}.lock`)]) writeFileSync(lock, '');
  const [adoption] = await pendingAdoptions(repo.repo, 'run-1');
  expect(adoption).toEqual({ runId: 'run-1', jobId: 'job-1', inputCommit, tip });

  expect(await finishAdoption(repo.repo, target, adoption!)).toBe(true);
  expect([sh(target.path, 'rev-parse', 'HEAD'), sh(target.path, 'status', '--porcelain')]).toEqual([tip, '']);

  // killed just after the branch moved: only the lock and the ref are left to clear
  sh(repo.repo, 'update-ref', ref, tip);
  writeFileSync(headLock, '');
  expect(await finishAdoption(repo.repo, target, adoption!)).toBe(false);

  const later = commit(target.path, { 'later.txt': 'later' });
  sh(repo.repo, 'update-ref', ref, tip);
  expect(await finishAdoption(repo.repo, target, adoption!)).toBe(false);
  expect([sh(target.path, 'rev-parse', 'HEAD'), relayRefs()]).toEqual([later, '']);
});
