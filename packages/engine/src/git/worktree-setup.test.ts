import { chmodSync, existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { commit, read, sh, tempRepo } from './fixture';
import { prepareWorkspace, validateRecipePaths } from '../execution/workspace-setup';
import { prepareWorktree } from './worktree-setup';

let repo: ReturnType<typeof tempRepo>;
let restorePath: string | undefined;
beforeEach(() => (repo = tempRepo()));
afterEach(() => {
  if (restorePath !== undefined) process.env.PATH = restorePath;
  restorePath = undefined;
  repo.cleanup();
});

const FOLDER = 'ticket fetcher';
const NO_RECIPE = { link: [], copy: [] };

/** A fake `npm` first on PATH that logs each call's arguments to `npm.log` in the temp folder. */
function fakeNpm(): void {
  const bin = join(repo.root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "$*" >> '${join(repo.root, 'npm.log')}'\n`);
  chmodSync(join(bin, 'npm'), 0o755);
  restorePath = process.env.PATH;
  process.env.PATH = `${bin}:${restorePath ?? ''}`;
}

/** Commits `files` plus an installed `node_modules` in the repository's `FOLDER`, and adds a worktree of it. */
function worktreeOf(files: Record<string, string>): string {
  commit(repo.repo, { '.gitignore': 'node_modules\n', ...files });
  mkdirSync(join(repo.repo, FOLDER, 'node_modules/dep'), { recursive: true });
  writeFileSync(join(repo.repo, FOLDER, 'node_modules/dep/index.js'), 'module.exports = 1;');
  const path = join(repo.root, 'worktrees', 'w');
  sh(repo.repo, 'worktree', 'add', '--quiet', '-b', 'w', path);
  return path;
}

const SKIPPED = [`cd "${FOLDER}" && npm ci`, `cd '${FOLDER}' && npm install`, `npm --prefix '${FOLDER}' install`, `(cd "${FOLDER}" && npm i)`];

test('a lockfile-less subfolder with a space is copied (never symlinked) when its package.json matches, and its quoted installs are skipped', async () => {
  fakeNpm();
  const worktree = worktreeOf({ [`${FOLDER}/package.json`]: '{}' });

  await prepareWorktree(repo.repo, worktree, { install: [...SKIPPED, 'npm run build'], ...NO_RECIPE });

  const linked = join(worktree, FOLDER, 'node_modules');
  expect(lstatSync(linked).isSymbolicLink()).toBe(false);
  expect(read(linked, 'dep/index.js')).toBe('module.exports = 1;');
  expect(read(repo.root, 'npm.log')).toBe('run build\n');
});

test('a lockfile-less subfolder whose package.json changed is not copied, so its installs run', async () => {
  fakeNpm();
  const worktree = worktreeOf({ [`${FOLDER}/package.json`]: '{}' });
  writeFileSync(join(worktree, FOLDER, 'package.json'), '{"changed":true}');

  await prepareWorktree(repo.repo, worktree, { install: [SKIPPED[0]!], ...NO_RECIPE });

  expect(existsSync(join(worktree, FOLDER, 'node_modules'))).toBe(false);
  expect(read(repo.root, 'npm.log')).toBe('ci\n');
});

test('a subfolder with a space and a matching lockfile is copied', async () => {
  const lock = JSON.stringify({ packages: { '': {}, 'node_modules/dep': { version: '1.0.0', resolved: 'https://r/dep.tgz' } } });
  const worktree = worktreeOf({ [`${FOLDER}/package.json`]: '{}', [`${FOLDER}/package-lock.json`]: lock });
  writeFileSync(join(repo.repo, FOLDER, 'node_modules/.package-lock.json'), lock);
  fakeNpm();

  await prepareWorktree(repo.repo, worktree, { install: [SKIPPED[0]!], ...NO_RECIPE });

  expect(read(join(worktree, FOLDER), 'node_modules/dep/index.js')).toBe('module.exports = 1;');
  expect(read(repo.root, 'npm.log')).toBeNull();
});

test('a changed lockfile-less folder still runs its install when a sibling lockfile-backed package was linked', async () => {
  const lock = JSON.stringify({ packages: { '': {} } });
  const worktree = worktreeOf({ [`${FOLDER}/package.json`]: '{}', 'game/package.json': '{}', 'game/package-lock.json': lock });
  mkdirSync(join(repo.repo, 'game/node_modules'), { recursive: true });
  writeFileSync(join(repo.repo, 'game/node_modules/.package-lock.json'), lock);
  writeFileSync(join(worktree, FOLDER, 'package.json'), '{"changed":true}');
  fakeNpm();

  await prepareWorktree(repo.repo, worktree, { install: [SKIPPED[0]!], ...NO_RECIPE });

  expect(existsSync(join(worktree, 'game/node_modules/.package-lock.json'))).toBe(true);
  expect(existsSync(join(worktree, FOLDER, 'node_modules'))).toBe(false);
  expect(read(repo.root, 'npm.log')).toBe('ci\n');
});

test('a lockless subfolder that declares dependencies the repository never installed still runs its install', async () => {
  fakeNpm();
  const worktree = worktreeOf({ [`${FOLDER}/package.json`]: '{}', 'tool/package.json': '{"devDependencies":{"left-pad":"1.0.0"}}' });

  await prepareWorktree(repo.repo, worktree, { install: ["cd 'tool' && npm ci", SKIPPED[0]!], ...NO_RECIPE });

  expect(read(repo.root, 'npm.log')).toBe('ci\nci\n');
  expect(existsSync(join(worktree, 'tool/node_modules'))).toBe(false);
});

test('a lockless subfolder that declares no dependencies and has no node_modules leaves the others\' installs skipped', async () => {
  fakeNpm();
  const worktree = worktreeOf({ [`${FOLDER}/package.json`]: '{}', 'docs/package.json': '{"name":"docs"}' });

  await prepareWorktree(repo.repo, worktree, { install: [SKIPPED[0]!], ...NO_RECIPE });

  expect(read(repo.root, 'npm.log')).toBeNull();
});

test('copy and link refuse a source or destination that leaves the repository or worktree through a symlink or `..`', async () => {
  const worktree = worktreeOf({ 'a.txt': 'a' });
  const outside = join(repo.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 's');
  symlinkSync(outside, join(repo.repo, 'escape')); // a committed symlink pointing out of the repository
  mkdirSync(join(repo.repo, 'exit'));
  writeFileSync(join(repo.repo, 'exit/f.txt'), 'x');
  symlinkSync(outside, join(worktree, 'exit')); // a worktree folder that leads out of it

  const run = (copy: string[], link: string[]) => prepareWorktree(repo.repo, worktree, { install: [], copy, link });
  await expect(run(['escape/secret.txt'], [])).rejects.toThrow('resolves outside the repository');
  await expect(run([], ['escape'])).rejects.toThrow('resolves outside the repository');
  await expect(run(['exit/f.txt'], [])).rejects.toThrow('resolves outside the worktree');
  await expect(run(['a.txt', '../a.txt'], [])).rejects.toThrow('not inside the worktree');
    expect(existsSync(join(outside, 'f.txt'))).toBe(false);

  await run(['a.txt'], ['a.txt', 'a.txt/node_modules', 'node_modules']); // an honest copy still works; a link into node_modules is skipped
  expect(read(worktree, 'a.txt')).toBe('a');
  expect(existsSync(join(worktree, 'node_modules'))).toBe(false);
});

test('with no seed repository, copies and links are both copied from the staged folder and every install runs', async () => {
  fakeNpm();
  const worktree = worktreeOf({ [`${FOLDER}/package.json`]: '{}' });
  const staged = join(repo.root, 'staged');
  mkdirSync(staged);
  writeFileSync(join(staged, 'local.env'), 'staged copy');
  writeFileSync(join(staged, 'config.json'), 'staged link');
  writeFileSync(join(repo.repo, 'config.json'), 'the repository\'s own');

  await prepareWorkspace(worktree, { install: [SKIPPED[0]!], copy: ['local.env'], link: ['config.json'] }, { stagedFilesDir: staged });

  expect([read(worktree, 'local.env'), read(worktree, 'config.json')]).toEqual(['staged copy', 'staged link']);
  expect(lstatSync(join(worktree, 'config.json')).isSymbolicLink()).toBe(false);
  expect(existsSync(join(worktree, FOLDER, 'node_modules'))).toBe(false);
  expect(read(repo.root, 'npm.log')).toBe('ci\n');
});

test('each install asks the safety box for the worktree it may write', async () => {
  fakeNpm();
  const worktree = worktreeOf({ [`${FOLDER}/package.json`]: '{}' });
  const places: object[] = [];
  await prepareWorkspace(worktree, { install: ['npm ci'], copy: [], link: [] }, { box: (place) => (places.push(place), undefined) });
  expect(places).toEqual([{ workDir: worktree, root: worktree }]);
});

test('validateRecipePaths accepts repository-relative paths and names what is wrong with the rest', () => {
  expect(() => validateRecipePaths('copy', ['.env', 'config/local.json'])).not.toThrow();
  expect(() => validateRecipePaths('copy', ['node_modules'])).not.toThrow(); // only a link of it is refused
  expect(() => validateRecipePaths('link', ['/etc/passwd'])).toThrow('not inside the worktree');
  expect(() => validateRecipePaths('copy', ['a/../../b'])).toThrow('not inside the worktree');
  expect(() => validateRecipePaths('link', ['app/node_modules/x'])).toThrow('never linked');
  expect(() => validateRecipePaths('link', 'a.txt')).toThrow('must be a list');
});
