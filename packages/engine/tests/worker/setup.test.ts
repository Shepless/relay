import type { SetupConfig } from '@relay-v3/contract';
import { readSetup } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { commit, sh, tempRepo } from '../_helpers/git';
import { testProject } from '../_helpers/pipeline';
import { namedFiles } from '../../src/execution/command-files';
import { placeLocalFiles } from '../../src/execution/local-files';
import { prepareMachineTools } from '../../src/execution/machine-tools';
import { runSetupCommand, SetupError } from '../../src/execution/setup-command';
import { setupEnv } from '../../src/execution/setup-env';
import { checkpointWorkspace, commandEnv, ensureWorkspace, invalidateWorkspaceStamp, type WorkspaceInput } from '../../src/execution/setup-runner';
import { parseEngineArgs } from '../../src/index';
import { importLegacySetup } from '../../src/setup/legacy-import';

describe('boundary', () => {
// The shared execution layer and visual QA run the same on the main computer and a remote worker: nothing they import,
// directly or through another module, may reach a database or the parts only one of the two has.

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const IMPORT = /(?:^|\n)\s*(?:import|export)\s([^'";]*?\sfrom\s)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/g;
/** Packages that are pure, or reach only the machine the code runs on; `@relay-v3/storage` itself opens the databases. */
const PACKAGES = /^(node:(?!sqlite)|@relay-v3\/contract$|@relay-v3\/storage\/(cdp|progress-deadline)$)/;
/** Engine folders that hold records, screens or serving. */
const MAIN_ONLY = /^(views|server|recipes|tools)\//;
const DATABASE_NAMES = /\b(SqlConnection|RecipeStore)\b/;

const sourcesIn = (folder: string): string[] =>
  readdirSync(join(SRC, folder)).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts')).map((name) => join(SRC, folder, name));

test('the shared execution and visual QA modules reach no database and no host mode', () => {
  const queue = [...sourcesIn('execution'), ...sourcesIn('visual-qa')];
  const seen = new Set(queue);
  const broken: string[] = [];
  for (let file = queue.pop(); file; file = queue.pop()) {
    const from = relative(SRC, file);
    for (const [, names, named, dynamic] of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const specifier = (named ?? dynamic)!;
      if (DATABASE_NAMES.test(names ?? '')) broken.push(`${from} imports ${names!.trim()} ${specifier}`);
      if (!specifier.startsWith('.')) {
        if (!PACKAGES.test(specifier)) broken.push(`${from} imports ${specifier}`);
        continue;
      }
      const target = `${resolve(dirname(file), specifier)}.ts`;
      if (MAIN_ONLY.test(relative(SRC, target).replaceAll('\\', '/'))) broken.push(`${from} imports ${specifier}`);
      else if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  expect(broken).toEqual([]);
});
});

describe('command-files', () => {
const tracked = new Set(['scripts/install.sh', 'tools/pins.txt', 'README.md']);

test('finds quoted, assigned and plain repo paths; ignores words that are not tracked files', () => {
  const command = `RELAY_TOOLS="$TOOLS_DIR" sh './scripts/install.sh' --pins=tools/pins.txt && echo README.md.bak ../scripts/install.sh /scripts/install.sh missing.sh`;
  expect(namedFiles(command, tracked)).toEqual(['scripts/install.sh', 'tools/pins.txt']);
});

test('names every tracked file the command does, however many', () => {
  const many = Array.from({ length: 40 }, (_, i) => `f${i}`);
  expect(namedFiles(many.join(' '), new Set(many))).toEqual([...many].sort());
});
});

describe('local-files', () => {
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
});

describe('machine-tools', () => {
let base: string;
let n = 0;
let checkout: string;
let toolsRoot: string;
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'relay-tools-'));
});
afterAll(async () => {
  execFileSync('chmod', ['-R', 'u+w', base]); // the tool folders are read-only
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  const dir = join(base, `t${n++}`);
  checkout = join(dir, 'checkout');
  toolsRoot = join(dir, 'tools');
  await mkdir(checkout, { recursive: true });
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' });
  git('init', '-q');
  await write('install.sh', 'mkdir -p "$TOOLS_DIR/bin"');
  await write('check.sh', 'echo check');
  git('add', '-A');
});

const write = (name: string, text: string): Promise<void> => writeFile(join(checkout, name), text);
const options = (extra: object = {}) => ({ toolsRoot, platform: 'linux', arch: 'x64', ...extra });
const COMMAND = 'sh install.sh';
const keys = async (): Promise<string[]> => (await readdir(toolsRoot)).filter((name) => name.endsWith('.ready'));

describe('prepareMachineTools', () => {
  test('the key ignores checks and unrelated files, follows the named script, and both folders coexist', async () => {
    const first = await prepareMachineTools(checkout, COMMAND, options());
    await write('check.sh', 'echo changed');
    await write('unrelated.txt', 'x');
    expect((await prepareMachineTools(checkout, COMMAND, options())).key).toBe(first.key);
    await write('install.sh', 'mkdir -p "$TOOLS_DIR/other"');
    const second = await prepareMachineTools(checkout, COMMAND, options());
    expect(second.key).not.toBe(first.key);
    expect(await keys()).toHaveLength(2);
    expect((await prepareMachineTools(checkout, COMMAND, options({ platform: 'darwin' }))).key).not.toBe(second.key);
  });

  test('a failed build leaves no ready marker or folder, and a stopped one rethrows the stop', async () => {
    await write('install.sh', 'echo half > "$TOOLS_DIR/x"; exit 3');
    execFileSync('git', ['add', '-A'], { cwd: checkout });
    const error = await prepareMachineTools(checkout, COMMAND, options()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SetupError);
    expect((error as SetupError).code).toBe('machine_setup_failed');
    expect(await readdir(toolsRoot)).toEqual([]);

    // Stopped mid-build, once the command has written part of the folder (not from onLaunch: the stop listener is not yet attached).
    await write('install.sh', 'echo half > "$TOOLS_DIR/x"; echo started; exec sleep 30');
    const stop = new AbortController();
    const onOutput = (): void => stop.abort(new Error('stopped'));
    await expect(prepareMachineTools(checkout, COMMAND, options({ signal: stop.signal, onOutput }))).rejects.toThrow('stopped');
    expect(await readdir(toolsRoot)).toEqual([]);
  });

  test('hashes a lockfile over 1 MiB to its last byte', async () => {
    const lock = 'x'.repeat(3 * 1_048_576);
    await write('pnpm-lock.yaml', lock);
    execFileSync('git', ['add', '-A'], { cwd: checkout });
    const command = `${COMMAND} pnpm-lock.yaml`;
    const first = await prepareMachineTools(checkout, command, options());
    await write('pnpm-lock.yaml', `${lock.slice(1)}y`);
    expect((await prepareMachineTools(checkout, command, options())).key).not.toBe(first.key);
  });

  test('refuses a named file that points outside the project', async () => {
    await writeFile(join(checkout, '..', 'outside.sh'), 'echo outside');
    await symlink(join(checkout, '..', 'outside.sh'), join(checkout, 'link.sh'));
    execFileSync('git', ['add', '-A'], { cwd: checkout });
    const error = await prepareMachineTools(checkout, 'sh link.sh', options()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SetupError);
    expect((error as SetupError).code).toBe('machine_setup_failed');
    expect((error as SetupError).message).toContain('points outside the project');
  });

  test('keeps at most four folders and drops ones unused for 14 days (injected clock)', async () => {
    const day = 24 * 3_600_000;
    let clock = Date.parse('2026-01-01T00:00:00Z');
    const now = (): number => clock;
    const built: string[] = [];
    const buildNext = async (): Promise<void> => {
      await write('install.sh', `mkdir -p "$TOOLS_DIR"; : ${built.length}`);
      built.push((await prepareMachineTools(checkout, COMMAND, options({ now }))).key);
      clock += 1000;
    };
    for (let i = 0; i < 4; i++) await buildNext();

    // Another project's build in flight in this process must not use up this project's room.
    await write('hold.sh', 'echo started; exec sleep 30');
    execFileSync('git', ['add', 'hold.sh'], { cwd: checkout });
    const hold = new AbortController();
    let started!: () => void;
    const holding = new Promise<void>((done) => { started = done; });
    const other = prepareMachineTools(checkout, 'sh hold.sh', { ...options(), toolsRoot: `${toolsRoot}-other/`, signal: hold.signal, onOutput: () => started() });
    await holding;
    await buildNext();
    hold.abort(new Error('stopped'));
    await expect(other).rejects.toThrow('stopped');
    expect(await keys()).toHaveLength(4);
    expect(await keys()).not.toContain(`${built[0]}.ready`);

    clock += 15 * day;
    await utimes(join(toolsRoot, `${built[4]}.ready`), new Date(clock), new Date(clock)); // used today
    await prepareMachineTools(checkout, COMMAND, options({ now }));
    expect(await keys()).toEqual([`${built[4]}.ready`]);
  });
});
});

describe('setup-command', () => {
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-setup-command-'));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const run = (command: string, onOutput?: () => void) =>
  runSetupCommand({ command, cwd: dir, env: {}, failure: 'workspace_setup_failed', idleTimeoutMs: 600, onOutput });

test('a setup that keeps printing outlasts the silence limit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let heard: () => void = () => undefined;
  // It prints only when told to, so the fake clock alone says how long each silence was.
  const done = run('for i in 1 2 3; do while [ ! -e go$i ]; do sleep 0.01; done; echo $i; done', () => heard());
  for (const i of [1, 2, 3]) {
    await vi.advanceTimersByTimeAsync(500);
    const printed = new Promise<void>((resolve) => (heard = resolve));
    writeFileSync(join(dir, `go${i}`), '');
    await Promise.race([printed, done]);
  }
  await done;
  expect(existsSync(join(dir, 'go3'))).toBe(true);
});

test('a silent setup is stopped, its process killed', async () => {
  await expect(run('echo started; exec sleep 30')).rejects.toMatchObject({ code: 'workspace_setup_failed', reason: expect.stringContaining('timed out') });
});
});

describe('setup-env', () => {
const tools = { dir: '/tools/k', path: ['bin', 'sub/bin'] };

test('checks and AI tools get the tools folder and PATH, never the workspace or main checkout', () => {
  expect(setupEnv({ tools, inheritedPath: '/usr/bin' })).toEqual({
    TOOLS_DIR: '/tools/k',
    PATH: [join('/tools/k', 'bin'), join('/tools/k', 'sub/bin'), '/usr/bin'].join(delimiter),
  });
});

test('workspace setup also gets WORKSPACE_PATH, and PROJECT_ROOT only on this computer', () => {
  expect(setupEnv({ tools: null, inheritedPath: '/usr/bin', workspace: { path: '/w', projectRoot: '/p' } })).toEqual({ WORKSPACE_PATH: '/w', PROJECT_ROOT: '/p' });
  expect(setupEnv({ tools: null, inheritedPath: undefined, workspace: { path: '/w' } })).toEqual({ WORKSPACE_PATH: '/w' });
});
});

describe('setup-runner', () => {
let base: string;
let n = 0;
let dir: string;
let main: string;
let input: WorkspaceInput;
const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
const commit = (name: string): void => {
  execFileSync('sh', ['-c', `echo ${name} > ${name}`], { cwd: dir });
  git('add', '-A');
  git('commit', '-q', '-m', name);
};
const runs = async (): Promise<number> => (await readFile(join(dir, 'ran.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
const config = (extra: Partial<SetupConfig> = {}): SetupConfig => ({ machine: null, workspaceCommand: 'echo run >> ran.log', localFiles: [], ...extra });
const use = (setup: SetupConfig): void => void (input = { ...input, setup });

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'relay-runner-'));
});
afterAll(async () => {
  execFileSync('chmod', ['-R', 'u+w', base]); // the tool folders are read-only
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  const root = join(base, `t${n++}`);
  dir = join(root, 'copy');
  main = join(root, 'main');
  await mkdir(dir, { recursive: true });
  await mkdir(main, { recursive: true });
  git('init', '-q');
  commit('first');
  input = { dir, stampFile: join(root, 'stamp', 'setup.json'), setup: config(), projectRoot: main };
});

test('runs once per commit and settings; checkpoint keeps own work current; a foreign move or new settings run again', async () => {
  expect((await ensureWorkspace(input)).ranSetup).toBe(true);
  expect((await ensureWorkspace(input)).ranSetup).toBe(false);
  commit('own');
  await checkpointWorkspace(dir, input.stampFile);
  expect((await ensureWorkspace(input)).ranSetup).toBe(false);
  commit('foreign');
  expect((await ensureWorkspace(input)).ranSetup).toBe(true);
  use(config({ workspaceCommand: 'echo run >> ran.log; true' }));
  expect((await ensureWorkspace(input)).ranSetup).toBe(true);
  expect(await runs()).toBe(3);
});

test('a checkpoint without a current stamp changes nothing, and invalidating owes setup again', async () => {
  await checkpointWorkspace(dir, input.stampFile);
  expect((await ensureWorkspace(input)).ranSetup).toBe(true);
  await invalidateWorkspaceStamp(input.stampFile);
  expect((await ensureWorkspace(input)).ranSetup).toBe(true);
});

test('a failed or stopped setup stays owed', async () => {
  use(config({ workspaceCommand: 'exit 3' }));
  await expect(ensureWorkspace(input)).rejects.toBeInstanceOf(SetupError);
  use(config({ workspaceCommand: 'echo run >> ran.log' }));
  const stop = new AbortController();
  stop.abort(new Error('stopped'));
  await expect(ensureWorkspace(input, { signal: stop.signal })).rejects.toThrow('stopped');
  expect((await ensureWorkspace(input)).ranSetup).toBe(true);
});

test('local files are placed and removed with the list, even with no folder left to copy from; nothing to do runs nothing', async () => {
  await writeFile(join(main, '.env'), 'x');
  input = { ...input, projectRoot: undefined, localFilesFrom: main }; // a remote worker: only a staged folder, sent while files are listed
  use(config({ workspaceCommand: null, localFiles: ['.env'] }));
  expect((await ensureWorkspace(input)).ranSetup).toBe(true);
  expect(await readFile(join(dir, '.env'), 'utf8')).toBe('x');
  input = { ...input, localFilesFrom: undefined };
  use(config({ workspaceCommand: null }));
  expect((await ensureWorkspace(input)).ranSetup).toBe(true);
  expect(await readFile(join(dir, '.env')).catch(() => null)).toBeNull();
  expect((await ensureWorkspace(input)).ranSetup).toBe(false);
});

test('only workspace setup sees the workspace and main checkout; checks and tools get the tools env', async () => {
  const toolsRoot = join(base, `tools${n}`);
  await writeFile(join(dir, 'install.sh'), 'mkdir -p "$TOOLS_DIR/bin"');
  git('add', '-A');
  git('commit', '-q', '-m', 'tools');
  use(config({ machine: { command: 'sh install.sh', path: ['bin'], os: [] }, workspaceCommand: 'echo "$WORKSPACE_PATH|$PROJECT_ROOT|$TOOLS_DIR" > seen.txt' }));
  input = { ...input, toolsRoot };
  const { env } = await ensureWorkspace(input);
  expect(await readFile(join(dir, 'seen.txt'), 'utf8')).toBe(`${dir}|${main}|${env.TOOLS_DIR}\n`);
  expect(Object.keys(env).sort()).toEqual(['PATH', 'TOOLS_DIR']);
  expect(await commandEnv(input)).toEqual(env);
});
});

describe('legacy-import', () => {
let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

const RELAY_FILE = JSON.stringify({ version: '1', os: ['linux', 'darwin'], setup: 'scripts/relay-setup-tools.sh', path: ['node/bin'] });
const MACHINE = { command: `RELAY_TOOLS="$TOOLS_DIR" sh 'scripts/relay-setup-tools.sh'`, path: ['node/bin'], os: ['linux', 'darwin'] };

function project(consents: Record<string, unknown> = { 'recipe:build': { install: ['npm ci'], copy: ['.env'] }, 'recipe:run': { start: 'npm start' } }) {
  const conn = testProject();
  for (const [key, value] of Object.entries(consents)) {
    conn.prepare('INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, 1)').run(key, key, JSON.stringify(value));
  }
  return conn;
}
const keys = (conn: ReturnType<typeof project>) => (conn.prepare("SELECT key FROM standing_consents WHERE key <> 'archive:architecture:settings' ORDER BY key").all() as { key: string }[]).map((row) => row.key);

test('imports the recipe and committed file once, drops only the build recipe, and does nothing on a second start', async () => {
  commit(repo.repo, { 'relay.environment.json': RELAY_FILE });
  const conn = project();

  expect(await importLegacySetup(conn, repo.repo, 'main')).toBe(true);
  expect(readSetup(conn)).toEqual({ machine: MACHINE, workspaceCommand: 'npm ci', localFiles: ['.env'] });
  expect(keys(conn)).toEqual(['recipe:run']);

  conn.prepare('INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, 1)').run('recipe:build', 'b', '{"install":["x"]}');
  expect(await importLegacySetup(conn, repo.repo, 'main')).toBe(false);
  expect(readSetup(conn).workspaceCommand).toBe('npm ci');
  expect(keys(conn)).toEqual(['recipe:run']);
});

test('an unreadable repository leaves the import pending, and the next start imports it', async () => {
  const conn = project();
  expect(await importLegacySetup(conn, `${repo.root}/missing`, 'main')).toBe(false);
  expect(await importLegacySetup(conn, repo.repo, 'no-such-branch')).toBe(false);
  expect(readSetup(conn).workspaceCommand).toBeNull();
  expect(keys(conn)).toContain('recipe:build');

  commit(repo.repo, { 'relay.environment.json': RELAY_FILE });
  expect(await importLegacySetup(conn, repo.repo, 'main')).toBe(true);
  expect(readSetup(conn).machine).toEqual(MACHINE);
});

test('a file that fails validation imports nothing of itself, and the recipe and the finish still happen', async () => {
  commit(repo.repo, { 'relay.environment.json': JSON.stringify({ version: '1', os: ['linux'], setup: '../escape.sh' }) });
  const conn = project();
  expect(await importLegacySetup(conn, repo.repo, 'main')).toBe(true);
  expect(readSetup(conn)).toEqual({ machine: null, workspaceCommand: 'npm ci', localFiles: ['.env'] });
  expect(sh(repo.repo, 'status', '--porcelain')).toBe('');
});

test('a project with no saved recipe and no file just finishes', async () => {
  const conn = project({});
  expect(await importLegacySetup(conn, repo.repo, 'main')).toBe(true);
  expect(readSetup(conn)).toEqual({ machine: null, workspaceCommand: null, localFiles: [] });
});
});

describe('engine arguments', () => {
test('the engine takes its project folder from --project-dir, its repository from --repo-dir (else the project folder), and refuses to start without one', () => {
  expect(parseEngineArgs(['--project-dir', '/p/a'])).toEqual({ projectDir: '/p/a', repoDir: '/p/a' });
  expect(parseEngineArgs(['--repo-dir', '/src/a', '--project-dir', '/p/a'])).toEqual({ projectDir: '/p/a', repoDir: '/src/a' });
  expect(() => parseEngineArgs([])).toThrow(/--project-dir/);
  expect(() => parseEngineArgs(['--project-dir', '--other'])).toThrow(/--project-dir/);
  expect(() => parseEngineArgs(['--project-dir', '/p/a', '--repo-dir'])).toThrow(/--repo-dir/);
});
});
