import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { expandHome, inspectFolder } from './folder-inspect';

let starter: string;
beforeAll(() => {
  starter = mkdtempSync(join(tmpdir(), 'inspect-starter-'));
  execFileSync('git', ['init', '--quiet', '-b', 'main', starter]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: starter });
  return () => rmSync(starter, { recursive: true, force: true });
});

let dir = '';
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A git repository named `repo` on `main` holding `files`. */
function repo(files: Record<string, string>): string {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'inspect-')));
  const root = join(dir, 'repo');
  cpSync(starter, root, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

test.each([
  ['package.json', JSON.stringify({ name: 'web-app', scripts: { test: 'y' } })],
  ['Cargo.toml', '[package]\nname = "crate-x"\n'],
  ['README.md', '# nothing'],
])('names a repository by its folder, whatever its %s says, and runs nothing from it', async (file, text) => {
  const root = repo({ [file]: text, 'AGENTS.md': '# instructions' });
  expect(await inspectFolder(root)).toStrictEqual({ path: root, name: 'repo', branch: 'main', branches: ['main'], branchTotal: 1, envFiles: [], envFileTotal: 0, legacyRelay: null });
});

test('expands ~ against the home folder and refuses a folder that is not a git repository', async () => {
  const root = repo({});
  expect(expandHome('~/repo', dir)).toBe(root);
  expect(expandHome('~', dir)).toBe(dir);
  expect(expandHome('/abs')).toBe('/abs');
  expect((await inspectFolder('~/repo', dir)).path).toBe(root);
  mkdirSync(join(dir, 'plain'));
  await expect(inspectFolder(join(dir, 'plain'))).rejects.toMatchObject({ code: 'notFound', message: `No git repository at ${join(dir, 'plain')}.` });
});

test('a long branch or env file list is cut, and says how many there are', async () => {
  const names = Array.from({ length: 70 }, (_, i) => `.env.n${String(i).padStart(2, '0')}`);
  const root = repo({ '.gitignore': '.env*', ...Object.fromEntries(names.map((name) => [name, 'x'])) });
  execFileSync('git', ['update-ref', '--stdin'], { cwd: root, input: Array.from({ length: 220 }, (_, i) => `create refs/heads/b${i} HEAD\n`).join('') });
  const found = await inspectFolder(root);
  expect([found.branches.length, found.branchTotal, found.envFiles.length, found.envFileTotal]).toEqual([200, 221, 64, 70]);
  expect(found.branches[0]).toBe('main');
});
