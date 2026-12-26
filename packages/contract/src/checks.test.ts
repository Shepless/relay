import { describe, expect, test } from 'vitest';
import { detectDirectory, findSubfolders, formatCheckLabel, MAX_PROJECT_CHECKS, normalizeCheckCwd, normalizeProjectChecks, planProjectChecks, selectChecksForDiff, subfolderSearch, type DirectoryFiles, type ProjectCheck } from './index';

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
  [{ 'package.json': pkg({ check: 'x', test: 'y', lint: 'z' }) }, ['npm run check']],
  [{ 'package.json': pkg({ lint: 'x', ci: 'y' }) }, ['npm run ci']],
  [{ 'package.json': pkg({ build: 'b', test: 'y', lint: 'l', typecheck: 't' }) }, ['npm run typecheck', 'npm run lint', 'npm test', 'npm run build']],
  [{ 'package.json': pkg({ test: 'y' }), 'pnpm-lock.yaml': '' }, ['pnpm run test']],
  [{ 'package.json': pkg({ test: 'y' }), 'yarn.lock': '', 'package-lock.json': '' }, ['yarn run test']],
  [{ 'package.json': pkg({ test: 'y' }), 'bun.lockb': '' }, ['bun run test']],
  [{ 'package.json': pkg({ build: 'x' }, { packageManager: 'pnpm@9.1.0' }) }, ['pnpm run build']],
  [{ 'package.json': pkg({ test: 'echo "Error: no test specified" && exit 1', lint: ' ' }) }, []],
  [{ 'package.json': '{ not json' }, []],
  [{ 'Cargo.toml': '[package]\nname = "c"\n' }, ['cargo test']],
  [{ 'go.mod': 'module github.com/o/svc\n' }, ['go test ./...']],
  [{ 'pyproject.toml': '[project]\nname = "p"\n' }, ['pytest']],
  [{ 'pyproject.toml': '[tool.poetry]\nname = "p"\n' }, ['poetry run pytest']],
  [{ 'pyproject.toml': '[tool.ruff.lint]\n', 'uv.lock': '' }, ['uv run ruff check .', 'uv run pytest']],
  [{ 'ruff.toml': '' }, ['ruff check .']],
  [{ 'pytest.ini': '', 'uv.lock': '', 'poetry.lock': '' }, ['uv run pytest']],
  [{ 'tox.ini': '' }, ['pytest']],
  [{ Makefile: 'test :\n\ttrue\ncheck:\n\ttrue\n' }, ['make check']],
  [{ Makefile: 'test:\n\ttrue\nlint:\n\ttrue\n' }, ['make lint', 'make test']],
  [{ Makefile: 'build:\n\ttrue\n' }, []],
  [{}, []],
])('detects the checks of %j as %j', (files, checks) => {
  expect(detectDirectory(files).checks).toEqual(checks);
});

const member = (folder: string, scripts: Record<string, string>) => ({ folder, files: { 'package.json': pkg(scripts) } });
const workspace = (scripts: Record<string, string>, extra: object = { workspaces: ['packages/*'] }) => ({ 'package.json': pkg(scripts, extra) });
const labels = (...args: Parameters<typeof planProjectChecks>) => planProjectChecks(...args).map(formatCheckLabel);

test('a workspace without an umbrella check lists its members\' checks, keeping only the root scripts they do not repeat', () => {
  const root = { ...workspace({ lint: 'eslint .', test: 'pnpm -r test', build: 'tsc -b && pnpm -r build' }, {}), 'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n', 'pnpm-lock.yaml': '' };
  expect(labels(root, [member('packages/b', { test: 'y' }), member('packages/a', { build: 'x', test: 'y' })])).toEqual([
    'pnpm run lint', 'pnpm run build', 'packages/a: pnpm run test', 'packages/a: pnpm run build', 'packages/b: pnpm run test',
  ]);
});

test('an umbrella root check and a plain project keep the root\'s checks alone', () => {
  const members = [member('packages/a', { test: 'y' })];
  expect(labels(workspace({ check: 'x' }), members)).toEqual(['npm run check']);
  expect(labels(workspace({ test: 'y' }, {}), members)).toEqual(['npm test']);
});

/** The plan of a repository holding `root` and, by folder, `folders`, found as both readers find them. */
function planned(root: DirectoryFiles, folders: Record<string, Record<string, string>>): ProjectCheck[] {
  const search = subfolderSearch(root);
  if (search === null) return planProjectChecks(root, []);
  const paths = new Set(Object.keys(folders).flatMap((folder) => folder.split('/').map((_, index, all) => all.slice(0, index + 1).join('/'))));
  const walk = findSubfolders(search);
  let step = walk.next();
  while (step.done !== true) {
    const under = step.value === '' ? '' : `${step.value}/`;
    step = walk.next([...paths].filter((path) => path.startsWith(under) && !path.slice(under.length).includes('/')).map((path) => path.slice(under.length)));
  }
  return planProjectChecks(root, step.value.folders.map((folder) => ({ folder, files: folders[folder] === undefined ? {} : { 'package.json': pkg(folders[folder]) } })), step.value.complete);
}
const plannedLabels = (...args: Parameters<typeof planned>) => planned(...args).map(formatCheckLabel);

test('declared members decide which folders are searched: a custom parent is, excluded members and unrelated folders are not', () => {
  const folders = { 'tools/cli': { test: 'y' }, 'packages/a': { test: 'y' }, 'packages/build': { test: 'y' }, 'packages/old': { test: 'y' }, 'packages/a/fixtures/x': { test: 'y' }, 'examples': { test: 'y' }, 'apps/demo': { test: 'y' } };
  const scripts = { lint: 'eslint .', test: 'npm test --workspaces --if-present' };
  const patterns = ['tools/*', './packages/*/', '!packages/old'];
  const members = ['npm run lint', 'packages/a: npm test', 'packages/build: npm test', 'tools/cli: npm test'];
  expect(plannedLabels(workspace(scripts, { workspaces: patterns }), folders)).toEqual(members);
  const pnpm = { ...workspace({ lint: 'eslint .', test: 'npm test -ws' }, {}), 'pnpm-workspace.yaml': "packages:\n  - '!packages/old'\n  - tools/* # ours\n  - \"packages/*\"\n" };
  expect(plannedLabels(pnpm, folders)).toEqual(members);
  const { selected } = selectChecksForDiff(planned(workspace(scripts, { workspaces: patterns }), folders), ['tools/cli/src/a.ts']);
  expect(selected.map(formatCheckLabel)).toEqual(['npm run lint', 'tools/cli: npm test']);
});

test('`**` reaches members at any depth', () => {
  const folders = { 'libs/ui/button': { test: 'y' }, 'libs/node_modules/dep': { test: 'y' }, 'libs/ui/test/fixture': { test: 'y' } };
  expect(plannedLabels(workspace({ test: 'npm test -ws' }, { workspaces: ['libs/**', '!**/test/**'] }), folders)).toEqual(['libs/ui/button: npm test']);
});

test('brace alternatives include and exclude members, so a change inside one still runs its checks', () => {
  const folders = Object.fromEntries(['tools/cli', 'tools/old', 'tools/demo', 'packages/a', 'packages/old', 'packages/demo', 'fixtures'].map((folder) => [folder, { test: 'y' }]));
  const checks = planned(workspace({ lint: 'eslint .' }, { workspaces: ['tools/*', '!tools/{old,demo}'] }), folders);
  expect(checks.map(formatCheckLabel)).toEqual(['npm run lint', 'tools/cli: npm test']);
  expect(selectChecksForDiff(checks, ['tools/cli/src/a.ts'])).toMatchObject({ selected: checks, reason: 'scoped' });
  expect(plannedLabels(workspace({}, { workspaces: ['packages/*', '!packages/{old,demo}'] }), folders)).toEqual(['packages/a: npm test']);
  expect(plannedLabels(workspace({}, { workspaces: ['{tools/{cli,none},packages/*}', '!packages/{old,demo}'] }), folders)).toEqual(['packages/a: npm test', 'tools/cli: npm test']);
});

test('an npm exclusion written before the inclusion still applies', () => {
  const folders = { 'packages/a': { test: 'y' }, 'packages/old': { test: 'y' } };
  expect(plannedLabels(workspace({ test: 'npm test --workspaces' }, { workspaces: ['!packages/old', 'packages/*'] }), folders)).toEqual(['packages/a: npm test']);
});

test('a wildcard exclusion rules out a hidden member named outright', () => {
  expect(plannedLabels(workspace({}, { workspaces: ['tools/*', 'packages/.old', '!packages/*'] }), { 'tools/cli': { test: 'y' }, 'packages/.old': { test: 'y' } })).toEqual(['tools/cli: npm test']);
});

test.each([
  ['re-including one alternative', ['packages/*', '!packages/{old,demo}', 'packages/demo']],
  ['re-including it with a trailing slash', ['packages/*', '!packages/{old,demo}', 'packages/demo/']],
  ['a trailing slash on the exclusion', ['packages/*', '!packages/demo/', 'packages/demo']],
  ['an exclusion that matches the inclusion as written', ['packages/*', '!packages/?']],
])('the root keeps running the members when npm may cancel a whole pattern: %s', (_, workspaces) => {
  const checks = planned(workspace({ test: 'npm test --workspaces' }, { workspaces }), { 'packages/old': { test: 'y' }, 'packages/demo': { test: 'y' } });
  expect(checks.map(formatCheckLabel)).toEqual(['npm test']);
  expect(selectChecksForDiff(checks, ['packages/old/index.ts']).selected).toEqual(checks);
});

test.each([
  ['re-including one alternative', ['packages/*', '!packages/{old,demo}', 'packages/demo'], ['a', 'demo', 'old']],
  ['an exclusion only a closing slash keeps apart', ['packages/*', '!packages/demo/', 'packages/demo'], ['a', 'old']],
  ['cancelling one of two exclusions', ['packages/*', '!packages/old', '!packages/demo', 'packages/demo'], ['a', 'demo']],
  ['an exclusion written last', ['packages/*', 'packages/demo', '!packages/demo'], ['a', 'old']],
  ['a final `**` that needs a folder below', ['*/*', 'packages', '!packages/demo/**', 'packages/demo'], ['a', 'old']],
])('npm overrides are resolved member by member when no root script runs them: %s', (_, workspaces, names) => {
  const folders = Object.fromEntries(['packages/a', 'packages/old', 'packages/demo'].map((folder) => [folder, { test: 'y' }]));
  const members = names.map((name) => `packages/${name}: npm test`);
  expect(plannedLabels(workspace({}, { workspaces }), folders)).toEqual(members);
  const checks = planned(workspace({ lint: 'eslint .' }, { workspaces }), folders);
  expect(checks.map(formatCheckLabel)).toEqual(['npm run lint', ...members]);
  expect(selectChecksForDiff(checks, ['packages/a/index.ts']).selected.map(formatCheckLabel)).toEqual(['npm run lint', 'packages/a: npm test']);
});

test('a wildcard after a dot finds hidden members and cancels like any other', () => {
  const folders = { 'tools/cli': { test: 'y' }, 'packages/.old': { test: 'y' }, 'packages/a': { test: 'y' } };
  const both = ['packages/.old: npm test', 'tools/cli: npm test'];
  expect(plannedLabels(workspace({ test: 'npm test --workspaces' }, { workspaces: ['tools/*', 'packages/.*'] }), folders)).toEqual(both);
  const overridden = { workspaces: ['tools/*', '!packages/.*', 'packages/.old'] };
  expect(plannedLabels(workspace({}, overridden), folders)).toEqual(both);
  expect(plannedLabels(workspace({ test: 'npm test --workspaces' }, overridden), folders)).toEqual(['npm test']);
});

test.each([
  ['a character class', { workspaces: ['packages/*', '!packages/[od]*'] }, undefined],
  ['a brace range', { workspaces: ['packages/p{1..3}'] }, undefined],
  ['too many alternatives', { workspaces: [`packages/${'{a,b}'.repeat(7)}`] }, undefined],
  ['an inline pnpm list', {}, "packages: ['packages/*', '!packages/old']\n"],
  ['a quoted pnpm key', {}, `"packages": ['packages/*', '!packages/old']\n`],
  ['an anchored pnpm block', {}, "packages: &members\n  - 'packages/*'\n  - '!packages/old'\n"],
  ['a pnpm flow mapping', {}, '{"packages": ["packages/*", "!packages/old"]}\n'],
  ['a pnpm flow mapping over several lines', {}, '---\n{\n  "packages": ["packages/*", "!packages/old"]\n}\n'],
  ['a pnpm item on its own line', {}, "packages:\n  - packages/*\n  -\n    '!packages/old'\n"],
  ['an anchored pnpm item', {}, "packages:\n  - packages/*\n  - &old '!packages/old'\n"],
])('members declared with %s are left to the root, never guessed at', (_, extra, pnpm) => {
  const folders = { 'packages/a': { test: 'y' }, 'packages/old': { test: 'y' }, 'fixtures': { test: 'y' } };
  const root = (scripts: Record<string, string>) => ({ ...workspace(scripts, extra), ...(pnpm === undefined ? {} : { 'pnpm-workspace.yaml': pnpm }) });
  expect(plannedLabels(root({}), folders)).toEqual([]);
  expect(plannedLabels(root({ test: 'npm test -ws' }), folders)).toEqual(['npm test']);
});

test('a pnpm file that plainly declares no packages leaves the usual places to be searched', () => {
  const root = { ...workspace({}, {}), 'pnpm-workspace.yaml': "# settings\ncatalog:\n  packages: ^1.0.0\n'onlyBuiltDependencies':\n- esbuild\n" };
  expect(plannedLabels(root, { 'packages/a': { test: 'y' } })).toEqual(['packages/a: npm test']);
});

test.each([
  ['turbo run test', false], ['npx turbo test --continue', false], ['lerna run test --stream', false], ['pnpm -r --parallel run test', false], ["bun run --filter '*' test", false], ['yarn workspaces foreach -Apt run test', false],
  ['turbo run test:integration', true], ['turbo run test --filter=web', true], ['turbo run lint test', true], ['npm test --workspace packages/a', true], ['npm test -ws && node e2e.js', true], ['npm test -ws -- --shard=1/2', true],
])('the root test script `%s` is kept: %s', (script, kept) => {
  expect(plannedLabels(workspace({ test: script }), { 'packages/a': { test: 'y' }, 'packages/b': { lint: 'z' } }))
    .toEqual([...(kept ? ['npm test'] : []), 'packages/a: npm test', 'packages/b: npm run lint']);
});

test('a root fan-out stays, instead of the member checks it covers, when those could not all be listed', () => {
  const many = (count: number, scripts: Record<string, string>) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`packages/p${i}`, scripts]));
  const root = workspace({ test: 'npm test --workspaces', lint: 'eslint .' });
  expect(plannedLabels(root, many(33, { test: 'y' }))).toEqual(['npm run lint', 'npm test']);
  // more members than are searched
  expect(plannedLabels(root, many(65, { test: 'y' }))).toEqual(['npm run lint', 'npm test']);
  // a member whose own umbrella hides its test script is still tested by the root
  expect(plannedLabels(root, { 'packages/a': { check: 'tsc', test: 'y' }, 'packages/b': { test: 'y' } })).toEqual(['npm run lint', 'npm test', 'packages/a: npm run check']);
  // Nx may know targets no manifest shows
  expect(plannedLabels(workspace({ test: 'nx run-many -t test' }), { 'packages/a': { test: 'y', lint: 'z' } })).toEqual(['npm test', 'packages/a: npm run lint']);
});

test.each(['pretest', 'posttest'])('a root fan-out with a %s hook of its own stays, as no member check runs the hook', (hook) => {
  expect(plannedLabels(workspace({ test: 'npm test --workspaces', [hook]: 'node integration.js' }), { 'packages/a': { test: 'y', lint: 'z' } })).toEqual(['npm test', 'packages/a: npm run lint']);
});

test('over the cap, every folder keeps its tests before any folder keeps a build', () => {
  const members = Array.from({ length: 20 }, (_, i) => member(`packages/p${i}`, { build: 'x', test: 'y' }));
  const planned = planProjectChecks(workspace({}), members);
  expect(planned).toHaveLength(MAX_PROJECT_CHECKS);
  expect(planned.filter(({ command }) => command === 'npm test')).toHaveLength(20);
});

test('the first manifest that names a check decides it, and the first name decides the name', () => {
  expect(detectDirectory({ 'package.json': JSON.stringify({ name: 'only-name' }), Makefile: 'test:\n' })).toEqual({ name: 'only-name', checks: ['make test'] });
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
  [{ 'App.sln': '' }, ['dotnet test']],
  [{ 'Web.csproj': '' }, ['dotnet test']],
  [{ 'build.gradle.kts': '', gradlew: '' }, ['./gradlew test']],
  [{ 'build.gradle': '' }, ['gradle test']],
  [{ 'settings.gradle': '', gradlew: '' }, ['./gradlew test']],
  [{ 'settings.gradle.kts': '', gradlew: '' }, ['./gradlew test']],
  [{ 'pom.xml': '', mvnw: '' }, ['./mvnw test']],
  [{ 'pom.xml': '' }, ['mvn test']],
  [{ Gemfile: "gem 'rspec-rails'\n", Rakefile: '' }, ['bundle exec rspec']],
  [{ Gemfile: "gem 'rake'\n", Rakefile: '' }, ['bundle exec rake test']],
  [{ Gemfile: "gem 'rake'\n" }, []],
  [{ 'composer.json': '{"scripts":{"test":"phpunit"}}' }, ['composer test']],
  [{ 'composer.json': '{"require-dev":{"phpunit/phpunit":"^11"}}' }, ['vendor/bin/phpunit']],
  [{ 'composer.json': '{}' }, []],
  [{ 'Package.swift': '' }, ['swift test']],
  [{ 'pubspec.yaml': 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n' }, ['flutter test']],
  [{ 'pubspec.yaml': 'name: cli\n' }, ['dart test']],
  [{ 'mix.exs': 'def project, do: [app: :shop]\n' }, ['mix test']],
])('detects the check of the ecosystem in %j as %j', (files, checks) => {
  expect(detectDirectory(files).checks).toEqual(checks);
});
