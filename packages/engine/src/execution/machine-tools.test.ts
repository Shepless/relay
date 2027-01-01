import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { prepareMachineTools } from './machine-tools';
import { SetupError } from './setup-command';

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
