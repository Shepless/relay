import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { placeLocalFiles } from './local-files';

let base: string;
let n = 0;
let source: string;
let target: string;
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'relay-local-files-'));
});
afterAll(() => rm(base, { recursive: true, force: true }));
beforeEach(async () => {
  const dir = join(base, `t${n++}`);
  source = join(dir, 'source');
  target = join(dir, 'target');
  await mkdir(source, { recursive: true });
  await mkdir(target, { recursive: true });
  await put(target, 'tracked.env', 'repo');
  const git = (...args: string[]): void => void execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: target });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
});

async function put(root: string, path: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}
const exists = (path: string): Promise<boolean> => stat(join(target, path)).then(() => true, () => false);
const place = (files: string[], previouslyPlaced: string[] = []) => placeLocalFiles({ source, target, files, previouslyPlaced });

test('copies listed files, skips missing sources, and never overwrites a file tracked at HEAD', async () => {
  await put(source, '.env', 'secret');
  await put(source, 'conf/local.json', '{}');
  await put(source, 'tracked.env', 'from source');
  expect(await place(['.env', 'conf/local.json', 'tracked.env', 'absent.txt'])).toEqual(['.env', 'conf/local.json']);
  expect(await readFile(join(target, 'conf/local.json'), 'utf8')).toBe('{}');
  expect(await readFile(join(target, 'tracked.env'), 'utf8')).toBe('repo');
  expect(await exists('absent.txt')).toBe(false);
});

test('removes files placed earlier that are no longer listed, but never a tracked one', async () => {
  await put(source, '.env', 'secret');
  await place(['.env']);
  await place([], ['.env', 'tracked.env']);
  expect(await exists('.env')).toBe(false);
  expect(await exists('tracked.env')).toBe(true);
});

test('blocks paths and links that leave either folder', async () => {
  await expect(place(['../out.txt'])).rejects.toThrow(/outside the project/);
  await expect(place(['/etc/passwd'])).rejects.toThrow(/outside the project/);
  await put(base, 'secret.txt', 'x');
  await symlink(join(base, 'secret.txt'), join(source, 'link.txt'));
  await expect(place(['link.txt'])).rejects.toThrow(/outside the project/);
  await put(source, 'a/b.txt', 'x');
  await symlink(base, join(target, 'a'));
  await expect(place(['a/b.txt'])).rejects.toThrow(/outside the working copy/);
  expect(await readFile(join(base, 'b.txt'), 'utf8').catch(() => null)).toBeNull();
});
