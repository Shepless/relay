import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SetupConfig } from '@relay-v3/contract';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { checkpointWorkspace, commandEnv, ensureWorkspace, invalidateWorkspaceStamp, type WorkspaceInput } from './setup-runner';
import { SetupError } from './setup-command';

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
