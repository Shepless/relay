import { describe, expect, test } from 'vitest';
import { detectDirectory, formatCheckLabel, MAX_PROJECT_CHECKS, normalizeCheckCwd, normalizeProjectChecks, selectChecksForDiff, type ProjectCheck } from './index';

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

test('normalizes a list of checks in order, folders and commands trimmed', () => {
  expect(normalizeProjectChecks([{ command: ' npm test ' }, { cwd: './ticket fetcher/', command: 'npm run lint' }]))
    .toEqual({ ok: true, checks: [{ cwd: '.', command: 'npm test' }, { cwd: 'ticket fetcher', command: 'npm run lint' }] });
});

test.each([
  ['an empty command', [{ command: '  ' }]],
  ['a folder leaving the repository', [{ cwd: '../x', command: 'true' }]],
  ['a repeated check', [{ command: 'true' }, { cwd: '.', command: 'true' }]],
  ['too many checks', Array.from({ length: MAX_PROJECT_CHECKS + 1 }, (_, i) => ({ command: `c${i}` }))],
])('refuses %s', (_, inputs) => {
  expect(normalizeProjectChecks(inputs)).toMatchObject({ ok: false });
});

test('the same command in two folders is two checks, labelled by folder', () => {
  const result = normalizeProjectChecks([{ cwd: 'game', command: 'npm test' }, { cwd: 'ticket fetcher', command: 'npm test' }]);
  expect(result.ok && result.checks.map(formatCheckLabel)).toEqual(['game: npm test', 'ticket fetcher: npm test']);
  expect(formatCheckLabel({ cwd: '.', command: 'npm run check' })).toBe('npm run check');
});

describe('selectChecksForDiff', () => {
  const root: ProjectCheck = { cwd: '.', command: 'lint root' };
  const game: ProjectCheck = { cwd: 'game', command: 'npm run lint' };
  const fetcher: ProjectCheck = { cwd: 'ticket fetcher', command: 'npm test' };
  const select = (checks: ProjectCheck[], files?: string[]) => selectChecksForDiff(checks, files);

  test('no checks select nothing, and a lone check always runs whatever the diff', () => {
    expect(select([], ['a.ts'])).toEqual({ selected: [], skipped: [], reason: 'none' });
    expect(select([game], ['elsewhere/a.ts'])).toEqual({ selected: [game], skipped: [], reason: 'single' });
  });

  test.each([[undefined], [[]]])('an unknown or empty diff (%j) runs every check', (files) => {
    expect(select([game, fetcher], files)).toEqual({ selected: [game, fetcher], skipped: [], reason: 'unknown_diff' });
  });

  test('a diff inside one folder runs that folder and the root checks, and skips the rest', () => {
    expect(select([root, game, fetcher], ['./ticket fetcher/src/a.test.ts', 'ticket fetcher/b.ts'])).toEqual({ selected: [root, fetcher], skipped: [game], reason: 'scoped' });
  });

  test.each([['package.json'], ['.github/workflows/ci.yml'], ['shared/utils.ts']])('a shared file (%s) beside a folder change runs every check', (shared) => {
    expect(select([game, fetcher], ['game/a.ts', shared])).toMatchObject({ selected: [game, fetcher], skipped: [], reason: 'shared_files' });
  });

  test('a folder never claims a sibling that merely starts with its name', () => {
    expect(select([game, fetcher], ['gameplay/a.ts', 'game-old/b.ts'])).toMatchObject({ reason: 'shared_files' });
    expect(select([game, fetcher], ['game/sub/a.ts'])).toMatchObject({ selected: [game], skipped: [fetcher], reason: 'scoped' });
  });

  test('root checks alone cannot scope a diff: every file is shared', () => {
    expect(select([root, { cwd: '.', command: 'other' }], ['a.ts'])).toMatchObject({ reason: 'shared_files' });
  });
});

test.each([
  [{ 'App.sln': '' }, 'dotnet test'],
  [{ 'Web.csproj': '' }, 'dotnet test'],
  [{ 'build.gradle.kts': '', gradlew: '' }, './gradlew test'],
  [{ 'build.gradle': '' }, 'gradle test'],
  [{ 'settings.gradle': '', gradlew: '' }, './gradlew test'],
  [{ 'settings.gradle.kts': '', gradlew: '' }, './gradlew test'],
  [{ 'pom.xml': '', mvnw: '' }, './mvnw test'],
  [{ 'pom.xml': '' }, 'mvn test'],
  [{ Gemfile: "gem 'rspec-rails'\n", Rakefile: '' }, 'bundle exec rspec'],
  [{ Gemfile: "gem 'rake'\n", Rakefile: '' }, 'bundle exec rake test'],
  [{ Gemfile: "gem 'rake'\n" }, null],
  [{ 'composer.json': '{"scripts":{"test":"phpunit"}}' }, 'composer test'],
  [{ 'composer.json': '{"require-dev":{"phpunit/phpunit":"^11"}}' }, 'vendor/bin/phpunit'],
  [{ 'composer.json': '{}' }, null],
  [{ 'Package.swift': '' }, 'swift test'],
  [{ 'pubspec.yaml': 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n' }, 'flutter test'],
  [{ 'pubspec.yaml': 'name: cli\n' }, 'dart test'],
  [{ 'mix.exs': 'def project, do: [app: :shop]\n' }, 'mix test'],
])('detects the check of the ecosystem in %j as %j', (files, check) => {
  expect(detectDirectory(files).check).toBe(check);
});
