import { afterEach, beforeEach, expect, test } from 'vitest';
import { testProject } from '../pipeline/fixture';
import { sh, tempRepo } from './fixture';
import { checkoutMismatch, resolveTargetBranch, validateTargetBranch } from './target-branch';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

/** A project database; the `target_branch` column is added here only while no migration has made it. */
function project() {
  const conn = testProject();
  const columns = conn.prepare('PRAGMA table_info(project_settings)').all() as { name: string }[];
  if (!columns.some((column) => column.name === 'target_branch')) conn.db.exec('ALTER TABLE project_settings ADD COLUMN target_branch TEXT');
  return conn;
}

const stored = (conn: ReturnType<typeof project>) => (conn.prepare('SELECT target_branch AS name FROM project_settings').get() as { name: string | null }).name;

test('the first wake persists the checked-out branch, and a later checkout never moves it', async () => {
  sh(repo.repo, 'checkout', '--quiet', '-b', 'staging');
  const conn = project();
  expect((await resolveTargetBranch(conn, repo.repo)).mainBranch).toBe('staging');
  sh(repo.repo, 'checkout', '--quiet', 'main');
  const again = await resolveTargetBranch(conn, repo.repo);
  expect(again.mainBranch).toBe('staging');
  expect(stored(conn)).toBe('staging');
  expect(await checkoutMismatch(repo.repo, again.mainBranch)).toEqual({ checkoutBranch: 'main', checkoutMatchesTarget: false });
});

test('a detached HEAD on the first wake falls back to main, and reports no checked-out branch', async () => {
  sh(repo.repo, 'checkout', '--quiet', '--detach');
  const conn = project();
  const ref = await resolveTargetBranch(conn, repo.repo);
  expect(ref.mainBranch).toBe('main');
  expect(await checkoutMismatch(repo.repo, 'main')).toEqual({ checkoutBranch: null, checkoutMatchesTarget: false });
});

test('the ref is live: setting a branch applies at once', async () => {
  const conn = project();
  const ref = await resolveTargetBranch(conn, repo.repo);
  ref.set('release');
  expect(ref.mainBranch).toBe('release');
});

test('validation refuses malformed, option-like and missing branches', async () => {
  await expect(validateTargetBranch(repo.repo, 'main')).resolves.toBeUndefined();
  await expect(validateTargetBranch(repo.repo, 'bad..name')).rejects.toThrow('That branch name isn’t valid');
  await expect(validateTargetBranch(repo.repo, '--force')).rejects.toThrow('That branch name isn’t valid');
  await expect(validateTargetBranch(repo.repo, 'nope')).rejects.toThrow('That branch doesn’t exist');
});
