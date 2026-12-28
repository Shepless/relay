import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { localAddress, probeAdmin, probeMachine, probeMachineCapabilities, probeSignedIn, scanCachedEnvs, type BrowserProbe, type ProbeRun } from './machine-probe';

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

test('on macOS the OpenSCAD app counts where no openscad is on PATH, and on Linux it does not', async () => {
  const ran: string[] = [];
  const mac: ProbeRun = async (command, args, cwd) => {
    ran.push(command);
    if (command === 'openscad') return { code: 127, output: '' };
    if (command.endsWith('/OpenSCAD') && args[0] === '-o') await writeFile(join(cwd, 'cube.stl'), 'solid');
    return { code: 0, output: `${command} version 1.2.3\n` };
  };
  const openscad = async (platform: NodeJS.Platform) => (await probeMachine(browser, { run: mac, platform, env: {} })).tools.find((tool) => tool.name === 'openscad');
  expect(await openscad('darwin')).toMatchObject({ ready: true });
  expect(ran).toContain('/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD');
  expect(await openscad('linux')).toMatchObject({ ready: false, problem: 'not installed' });
});

test('copilot is signed in by a token in the environment, else by the GitHub CLI, else by its own status', async () => {
  const calls: string[] = [];
  const answers = (ok: readonly string[]): ProbeRun => async (command, args) => (calls.push(`${command} ${args.join(' ')}`), { code: ok.includes(command) ? 0 : 1, output: '' });
  expect(await probeSignedIn('copilot', { run: answers([]), env: { GH_TOKEN: 'x' } })).toBe(true);
  expect(calls).toEqual([]);
  expect(await probeSignedIn('copilot', { run: answers(['gh']), env: { GITHUB_TOKEN: ' ' } })).toBe(true);
  expect(calls).toEqual(['gh auth token']);
  expect(await probeSignedIn('copilot', { run: answers(['copilot']), env: {} })).toBe(true);
  expect(await probeSignedIn('copilot', { run: answers([]), env: {} })).toBe(false);
  expect(calls.at(-1)).toBe('copilot auth status');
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

test('a ready marker that records its project names it, and an empty or unreadable one names none', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-envs-'));
  try {
    for (const [key, marker] of [['named', JSON.stringify({ projectId: 'p9' })], ['empty', ''], ['broken', '{nope']] as const) {
      await mkdir(join(root, key));
      await writeFile(join(root, `${key}.ready`), marker);
    }
    const found = await scanCachedEnvs([{ root }]);
    expect(Object.fromEntries(found.map((each) => [each.key, each.projectId]))).toEqual({ named: 'p9', empty: undefined, broken: undefined });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a folder that cannot be read counts as empty instead of failing the scan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-envs-'));
  try {
    await mkdir(join(root, 'k', 'locked'), { recursive: true });
    await writeFile(join(root, 'k', 'locked', 'f'), 'z'.repeat(40));
    await writeFile(join(root, 'k.ready'), '');
    await chmod(join(root, 'k', 'locked'), 0o000);
    expect(await scanCachedEnvs([{ root }])).toHaveLength(1);
  } finally {
    await chmod(join(root, 'k', 'locked'), 0o700);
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

test('the capabilities carry the address and cached tools only when asked for them', async () => {
  const none = await probeMachineCapabilities(browser, { run, env: {}, interfaces: {}, platform: 'darwin' });
  expect(none).not.toHaveProperty('address');
  expect(none).not.toHaveProperty('cachedEnvs');
  const some = await probeMachineCapabilities(browser, { run, env: {}, envRoots: () => [], interfaces: { eth0: [{ address: '10.1.1.1', family: 'IPv4', internal: false, netmask: '', mac: '', cidr: null }] } });
  expect([some.address, some.cachedEnvs]).toEqual(['10.1.1.1', []]);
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
