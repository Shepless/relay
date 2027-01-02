import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { createMacMemorySampler } from '../../src/host-memory';
import { type BrowserProbe, localAddress, probeAdmin, probeMachine, type ProbeRun, probeSignedIn, scanCachedEnvs } from '../../src/machine-probe';
import { progressDeadline } from '../../src/progress-deadline';
import { installAiCli } from '../../src/tool-installer';

describe('Machine probe', () => {
  const browser = async (): Promise<BrowserProbe> => ({ browser: { ready: true }, webgl: { ready: true } });

  /** A machine where everything is on PATH: cargo cannot link, openscad "succeeds" with no output, codex is missing. */
  const run: ProbeRun = async (command, args) => {
    if (command === 'codex') return { code: 127, output: '' };
    if (command === 'cargo' && args[0] === 'build') return { code: 101, output: 'error: linker `cc` not found\n' };
    return { code: 0, output: `${command} version 1.2.3\n` };
  };

  test('a program on PATH passes only when its real work succeeds and produces something', async () => {
    const { tools: list, browser: seen } = await probeMachine(browser, { run, env: {} });
    const tools = Object.fromEntries(list.map((tool) => [tool.name, tool]));
    expect(tools['git']).toEqual({ name: 'git', version: '1.2.3', ready: true });
    expect(tools['cargo']).toMatchObject({ ready: false, problem: 'installed, but it didn’t work: error: linker `cc` not found' });
    expect(tools['openscad']).toMatchObject({ ready: false, problem: 'ran, but made nothing' });
    expect(tools['codex']).toEqual({ name: 'codex', ready: false, problem: 'not installed' });
    expect(tools['claude']).toMatchObject({ ready: true, signedIn: true }); // only the AI tools are asked
    expect(tools['copilot']).toMatchObject({ ready: true, signedIn: true });
    expect(seen).toEqual({ ready: true });
  });

  test('a signed-out agy is answered as soon as it says so, not once it stops waiting for a sign-in', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'relay-fake-agy-'));
    try {
      // what agy 1.x prints on stderr when signed out, after which it waits
      await writeFile(join(bin, 'agy'), '#!/bin/sh\necho "Authentication required. Please visit the URL to log in:" >&2\nexec sleep 60\n', { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`);
      expect(await probeSignedIn('agy')).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await rm(bin, { recursive: true, force: true });
    }
  });

  test('cached tool folders are reported with their real size, newest marker time and project, skipping unmarked or missing ones', async () => {
    const root = await mkdtemp(join(tmpdir(), 'relay-envs-'));
    try {
      await mkdir(join(root, 'abc', 'deep'), { recursive: true });
      await writeFile(join(root, 'abc', 'a.bin'), 'x'.repeat(100));
      await writeFile(join(root, 'abc', 'deep', 'b.bin'), 'y'.repeat(50));
      await writeFile(join(root, 'abc.ready'), '');
      await utimes(join(root, 'abc.ready'), 5, 5);
      await mkdir(join(root, 'half')); // being built: no marker
      await writeFile(join(root, 'gone.ready'), ''); // marker without a folder
      const [only, ...rest] = await scanCachedEnvs([{ root, projectId: 'p1', projectName: 'App' }, { root: join(root, 'missing') }]);
      expect(rest).toEqual([]);
      // directories take their own space too, so the size is at least the files' 150 bytes
      expect(only).toMatchObject({ projectId: 'p1', projectName: 'App', key: 'abc', updatedAt: 5_000 });
      expect(only?.sizeBytes).toBeGreaterThanOrEqual(150);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('the machine address is the first real IPv4, on Linux and macOS layouts alike', () => {
    const v4 = (address: string, internal = false) => ({ address, family: 'IPv4' as const, internal, netmask: '', mac: '', cidr: null });
    const v6 = { address: 'fe80::1', family: 'IPv6' as const, internal: false, netmask: '', mac: '', cidr: null, scopeid: 1 };
    // Linux: lo, then eth0 with an IPv6 first
    expect(localAddress({ lo: [v4('127.0.0.1', true)], eth0: [v6, v4('10.0.0.7')] })).toBe('10.0.0.7');
    // macOS: lo0, a self-assigned en1, then en0
    expect(localAddress({ lo0: [v4('127.0.0.1', true)], en1: [v4('169.254.3.4')], en0: [v4('192.168.1.5')] })).toBe('192.168.1.5');
    expect(localAddress({ lo: [v4('127.0.0.1', true)] })).toBeUndefined();
  });

  test('admin status is none, Relay\u2019s legacy rule or another setup, and only Linux non-root is asked', async () => {
    const asked: string[] = [];
    const sudo = (trueWorks: boolean, ruleThere: boolean): ProbeRun => async (command, args) => {
      asked.push([command, ...args].join(' '));
      if (args.includes('grep')) return { code: ruleThere ? 0 : 1, output: '' };
      return { code: trueWorks ? 0 : 1, output: '' };
    };
    expect(await probeAdmin({ run: sudo(false, false), platform: 'linux', uid: 1000 })).toBe('none');
    expect(await probeAdmin({ run: sudo(true, true), platform: 'linux', uid: 1000 })).toBe('relay_rule');
    expect(await probeAdmin({ run: sudo(true, false), platform: 'linux', uid: 1000 })).toBe('other');
    expect(asked.at(-1)).toBe('sudo -n grep -Fxq relay ALL=(ALL) NOPASSWD:ALL /etc/sudoers.d/relay');
    asked.length = 0;
    expect(await probeAdmin({ run: sudo(true, true), platform: 'linux', uid: 0 })).toBe('other');
    expect(await probeAdmin({ run: sudo(true, true), platform: 'darwin', uid: 501 })).toBe('none');
    expect(asked).toEqual([]);
  });
});

describe('Tool installer', () => {
  async function freshToolsDir(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'relay-tools-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    return join(root, 'managed tools');
  }

  test.skipIf(process.platform === 'win32')('an existing tools folder is private before npm starts', async () => {
    const toolsDir = await freshToolsDir();
    await mkdir(toolsDir);
    await chmod(toolsDir, 0o755);
    await installAiCli('claude', { toolsDir, run: async () => {
      expect((await stat(toolsDir)).mode & 0o777).toBe(0o700);
    } });
  });

  test('agy runs the downloaded official script into <tools>/bin and removes its temp file, even when it fails', async () => {
    const toolsDir = await freshToolsDir();
    const files: string[] = [];
    const downloads: string[] = [];
    const download = async (url: string, file: string) => void (downloads.push(url), files.push(file));
    await installAiCli('agy', { toolsDir, download, run: async (c, a) => void expect([c, ...a]).toEqual(['bash', files[0], '--dir', join(toolsDir, 'bin')]) });
    expect(downloads).toEqual(['https://antigravity.google/cli/install.sh']);
    expect(existsSync(files[0]!)).toBe(false);
    await expect(installAiCli('agy', { toolsDir, download, run: async () => Promise.reject(new Error('boom')) })).rejects.toThrow('boom');
    expect(existsSync(files[1]!)).toBe(false);
  });
});

describe('Host memory', () => {
  // verbatim `vm_stat` from an Apple silicon Mac (macOS 27)
  const PAGES_16K = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   150850.
Pages active:                                 275005.
Pages inactive:                               261869.
Pages speculative:                             12924.
Pages throttled:                                   0.
Pages wired down:                             158837.
Pages purgeable:                               12025.
"Translation faults":                      925044881.
`;
  // verbatim `vm_stat` with 4 KiB pages: puppetlabs/facter, spec/fixtures/vm_stat
  const PAGES_4K = `Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages free:                             1364873.
Pages active:                           2653007.
Pages inactive:                         1583485.
Pages speculative:                      1061442.
Pages throttled:                              0.
Pages wired down:                        986842.
Pages purgeable:                         207521.
"Translation faults":                2444018907.
`;

  test('a slow or failing vm_stat never holds a read: one bounded run at a time, cached 2 s, free memory as fallback', () => {
    const clock = { now: 0 };
    const runs: { timeout: number; signal: AbortSignal; done: (error: Error | null, stdout: string) => void }[] = [];
    const sampler = createMacMemorySampler({
      freemem: () => 7,
      now: () => clock.now,
      exec: (_file, _args, { timeout, signal }, done) => void runs.push({ timeout, signal, done }),
    });
    // still running: reads answer at once and start no second process, however long it takes
    expect(sampler.read()).toBe(7);
    clock.now = 10_000;
    expect(sampler.read()).toBe(7);
    expect(runs.map((run) => run.timeout)).toEqual([1_000]);

    runs[0]!.done(null, PAGES_16K);
    clock.now = 11_999;
    expect(sampler.read()).toBe((150_850 + 261_869) * 16_384);
    expect(runs).toHaveLength(1);
    // expired: the last reading is answered while its one replacement runs
    clock.now = 12_000;
    expect(sampler.read()).toBe((150_850 + 261_869) * 16_384);
    expect(runs).toHaveLength(2);
    runs[1]!.done(null, PAGES_4K);
    expect(sampler.read()).toBe((1_364_873 + 1_583_485) * 4_096);

    // a failed (or timed out) run falls back to free memory, and is not retried before the cache expires
    clock.now = 14_000;
    sampler.read();
    runs[2]!.done(new Error('timed out'), '');
    expect(sampler.read()).toBe(7);
    expect(runs).toHaveLength(3);

    clock.now = 16_000;
    sampler.read();
    sampler.dispose();
    expect(runs[3]!.signal.aborted).toBe(true);
    runs[3]!.done(new Error('aborted'), '');
    clock.now = 30_000;
    expect(sampler.read()).toBe(7);
    expect(runs).toHaveLength(4);
  });
});

describe('Progress deadline', () => {
  afterEach(() => void vi.useRealTimers());

  test('progress holds off the silence limit, a pause suspends it, and the ceiling always applies', () => {
    vi.useFakeTimers();
    const busy = progressDeadline(1_000, 60_000);
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(900);
      busy.heard();
    }
    busy.pause();
    vi.advanceTimersByTime(5_000);
    expect(busy.signal.aborted).toBe(false);
    busy.heard();
    vi.advanceTimersByTime(1_000);
    expect(busy.signal.reason).toEqual(new Error('no progress for 1 seconds'));

    const endless = progressDeadline(1_000, 60_000);
    for (let i = 0; i < 100; i++) {
      vi.advanceTimersByTime(900);
      endless.heard();
    }
    expect(endless.signal.reason).toEqual(new Error('still running after 1 minutes'));
    endless.end();
  });
});
