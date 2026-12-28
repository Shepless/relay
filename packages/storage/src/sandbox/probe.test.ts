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

  it('kills a check still running at the time limit and removes its folder', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn((signal: string) => signal === 'SIGKILL') });
    let started!: (args: readonly string[]) => void;
    const spawned = new Promise<readonly string[]>((resolve) => { started = resolve; });
    const fakeSpawn = ((_file: string, args: readonly string[]) => { started(args); return child; }) as unknown as typeof spawn;
    const out = probeSandbox({ host: host({ platform: 'darwin' }), run: boundedRun(fakeSpawn), home, timeoutMs: 5000 });
    const args = await spawned;
    expect(await leftovers()).toHaveLength(1);
    vi.advanceTimersByTime(4999);
    expect(child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', null);
    expect(await out).toEqual({ level: 'unavailable', problem: 'The safety box check did not finish in time.' });
    expect(args).toContain('/bin/sh');
    expect(await leftovers()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
