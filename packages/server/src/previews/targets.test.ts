import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { gitWorktrees, headCommit } from './targets';

let root = '';
afterEach(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'ignore' });
};

test('a project lists its own checkout first, then each linked worktree with its branch (null when detached)', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-targets-')));
  const repo = join(root, 'repo');
  git(root, 'init', repo);
  git(repo, 'commit', '--allow-empty', '-m', 'first');
  git(repo, 'worktree', 'add', '-b', 'feat', join(root, 'feat'));
  git(repo, 'worktree', 'add', '--detach', join(root, 'look'));

  expect(await gitWorktrees(repo)).toEqual([
    { branch: 'main', path: repo },
    { branch: 'feat', path: join(root, 'feat') },
    { branch: null, path: join(root, 'look') },
  ]);
  expect(await gitWorktrees(root)).toEqual([]);
});

test('a checkout\'s HEAD is its short commit, moving with each new commit, and null outside a git checkout', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-head-')));
  const repo = join(root, 'repo');
  git(root, 'init', repo);
  git(repo, 'commit', '--allow-empty', '-m', 'first');
  const first = await headCommit(repo);
  expect(first).toBe(execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim());
  git(repo, 'commit', '--allow-empty', '-m', 'second');
  const second = await headCommit(repo);
  expect(second).toMatch(/^[0-9a-f]{7,}$/);
  expect(second).not.toBe(first);
  expect(await headCommit(root)).toBeNull();
});

test('a slice worktree names its slice from its branch (or its own trailed commit), and is labelled by its commit subject once the Slice trailer matches', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-slice-')));
  const repo = join(root, 'repo');
  const sliceId = '1f5d86d6-0c3a-4b7e-8d2f-9a1b2c3d4e5f';
  git(root, 'init', repo);
  git(repo, 'commit', '--allow-empty', '-m', 'first');
  git(repo, 'worktree', 'add', '-b', `relay/${sliceId}/run1`, join(root, 'fresh'));
  git(repo, 'worktree', 'add', '-b', `relay/slice-${sliceId.slice(0, 8)}`, join(root, 'built'));
  git(join(root, 'built'), 'commit', '--allow-empty', '-m', 'Add the thing', '-m', `Slice: ${sliceId}`);
  // A human-friendly branch names its slice only by a trailed commit of its own, never one inherited from its base.
  git(repo, 'commit', '--allow-empty', '-m', 'Landed earlier', '-m', 'Slice: 99999999-0000-4000-8000-000000000000');
  git(repo, 'worktree', 'add', '-b', 'quick/fix-the-header', join(root, 'friendly'));
  git(repo, 'worktree', 'add', '-b', 'M42/ENG-1/fresh', join(root, 'unbuilt'));
  git(join(root, 'friendly'), 'commit', '--allow-empty', '-m', 'Fix the header', '-m', `Slice: ${sliceId}`);

  const targets = await gitWorktrees(repo);
  expect(targets.find((each) => each.path === join(root, 'fresh'))).toEqual({ branch: `relay/${sliceId}/run1`, path: join(root, 'fresh'), sliceId: '1f5d86d6-0c3a-4b7e-8d2f-9a1b2c3d4e5f' });
  expect(targets.find((each) => each.path === join(root, 'built'))).toEqual({ branch: `relay/slice-1f5d86d6`, path: join(root, 'built'), sliceId, label: 'Add the thing' });
  expect(targets.find((each) => each.path === join(root, 'friendly'))).toEqual({ branch: 'quick/fix-the-header', path: join(root, 'friendly'), sliceId, label: 'Fix the header' });
  expect(targets.find((each) => each.path === join(root, 'unbuilt'))).toEqual({ branch: 'M42/ENG-1/fresh', path: join(root, 'unbuilt') });
  expect(targets[0]).toEqual({ branch: 'main', path: repo });
});
