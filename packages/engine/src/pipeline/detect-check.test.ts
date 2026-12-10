import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { detectCheckCommand } from './detect-check';

const made: string[] = [];
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A repository holding exactly `files` (name -> content). */
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-detect-check-'));
  made.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}
const pkg = (scripts: Record<string, string>, extra: object = {}): string => JSON.stringify({ name: 'app', scripts, ...extra });

test('a package.json script is the check, the most thorough first, run through the repository\'s package manager', () => {
  expect(detectCheckCommand(repo({ 'package.json': pkg({ build: 'vite build', test: 'vitest run', check: 'tsc && vitest' }) }))).toBe('npm run check');
  expect(detectCheckCommand(repo({ 'package.json': pkg({ lint: 'eslint .', test: 'vitest run' }), 'pnpm-lock.yaml': '' }))).toBe('pnpm run test');
  expect(detectCheckCommand(repo({ 'package.json': pkg({ build: 'next build', dev: 'next dev' }), 'yarn.lock': '' }))).toBe('yarn run build');
  expect(detectCheckCommand(repo({ 'package.json': pkg({ ci: 'bun test' }, { packageManager: 'bun@1.1.0' }) }))).toBe('bun run ci');
});

test('npm init\'s failing test stub is no check, so the repository falls through to what else it shows', () => {
  const stub = pkg({ test: 'echo "Error: no test specified" && exit 1' });
  expect(detectCheckCommand(repo({ 'package.json': stub }))).toBeUndefined();
  expect(detectCheckCommand(repo({ 'package.json': stub, 'Cargo.toml': '[package]' }))).toBe('cargo test');
});

test('without a usable package.json: Rust, Go, Python (uv, poetry, plain) and a Makefile target, in that order', () => {
  expect(detectCheckCommand(repo({ 'package.json': '{not json', 'Cargo.toml': '', 'go.mod': '' }))).toBe('cargo test');
  expect(detectCheckCommand(repo({ 'go.mod': 'module x', Makefile: 'check:\n\ttrue\n' }))).toBe('go test ./...');
  expect(detectCheckCommand(repo({ 'pyproject.toml': '[project]', 'uv.lock': '' }))).toBe('uv run pytest');
  expect(detectCheckCommand(repo({ 'pyproject.toml': '[tool.poetry]\nname = "x"' }))).toBe('poetry run pytest');
  expect(detectCheckCommand(repo({ 'pytest.ini': '[pytest]' }))).toBe('pytest');
  expect(detectCheckCommand(repo({ Makefile: 'build:\n\ttrue\ntest:\n\ttrue\ncheck: test\n' }))).toBe('make check');
  expect(detectCheckCommand(repo({ Makefile: 'build:\n\ttrue\ntest : build\n\ttrue\n' }))).toBe('make test');
});

test('a repository that shows no check yields nothing', () => {
  expect(detectCheckCommand(repo({ 'README.md': '# x', Makefile: 'build:\n\ttrue\n' }))).toBeUndefined();
});
