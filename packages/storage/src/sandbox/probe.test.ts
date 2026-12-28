import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SandboxHost } from './launcher';
import { probeSandbox, type BoxRun } from './probe';

let home = '';
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'relay-probe-home-')); });
afterEach(() => rm(home, { recursive: true, force: true }));

const host = (over: Partial<SandboxHost> = {}): SandboxHost => ({
  platform: 'linux', arch: 'x64', realpath: (p) => p, readdir: () => [], tmpdir: () => '/tmp',
  systemBinary: (n) => `/usr/bin/${n}`, landlockAbi: () => 3, ...over,
});
/** A boxed run that just exits with `code`. */
const exits = (code: number | null): BoxRun => async () => code;
const leftovers = () => readdir(home);

describe('probeSandbox', () => {
  it('reports unavailable with a reason on kernels or systems that cannot box, without running anything', async () => {
    const never: BoxRun = async () => { throw new Error('must not run'); };
    for (const over of [{ landlockAbi: () => 1 }, { systemBinary: () => null }, { platform: 'win32' as const }]) {
      const out = await probeSandbox({ host: host(over), run: never, home });
      expect(out.level).toBe('unavailable');
      expect(out.problem).toBeTruthy();
    }
    expect(await leftovers()).toEqual([]);
  });

  it('is available on ABI 3+ and macOS, and notes truncation on ABI 2', async () => {
    const ok: BoxRun = async (_file, args) => {
      await writeFile(join(String(args.at(-1)), 'allowed', 'o'), 'ok\n');
      return 0;
    };
    expect(await probeSandbox({ host: host(), run: ok, home })).toEqual({ level: 'available', mechanism: 'landlock' });
    expect(await probeSandbox({ host: host({ platform: 'darwin' }), run: ok, home })).toEqual({ level: 'available', mechanism: 'seatbelt' });
    const old = await probeSandbox({ host: host({ landlockAbi: () => 2 }), run: ok, home });
    expect(old).toMatchObject({ level: 'available', mechanism: 'landlock' });
    expect(old.note).toMatch(/empty it/);
  });

  it('is unavailable when the box leaks, blocks the allowed folder, times out or cannot start, and always cleans up', async () => {
    for (const code of [11, 12, 13, 1, null]) {
      const out = await probeSandbox({ host: host(), run: exits(code), home });
      expect(out.level, String(code)).toBe('unavailable');
      expect(out.problem).toBeTruthy();
      expect(await leftovers()).toEqual([]);
    }
    const thrown = await probeSandbox({ host: host(), run: async () => { throw new Error('boom'); }, home });
    expect(thrown.problem).toContain('boom');
    expect(await leftovers()).toEqual([]);
  });
});
