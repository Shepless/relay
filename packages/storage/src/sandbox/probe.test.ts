import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxHost } from './launcher';
import { boundedRun, probeSandbox, type BoxRun } from './probe';

let home = '';
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'relay-probe-home-')); });
afterEach(async () => {
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

const host = (over: Partial<SandboxHost> = {}): SandboxHost => ({
  platform: 'linux', arch: 'x64', realpath: (p) => p, readdir: () => [], tmpdir: () => '/tmp',
  systemBinary: (n) => `/usr/bin/${n}`, landlockAbi: () => { throw new Error('the ABI is asked through the runner, once'); }, ...over,
});
const isAbiQuery = (args: readonly string[]) => args.at(-1) === '--abi';
/** A runner that answers the ABI query with `abi`, then runs the boxed check with `check`. */
const runner = (check: (root: string) => Promise<number | null>, abi = '3'): BoxRun =>
  async (_file, args) => (isAbiQuery(args) ? { code: 0, stdout: abi } : { code: await check(String(args.at(-1))), stdout: '' });
const exits = (code: number | null): BoxRun => runner(async () => code);
const passes = (abi = '3') => runner(async (root) => { await writeFile(join(root, 'allowed', 'o'), 'ok\n'); return 0; }, abi);
const leftovers = () => readdir(home);

describe('probeSandbox', () => {
  it('reports unavailable with a reason on kernels or systems that cannot box, without running the check', async () => {
    const cases: [Partial<SandboxHost>, string][] = [[{}, '1'], [{ systemBinary: () => null }, '3'], [{ platform: 'darwin', systemBinary: () => null }, '3'], [{ platform: 'win32' }, '3']];
    for (const [over, abi] of cases) {
      const check = vi.fn(async () => 0);
      const out = await probeSandbox({ host: host(over), run: runner(check, abi), home });
      expect(out.level).toBe('unavailable');
      expect(out.problem).toBeTruthy();
      expect(check).not.toHaveBeenCalled();
    }
    expect(await leftovers()).toEqual([]);
  });

  it('is available on ABI 3+ and macOS, and notes truncation on ABI 2', async () => {
    expect(await probeSandbox({ host: host(), run: passes(), home })).toEqual({ level: 'available', mechanism: 'landlock' });
    expect(await probeSandbox({ host: host({ platform: 'darwin' }), run: passes(), home })).toEqual({ level: 'available', mechanism: 'seatbelt' });
    const old = await probeSandbox({ host: host(), run: passes('2'), home });
    expect(old).toMatchObject({ level: 'available', mechanism: 'landlock' });
    expect(old.note).toMatch(/empty it/);
  });

  it('is unavailable when the box leaks, blocks the allowed folder, times out or cannot start, and always cleans up', async () => {
    const wroteProtected = runner(async (root) => { await writeFile(join(root, 'allowed', 'o'), 'ok\n'); await writeFile(join(root, 'protected', 'g'), 'x'); return 0; });
    for (const run of [exits(11), exits(12), exits(13), exits(1), exits(null), exits(0), wroteProtected]) {
      const out = await probeSandbox({ host: host(), run, home });
      expect(out.level).toBe('unavailable');
      expect(out.problem).toBeTruthy();
      expect(await leftovers()).toEqual([]);
    }
    const thrown = await probeSandbox({ host: host(), run: runner(async () => { throw new Error('boom'); }), home });
    expect(thrown.problem).toContain('boom');
    expect(await leftovers()).toEqual([]);
  });

  it('gives the boxed check only what the ABI query and setup left of one time limit, kills it then and removes its folder', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const children: (EventEmitter & { stdout: EventEmitter; args: readonly string[]; kill: (signal: string) => boolean })[] = [];
    let started = (): void => undefined;
    const nextSpawn = () => new Promise<void>((resolve) => { started = resolve; });
    const fakeSpawn = ((_file: string, args: readonly string[]) => {
      children.push(Object.assign(new EventEmitter(), { stdout: new EventEmitter(), args, kill: vi.fn((signal: string) => signal === 'SIGKILL') }));
      started();
      return children.at(-1);
    }) as unknown as typeof spawn;
    /** Building the box's rules walks the filesystem; here that walk takes `ms` of the time limit. */
    const slowSetup = (ms: number) => {
      let cost = ms;
      return host({ realpath: (p) => { vi.setSystemTime(Date.now() + cost); cost = 0; return p; } });
    };
    /** Starts a probe and answers its ABI query with 3 after `ms`; `checkStarted` settles once the boxed check spawns. */
    const probeWithSlowAbi = async (setup: SandboxHost, ms: number) => {
      const abiAsked = nextSpawn();
      const out = probeSandbox({ host: setup, run: boundedRun(fakeSpawn), home, timeoutMs: 5000 });
      await abiAsked;
      const query = children.at(-1)!;
      expect(query.args.at(-1)).toBe('--abi');
      const checkStarted = nextSpawn();
      vi.advanceTimersByTime(ms);
      query.stdout.emit('data', '3');
      query.emit('close', 0);
      return { out, checkStarted };
    };

    const { out, checkStarted } = await probeWithSlowAbi(slowSetup(1000), 3000);
    await checkStarted;
    const check = children.at(-1)!;
    expect(check.args).toContain('/bin/sh');
    expect(await leftovers()).toHaveLength(1);
    vi.advanceTimersByTime(999);
    expect(check.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(check.kill).toHaveBeenCalledWith('SIGKILL');
    check.emit('close', null);
    expect(await out).toEqual({ level: 'unavailable', problem: 'The safety box check did not finish in time.' });
    expect(await leftovers()).toEqual([]);

    // setup that uses up the rest of the time never starts the check
    const spawnedBefore = children.length;
    expect(await (await probeWithSlowAbi(slowSetup(2000), 3000)).out).toEqual({ level: 'unavailable', problem: 'The safety box check did not finish in time.' });
    expect(children).toHaveLength(spawnedBefore + 1);
    expect(await leftovers()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
