import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { BundleRejectedError, createBundle, JOB_REF, unpackBundle } from './bundle';
import { commit, sh, tempRepo } from './fixture';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const ref = JOB_REF('job-1');

/** The main repository and an empty one on a worker's side. */
function hosts() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const worker = join(root, 'worker.git');
  sh(root, 'init', '--quiet', '--bare', worker);
  return { repo, worker, file: join(root, 'transfer.bundle'), base: sh(repo, 'rev-parse', 'HEAD') };
}

const refs = (dir: string): string => sh(dir, 'for-each-ref', '--format=%(refname) %(objectname)');

test('a full bundle fills an empty repository and an incremental one brings the work back', async () => {
  const { repo, worker, file, base } = hosts();
  await createBundle(repo, { file, ref, tip: base });
  expect(refs(repo)).toBe(`refs/heads/main ${base}`);
  await unpackBundle(worker, { file, ref, tip: base });
  expect(refs(worker)).toBe(`${ref} ${base}`);

  // the worker commits on what it was given
  const work = join(worker, '..', 'work');
  sh(worker, 'worktree', 'add', '--quiet', '--detach', work, base);
  sh(work, 'config', 'user.name', 'Relay Test');
  sh(work, 'config', 'user.email', 'test@relay.invalid');
  const tip = commit(work, { 'new.txt': 'work\n' });

  await createBundle(worker, { file, ref, tip, base });
  await expect(createBundle(worker, { file, ref, tip: base, base })).rejects.toThrow(/empty bundle/);
  expect(refs(worker)).toBe(`${ref} ${base}`); // sending, or failing to, leaves what unpacking kept
  await createBundle(worker, { file, ref, tip, base });
  await unpackBundle(repo, { file, ref, tip, base });
  expect(sh(repo, 'show', `${ref}:new.txt`)).toBe('work');
  expect(sh(repo, 'rev-parse', 'main')).toBe(base);
});

test('extra refs, another tip, a missing base and foreign history are refused without moving a ref', async () => {
  const { repo, worker, file, base } = hosts();
  const tip = commit(repo, { 'a.txt': 'a' });
  const before = refs(repo);

  sh(repo, 'update-ref', ref, tip);
  sh(repo, 'bundle', 'create', '--quiet', file, ref, 'main');
  sh(repo, 'update-ref', '-d', ref);
  await expect(unpackBundle(worker, { file, ref, tip })).rejects.toThrow(BundleRejectedError);

  await createBundle(repo, { file, ref, tip, base });
  await expect(unpackBundle(repo, { file, ref, tip: base, base })).rejects.toThrow(BundleRejectedError);
  await expect(unpackBundle(worker, { file, ref, tip, base })).rejects.toThrow(/prerequisite/);
  expect(refs(worker)).toBe('');

  // history that does not come from the base, on its own and then merged into work that does
  const orphan = sh(repo, 'commit-tree', '-m', 'foreign', `${base}^{tree}`);
  const merged = sh(repo, 'commit-tree', '-m', 'merge', '-p', tip, '-p', orphan, `${tip}^{tree}`);
  for (const [foreign, reason] of [[orphan, 'does not descend'], [merged, 'unrelated history']] as const) {
    await createBundle(repo, { file, ref, tip: foreign });
    await expect(unpackBundle(repo, { file, ref, tip: foreign, base })).rejects.toThrow(reason);
  }
  expect(refs(repo)).toBe(before);
});
