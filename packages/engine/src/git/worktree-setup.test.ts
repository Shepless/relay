import { chmodSync, existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { commit, read, sh, tempRepo } from './fixture';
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
