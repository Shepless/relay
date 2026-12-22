import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { expandHome, inspectFolder } from './folder-inspect';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A git repository named `repo` on `main` holding `files`. */
function repo(files: Record<string, string>): string {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'inspect-')));
  const root = join(dir, 'repo');
  mkdirSync(root);
  execFileSync('git', ['init', '--quiet', '-b', 'main', root]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: root });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

test.each([
  ['package.json', JSON.stringify({ name: 'web-app', scripts: { check: 'x', test: 'y' } }), 'web-app', 'npm run check'],
  ['package.json', JSON.stringify({ name: 'lib', scripts: { test: 'y' } }), 'lib', 'npm test'],
  ['package.json', JSON.stringify({ name: '   ', scripts: { check: ' ', test: 'y' } }), 'repo', 'npm test'],
  ['Cargo.toml', '[package]\nname = "crate-x"\nversion = "1.0.0"\n', 'crate-x', 'cargo test'],
  ['go.mod', 'module github.com/o/svc\n\ngo 1.22\n', 'svc', 'go test ./...'],
  ['pyproject.toml', '[project]\nname = "pkg"\n', 'pkg', 'pytest'],
  ['Makefile', 'build:\n\ttrue\ncheck:\n\ttrue\n', 'repo', 'make check'],
  ['README.md', '# nothing', 'repo', null],
])('inspects a repository by its %s', async (file, text, name, checkCommand) => {
  const root = repo({ [file]: text });
  expect(await inspectFolder(root)).toMatchObject({ path: root, name, branch: 'main', checkCommand, detectedChecks: checkCommand === null ? [] : [{ cwd: '.', command: checkCommand }] });
});

test('the first manifest that names a check command decides it, and the first name decides the name', async () => {
  const root = repo({ 'package.json': JSON.stringify({ name: 'only-name' }), 'Makefile': 'test:\n\ttrue\n' });
  expect(await inspectFolder(root)).toMatchObject({ name: 'only-name', checkCommand: 'make test' });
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

const npmTest = JSON.stringify({ name: 'sub', scripts: { test: 'y' } });

test('a root check wins and its subfolders are not scanned', async () => {
  const root = repo({ Makefile: 'check:\n', 'game/package.json': npmTest });
  expect(await inspectFolder(root)).toMatchObject({ checkCommand: 'make check', detectedChecks: [{ cwd: '.', command: 'make check' }] });
});

test('a root without a check lists the checks of its real, visible, non-ignored subfolders by name, spaces included', async () => {
  const root = repo({
    'ticket fetcher/package.json': npmTest,
    'game/go.mod': 'module x/game\n',
    'docs/README.md': '#',
    'node_modules/dep/package.json': npmTest,
    '.hidden/package.json': npmTest,
    'game/inner/package.json': npmTest,
  });
  mkdirSync(join(dir, 'outside'));
  writeFileSync(join(dir, 'outside', 'package.json'), npmTest);
  symlinkSync(join(dir, 'outside'), join(root, 'linked'));
  expect(await inspectFolder(root)).toMatchObject({
    checkCommand: null,
    detectedChecks: [{ cwd: 'game', command: 'go test ./...' }, { cwd: 'ticket fetcher', command: 'npm test' }],
  });
});

test('subfolder detection is capped at 64 folders scanned and 32 checks found', async () => {
  const folders = Array.from({ length: 70 }, (_, i) => `p${String(i).padStart(2, '0')}`);
  const root = repo(Object.fromEntries(folders.map((folder) => [`${folder}/go.mod`, 'module m\n'])));
  const { detectedChecks } = await inspectFolder(root);
  expect(detectedChecks).toHaveLength(32);
  expect(detectedChecks[31]?.cwd).toBe('p31');
});
