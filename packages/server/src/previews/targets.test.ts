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
