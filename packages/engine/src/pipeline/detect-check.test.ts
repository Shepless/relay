import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { detectProjectChecks } from './detect-check';

const made: string[] = [];
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A repository holding exactly `files` (path -> content, folders made as needed). */
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-detect-check-'));
  made.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}
const pkg = (scripts: Record<string, string>, extra: object = {}): string => JSON.stringify({ name: 'app', scripts, ...extra });
/** The one command a repository's root check names, or undefined when it shows no checks. */
const rootCheck = (files: Record<string, string>): string | undefined => detectProjectChecks(repo(files))[0]?.command;

test('a package.json script is the check, the most thorough first, run through the repository\'s package manager', () => {
  expect(rootCheck({ 'package.json': pkg({ build: 'vite build', test: 'vitest run', check: 'tsc && vitest' }) })).toBe('npm run check');
  expect(detectProjectChecks(repo({ 'package.json': pkg({ test: 'vitest run', lint: 'eslint .' }), 'pnpm-lock.yaml': '' })).map(({ command }) => command)).toEqual(['pnpm run lint', 'pnpm run test']);
  expect(rootCheck({ 'package.json': pkg({ build: 'next build', dev: 'next dev' }), 'yarn.lock': '' })).toBe('yarn run build');
  expect(rootCheck({ 'package.json': pkg({ ci: 'bun test' }, { packageManager: 'bun@1.1.0' }) })).toBe('bun run ci');
  expect(rootCheck({ 'package.json': pkg({ test: 'vitest run' }) })).toBe('npm test');
});

test('npm init\'s failing test stub is no check, so the repository falls through to what else it shows', () => {
  const stub = pkg({ test: 'echo "Error: no test specified" && exit 1' });
  expect(rootCheck({ 'package.json': stub })).toBeUndefined();
  expect(rootCheck({ 'package.json': stub, 'Cargo.toml': '[package]' })).toBe('cargo test');
});

test('without a usable package.json: Rust, Go, Python (uv, poetry, plain) and a Makefile target, in that order', () => {
  expect(rootCheck({ 'package.json': '{not json', 'Cargo.toml': '', 'go.mod': '' })).toBe('cargo test');
  expect(rootCheck({ 'go.mod': 'module x', Makefile: 'check:\n\ttrue\n' })).toBe('go test ./...');
  expect(rootCheck({ 'pyproject.toml': '[project]', 'uv.lock': '' })).toBe('uv run pytest');
  expect(rootCheck({ 'pyproject.toml': '[tool.poetry]\nname = "x"' })).toBe('poetry run pytest');
  expect(rootCheck({ 'pytest.ini': '[pytest]' })).toBe('pytest');
  expect(rootCheck({ Makefile: 'build:\n\ttrue\ntest:\n\ttrue\ncheck: test\n' })).toBe('make check');
  expect(rootCheck({ Makefile: 'build:\n\ttrue\ntest : build\n\ttrue\n' })).toBe('make test');
});

test('a repository that shows no check yields nothing', () => {
  expect(detectProjectChecks(repo({ 'README.md': '# x', Makefile: 'build:\n\ttrue\n' }))).toEqual([]);
});

test('a root check decides alone: its subfolders are not searched', () => {
  expect(detectProjectChecks(repo({ 'package.json': pkg({ check: 'tsc' }), 'game/package.json': pkg({ lint: 'eslint .' }) }))).toEqual([{ cwd: '.', command: 'npm run check' }]);
});

test('a root without a check is searched one folder deep: real, visible, non-ignored folders by name, spaces kept, never a symlink', () => {
  const dir = repo({
    'game/package.json': pkg({ lint: 'eslint .' }), 'ticket fetcher/package.json': pkg({ test: 'vitest run' }), 'api/Cargo.toml': '',
    'node_modules/dep/package.json': pkg({ test: 'x' }), '.hidden/package.json': pkg({ test: 'x' }), 'docs/README.md': '', 'game/deep/Cargo.toml': '',
  });
  const outside = repo({ 'package.json': pkg({ test: 'x' }) });
  symlinkSync(outside, join(dir, 'linked'));
  expect(detectProjectChecks(dir)).toEqual([
    { cwd: 'api', command: 'cargo test' },
    { cwd: 'game', command: 'npm run lint' },
    { cwd: 'ticket fetcher', command: 'npm test' },
  ]);
});

test('a monorepo folder without a check of its own is searched one level further, and only such a folder', () => {
  expect(detectProjectChecks(repo({
    'apps/web/package.json': pkg({ test: 'x' }), 'services/api/go.mod': 'module a', 'docs/site/package.json': pkg({ test: 'x' }), 'apps/web/deep/go.mod': 'module d', 'App.csproj.user': '',
  }))).toEqual([{ cwd: 'apps/web', command: 'npm test' }, { cwd: 'services/api', command: 'go test ./...' }]);
});

test('a workspace root without an umbrella check is searched for the members it declares, each checked in its own folder', () => {
  expect(detectProjectChecks(repo({
    'package.json': pkg({ test: 'npm test --workspaces' }, { workspaces: ['tools/*', '!tools/old'] }),
    'tools/cli/package.json': pkg({ test: 'x', typecheck: 'tsc' }), 'tools/old/package.json': pkg({ test: 'x' }), 'apps/demo/package.json': pkg({ test: 'x' }),
  }))).toEqual([{ cwd: 'tools/cli', command: 'npm run typecheck' }, { cwd: 'tools/cli', command: 'npm test' }]);
});
