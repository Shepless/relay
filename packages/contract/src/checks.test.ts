import { expect, test } from 'vitest';
import { detectDirectory, normalizeCheckCwd } from './index';

test.each([
  [undefined, '.'], [null, '.'], ['', '.'], ['.', '.'], ['./game/', 'game'], ['ticket fetcher', 'ticket fetcher'], ['a/./b', 'a/b'],
])('normalizes the check folder %j to %j', (raw, cwd) => {
  expect(normalizeCheckCwd(raw)).toEqual({ ok: true, cwd });
});

test.each(['/abs', '..', 'a/../b', 'a\\b', 'a\0b', 'a//b', '//', './/a'])('refuses the check folder %j', (raw) => {
  expect(normalizeCheckCwd(raw)).toMatchObject({ ok: false });
});

const pkg = (scripts: Record<string, string>, extra: object = {}): string => JSON.stringify({ name: 'app', scripts, ...extra });

test.each([
  [{ 'package.json': pkg({ check: 'x', test: 'y' }) }, 'npm run check'],
  [{ 'package.json': pkg({ test: 'y' }) }, 'npm test'],
  [{ 'package.json': pkg({ lint: 'x', ci: 'y' }) }, 'npm run ci'],
  [{ 'package.json': pkg({ test: 'y' }), 'pnpm-lock.yaml': '' }, 'pnpm run test'],
  [{ 'package.json': pkg({ test: 'y' }), 'yarn.lock': '', 'package-lock.json': '' }, 'yarn run test'],
  [{ 'package.json': pkg({ test: 'y' }), 'bun.lockb': '' }, 'bun run test'],
  [{ 'package.json': pkg({ build: 'x' }, { packageManager: 'pnpm@9.1.0' }) }, 'pnpm run build'],
  [{ 'package.json': pkg({ test: 'echo "Error: no test specified" && exit 1', lint: ' ' }) }, null],
  [{ 'package.json': '{ not json' }, null],
  [{ 'Cargo.toml': '[package]\nname = "c"\n' }, 'cargo test'],
  [{ 'go.mod': 'module github.com/o/svc\n' }, 'go test ./...'],
  [{ 'pyproject.toml': '[project]\nname = "p"\n' }, 'pytest'],
  [{ 'pyproject.toml': '[tool.poetry]\nname = "p"\n' }, 'poetry run pytest'],
  [{ 'pytest.ini': '', 'uv.lock': '', 'poetry.lock': '' }, 'uv run pytest'],
  [{ 'tox.ini': '' }, 'pytest'],
  [{ Makefile: 'test :\n\ttrue\ncheck:\n\ttrue\n' }, 'make check'],
  [{ Makefile: 'test :\n\ttrue\n' }, 'make test'],
  [{ Makefile: 'build:\n\ttrue\n' }, null],
  [{}, null],
])('detects the check of %j as %j', (files, check) => {
  expect(detectDirectory(files).check).toBe(check);
});

test('the first manifest that names a check decides it, and the first name decides the name', () => {
  expect(detectDirectory({ 'package.json': JSON.stringify({ name: 'only-name' }), Makefile: 'test:\n' })).toEqual({ name: 'only-name', check: 'make test' });
  expect(detectDirectory({ 'go.mod': 'module a/svc\n' }).name).toBe('svc');
});
