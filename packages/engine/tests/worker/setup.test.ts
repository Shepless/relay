import type { SetupConfig } from '@relay-v3/contract';
import { readSetup } from '@relay-v3/storage';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { commit, tempRepo } from '../_helpers/git';
import { testProject } from '../_helpers/pipeline';
import { placeLocalFiles } from '../../src/execution/local-files';
import { prepareMachineTools } from '../../src/execution/machine-tools';
import { runSetupCommand, SetupError } from '../../src/execution/setup-command';
import { checkpointWorkspace, ensureWorkspace, type WorkspaceInput } from '../../src/execution/setup-runner';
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

test('the daemon bundle carries only the shared execution code, no project store and no SQLite', async () => {
  const { metafile } = await build({
    entryPoints: [join(import.meta.dirname, '../../src/worker/main.ts')], bundle: true, write: false, metafile: true,
    platform: 'node', format: 'esm', logLevel: 'silent',
  });
  const inputs = Object.keys(metafile.inputs);
  expect(inputs.filter((path) => /packages\/(storage\/src\/(?!cdp\/|(?:host-memory|machine-probe|progress-deadline|tool-installer)\.ts)|server\/)|engine\/src\/(?!worker\/|visual-qa\/|execution\/|git\/(?:bundle|git)\.ts|acp\/rpc\.ts|tools\/http\.ts|pipeline\/(?:containment|run-command|log-excerpt|output-tap|proc-metrics)\.ts)/.test(path))).toEqual([]);
  expect(Object.values(metafile.inputs).flatMap((input) => input.imports).filter((from) => from.path.includes('sqlite'))).toEqual([]);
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
const place = (files: string[]) => placeLocalFiles({ source, target, files, previouslyPlaced: [] });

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
  git('add', '-A');
});

const write = (name: string, text: string): Promise<void> => writeFile(join(checkout, name), text);
const options = (extra: object = {}) => ({ toolsRoot, platform: 'linux', arch: 'x64', ...extra });
const COMMAND = 'sh install.sh';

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
});

describe('setup-command', () => {
test('a silent setup is stopped, its process killed', async () => {
  const run = runSetupCommand({ command: 'echo started; exec sleep 30', cwd: tmpdir(), env: {}, failure: 'workspace_setup_failed', idleTimeoutMs: 300 });
  await expect(run).rejects.toMatchObject({ code: 'workspace_setup_failed', reason: expect.stringContaining('timed out') });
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

test('a failed or stopped setup stays owed', async () => {
  use(config({ workspaceCommand: 'exit 3' }));
  await expect(ensureWorkspace(input)).rejects.toBeInstanceOf(SetupError);
  use(config({ workspaceCommand: 'echo run >> ran.log' }));
  const stop = new AbortController();
  stop.abort(new Error('stopped'));
  await expect(ensureWorkspace(input, { signal: stop.signal })).rejects.toThrow('stopped');
  expect((await ensureWorkspace(input)).ranSetup).toBe(true);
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
});
