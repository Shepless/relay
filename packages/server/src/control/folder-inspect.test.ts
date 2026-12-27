import type { RunId } from '@relay-v3/contract';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { getPriority, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { addProjectHandlers } from './add-project';
import { trialChecks } from './check-trial';
import { controlStore, testGovernor } from './fixture';
import { expandHome, inspectFolder } from './folder-inspect';
import { LeaseArbiter } from './leases';

let dir = '';
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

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
  expect(await inspectFolder(root)).toMatchObject({ path: root, name, branch: 'main', detectedChecks: checkCommand === null ? [] : [{ cwd: '.', command: checkCommand }] });
});

test('the first manifest that names a check command decides it, and the first name decides the name', async () => {
  const root = repo({ 'package.json': JSON.stringify({ name: 'only-name' }), 'Makefile': 'test:\n\ttrue\n' });
  expect(await inspectFolder(root)).toMatchObject({ name: 'only-name', detectedChecks: [{ cwd: '.', command: 'make test' }] });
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
  expect(await inspectFolder(root)).toMatchObject({ detectedChecks: [{ cwd: '.', command: 'make check' }] });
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

test('a workspace root without an umbrella check lists each member\'s checks', async () => {
  const root = repo({ 'package.json': JSON.stringify({ workspaces: ['tools/*', '!tools/old'] }), 'tools/web/package.json': npmTest, 'tools/api/go.mod': 'module m\n', 'tools/old/package.json': npmTest, 'apps/demo/package.json': npmTest });
  expect((await inspectFolder(root)).detectedChecks).toEqual([{ cwd: 'tools/api', command: 'go test ./...' }, { cwd: 'tools/web', command: 'npm test' }]);
});

test('a trial runs each check once in its folder and tells a failing one from one that could not run', async () => {
  const root = repo({ 'sub/marker': '' });
  const trials = await trialChecks(root, [
    { cwd: 'sub', command: 'test -f marker && test "$CI" = 1' },
    { cwd: '.', command: 'exit 1' },
    { cwd: '.', command: 'no-such-tool-here' },
  ]);
  expect(trials.map(({ outcome }) => outcome)).toEqual(['passed', 'failed', 'did_not_run']);
});

test('a trial is bounded: a slow check is stopped, and none starts once the shared time is spent', async () => {
  const root = repo({});
  const trials = await trialChecks(root, [{ cwd: '.', command: 'sleep 30' }, { cwd: '.', command: 'true' }], { perCheckMs: 100, totalMs: 100 });
  expect(trials.map(({ outcome }) => outcome)).toEqual(['timed_out', 'timed_out']);
});

test('a trial is held to its slot\'s budget: worker hints in its environment, and a lower priority', async () => {
  const root = repo({});
  // A host that opts out of containment would run the trial un-niced; this proves the lowering itself.
  vi.stubEnv('RELAY_CONTAINMENT', '');
  const budget = { cpuCores: 3, nice: 5, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' as const };
  const trials = await trialChecks(root, [{ cwd: '.', command: `test "$VITEST_MAX_WORKERS" = 3 && node -e "process.exit(require('node:os').getPriority() >= ${Math.min(19, getPriority() + budget.nice)} ? 0 : 1)"` }], { budget });
  expect(trials.map(({ outcome }) => outcome)).toEqual(['passed']);
});

test('a trial that times out gives its test slot back to whoever waits', async () => {
  const root = repo({});
  const sent: unknown[] = [];
  const leases = new LeaseArbiter(controlStore({ now: 1 }), { governor: testGovernor().governor, ttlMs: 60_000, send: (projectId, answer) => sent.push([projectId, answer.type]), now: () => 1 });
  const trial = leases.withHostTestSlot(() => trialChecks(root, [{ cwd: '.', command: 'sleep 30' }], { perCheckMs: 50 }));
  leases.receive('p-a', { type: 'lease.request', requestId: 'a1', kind: 'test', runId: 'r' as RunId });
  expect(sent).toEqual([]);
  expect((await trial).map(({ outcome }) => outcome)).toEqual(['timed_out']);
  expect(sent).toEqual([['p-a', 'lease.grant']]);
});

test('a trial runs only the list that was reviewed: one that changed since, even while waiting for a slot, runs nothing', async () => {
  const manifest = (...scripts: string[]) => JSON.stringify({ scripts: Object.fromEntries(scripts.map((script) => [script, `echo ${script} >> ran.log`])) });
  const root = repo({ 'package.json': manifest('lint') });
  let whileWaiting = (): void | Promise<void> => undefined;
  const governor: Pick<LeaseArbiter, 'withHostTestSlot'> = {
    withHostTestSlot: async (work) => {
      await whileWaiting();
      return work(undefined);
    },
  };
  const browse = addProjectHandlers({ store: controlStore({ now: 1 }), governor })['global.projects.browse'];
  const reviewed = async () => (await browse({ op: 'inspect', path: root })).inspection?.detectedChecks ?? [];
  const lintOnly = await reviewed();
  expect(lintOnly).toEqual([{ cwd: '.', command: 'npm run lint' }]);

  whileWaiting = () => writeFileSync(join(root, 'package.json'), manifest('lint', 'build'));
  await expect(browse({ op: 'trial', path: root, checks: lintOnly })).rejects.toMatchObject({ code: 'conflict' });
  expect(existsSync(join(root, 'ran.log'))).toBe(false);

  // reviewed again, the new list runs; while it waits for its slot, a try of another list is refused instead of answered with it
  const both = await reviewed();
  let grantSlot = (): void => undefined;
  let trial: ReturnType<typeof browse> | undefined;
  await new Promise<void>((queued) => {
    whileWaiting = () => new Promise<void>((granted) => {
      grantSlot = granted;
      queued();
    });
    trial = browse({ op: 'trial', path: root, checks: both });
  });
  await expect(browse({ op: 'trial', path: root, checks: lintOnly })).rejects.toThrow('A different list of checks is being tried');
  grantSlot();
  expect((await trial)?.trials).toEqual(both.map((check) => ({ ...check, outcome: 'passed' })));
  expect(readFileSync(join(root, 'ran.log'), 'utf8')).toBe('lint\nbuild\n');
});
