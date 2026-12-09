import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AGENT_HOME, decideSandbox, detectSandbox, failedDetection, dockerHostOf, mountKind, socketReachable, SYSTEM_RUNNER, type SandboxFacts, type SandboxHost } from './detect';

const FULL: SandboxFacts = {
  linux: true, helper: '/usr/local/bin/relay-sandbox', probe: { abi: 4, enforced: true, dumpable: 0, noNewPrivs: 1 },
  dockerSockets: [], dockerRemote: null, localProvider: false, agentHome: 'persistent', sudoAgent: true, systemRunner: true,
};
const with_ = (changes: Partial<SandboxFacts>): SandboxFacts => ({ ...FULL, ...changes });

const PERSISTENT_MOUNTS = [
  '22 1 0:21 / / rw,relatime - overlay overlay rw,lowerdir=/a',
  '40 22 8:1 /volumes/agent /home/relay-agent rw,relatime - ext4 /dev/sda1 rw',
].join('\n');
const EPHEMERAL_MOUNTS = '22 1 0:21 / / rw,relatime - overlay overlay rw,lowerdir=/a\n41 22 0:5 / /tmp rw - tmpfs tmpfs rw';

describe('decideSandbox', () => {
  test('every prerequisite met: os-full, execute lifted', () => {
    expect(decideSandbox(FULL)).toEqual({ mode: 'os-full', landlockAbi: 4, unrestrictedExecute: true, reasons: [] });
  });

  test.each<[string, Partial<SandboxFacts>, RegExp]>([
    ['/run/docker.sock reachable', { dockerSockets: ['/run/docker.sock'] }, /Docker socket reachable at \/run\/docker\.sock/],
    ['/var/run/docker.sock reachable', { dockerSockets: ['/var/run/docker.sock'] }, /\/var\/run\/docker\.sock/],
    ['localProvider active', { localProvider: true }, /localProvider/],
    ['relay-sandbox missing', { helper: null, probe: null }, /helper not installed/],
    ['probe failed', { probe: null }, /probe failed/],
    ['no Landlock in the kernel', { probe: { abi: 0, enforced: false, dumpable: 0, noNewPrivs: 1 } }, /no Landlock/],
    ['probe not enforced', { probe: { abi: 4, enforced: false, dumpable: 0, noNewPrivs: 1 } }, /not enforced/],
    ['not Linux', { linux: false, helper: null, probe: null }, /Not Linux/],
    ['DOCKER_HOST over TCP', { dockerRemote: 'tcp://10.0.0.1:2375' }, /DOCKER_HOST is set \(points at tcp:\/\/10\.0\.0\.1:2375/],
    ['Landlock ABI 1', { probe: { abi: 1, enforced: true, dumpable: 0, noNewPrivs: 1 } }, /ABI 1 cannot refuse truncate/],
    ['Landlock ABI 2', { probe: { abi: 2, enforced: true, dumpable: 0, noNewPrivs: 1 } }, /ABI 2 cannot refuse truncate/],
    ['Landlock ABI 3', { probe: { abi: 3, enforced: true, dumpable: 0, noNewPrivs: 1 } }, /ABI 3 cannot restrict loopback TCP/],
  ])('%s: fallback, execute never lifted', (_, changes, reason) => {
    const status = decideSandbox(with_(changes));
    expect(status.mode).toBe('fallback');
    expect(status.unrestrictedExecute).toBe(false);
    expect(status.reasons.some((line) => reason.test(line))).toBe(true);
  });

  test('a blocker wins over everything else being ready, and each blocker is reported', () => {
    const status = decideSandbox(with_({ dockerSockets: ['/run/docker.sock', '/var/run/docker.sock'], localProvider: true }));
    expect(status).toMatchObject({ mode: 'fallback', unrestrictedExecute: false, landlockAbi: 4 });
    expect(status.reasons).toHaveLength(3);
  });

  test.each<[string, Partial<SandboxFacts>, RegExp]>([
    ['ephemeral /home/relay-agent', { agentHome: 'ephemeral' }, /ephemeral/],
    ['missing /home/relay-agent', { agentHome: 'missing' }, /relay-agent is missing/],
    ['unreadable mountinfo', { agentHome: 'unknown' }, /could not be checked/],
    ['no sudo to relay-agent', { sudoAgent: false }, /sudo -n -u relay-agent/],
    ['no system runner', { systemRunner: false }, new RegExp(SYSTEM_RUNNER)],
  ])('%s: os-landlock, not os-full', (_, changes, reason) => {
    const status = decideSandbox(with_(changes));
    expect(status.mode).toBe('os-landlock');
    expect(status.unrestrictedExecute).toBe(true);
    expect(status.reasons).toHaveLength(1);
    expect(status.reasons[0]).toMatch(reason);
  });

  test('ABI v2 vs v4: both reported, only v4 lifts execute', () => {
    expect(decideSandbox(with_({ probe: { abi: 2, enforced: true, dumpable: 0, noNewPrivs: 1 } }))).toMatchObject({ mode: 'fallback', landlockAbi: 2, unrestrictedExecute: false });
    expect(decideSandbox(FULL)).toMatchObject({ mode: 'os-full', landlockAbi: 4, unrestrictedExecute: true });
    expect(decideSandbox(with_({ probe: { abi: 6, enforced: true, dumpable: 0, noNewPrivs: 1 }, sudoAgent: false }))).toMatchObject({ mode: 'os-landlock', landlockAbi: 6, unrestrictedExecute: true });
  });

  test('ABI 1 to 3 keep the fallback even with every other prerequisite met', () => {
    for (const abi of [1, 2, 3]) {
      expect(decideSandbox(with_({ probe: { abi, enforced: true, dumpable: 0, noNewPrivs: 1 } }))).toMatchObject({ mode: 'fallback', landlockAbi: abi, unrestrictedExecute: false });
    }
  });

  test('a fallback still names what os-full would lack', () => {
    expect(decideSandbox(with_({ localProvider: true, sudoAgent: false })).reasons).toHaveLength(2);
  });
});

describe('dockerHostOf', () => {
  test('reads unix sockets, bare paths and remote daemons', () => {
    expect(dockerHostOf(undefined)).toBeNull();
    expect(dockerHostOf('  ')).toBeNull();
    expect(dockerHostOf('unix:///var/run/docker.sock')).toEqual({ socket: '/var/run/docker.sock' });
    expect(dockerHostOf('/tmp/d.sock')).toEqual({ socket: '/tmp/d.sock' });
    expect(dockerHostOf('tcp://h:2376')).toEqual({ remote: 'tcp://h:2376' });
  });
});

describe('mountKind', () => {
  test('a bind mount of its own on a real filesystem is persistent', () => {
    expect(mountKind(PERSISTENT_MOUNTS, AGENT_HOME)).toBe('persistent');
  });
  test('only the container overlay above it is ephemeral', () => {
    expect(mountKind(EPHEMERAL_MOUNTS, AGENT_HOME)).toBe('ephemeral');
  });
  test('a tmpfs at /home is ephemeral, a deeper mount point that merely shares a prefix is not taken', () => {
    const info = '1 0 8:1 / / rw - ext4 /dev/sda1 rw\n2 1 0:5 / /home rw - tmpfs tmpfs rw\n3 1 8:2 / /home/relay-agent2 rw - ext4 /dev/sdb rw';
    expect(mountKind(info, AGENT_HOME)).toBe('ephemeral');
  });
  test('escaped mount points are read', () => {
    expect(mountKind('1 0 0:1 / / rw - overlay o rw\n2 1 8:1 / /home/relay\\040agent rw - ext4 /dev/sda rw', '/home/relay agent')).toBe('persistent');
  });
  test('nothing readable is unknown', () => {
    expect(mountKind('', AGENT_HOME)).toBe('unknown');
  });
});

describe('socketReachable checks connect(2) permission: write only', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'relay-detect-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('a 0220 docker.sock (writable, unreadable) is reachable', async () => {
    const sock = join(dir, 'docker.sock');
    writeFileSync(sock, '');
    chmodSync(sock, 0o220);
    expect(await socketReachable(sock)).toBe(true);
  });

  test('a missing socket is not reachable; a 0440 one is refused unless the UID is root', async () => {
    expect(await socketReachable(join(dir, 'missing.sock'))).toBe(false);
    const sock = join(dir, 'ro.sock');
    writeFileSync(sock, '');
    chmodSync(sock, 0o440);
    expect(await socketReachable(sock)).toBe(process.getuid?.() === 0);
  });
});

describe('detectSandbox reads the host fail-closed', () => {
  const host = (changes: Partial<SandboxHost> = {}): SandboxHost => ({
    platform: 'linux',
    locate: () => '/usr/local/bin/relay-sandbox',
    probe: async () => ({ abi: 4, enforced: true, dumpable: 0, noNewPrivs: 1 }),
    reaches: async () => false,
    mountinfo: async () => PERSISTENT_MOUNTS,
    isDirectory: async () => true,
    isExecutable: async () => true,
    sudoAgent: async () => true,
    ...changes,
  });

  test('a ready host is os-full', async () => {
    expect(await detectSandbox(false, host())).toEqual({ mode: 'os-full', landlockAbi: 4, unrestrictedExecute: true, reasons: [] });
  });

  test('localProvider passed from the server keeps the fallback', async () => {
    expect(await detectSandbox(true, host())).toMatchObject({ mode: 'fallback', unrestrictedExecute: false });
  });

  test('a reachable docker.sock, or one whose check throws, keeps the fallback', async () => {
    const reachable = await detectSandbox(false, host({ reaches: async (path) => path === '/var/run/docker.sock' }));
    expect(reachable).toMatchObject({ mode: 'fallback', unrestrictedExecute: false });
    const unknown = await detectSandbox(false, host({ reaches: async () => { throw new Error('EIO'); } }));
    expect(unknown.unrestrictedExecute).toBe(false);
    expect(unknown.reasons.filter((line) => line.includes('Docker'))).toHaveLength(2);
  });

  test('DOCKER_HOST: a unix socket is checked like the default ones, anything else keeps the fallback', async () => {
    const checked: string[] = [];
    const reaches = async (path: string) => (checked.push(path), path === '/srv/docker.sock');
    const unix = await detectSandbox(false, host({ dockerHost: 'unix:///srv/docker.sock', reaches }));
    expect(checked).toContain('/srv/docker.sock');
    expect(unix).toMatchObject({ mode: 'fallback', unrestrictedExecute: false });
    expect(unix.reasons.some((line) => line.includes('/srv/docker.sock'))).toBe(true);
    expect(await detectSandbox(false, host({ dockerHost: 'tcp://127.0.0.1:2375' }))).toMatchObject({ mode: 'fallback', unrestrictedExecute: false });
    expect(await detectSandbox(false, host({ dockerHost: 'ssh://me@box' }))).toMatchObject({ mode: 'fallback' });
    expect(await detectSandbox(false, host({ dockerHost: '' }))).toMatchObject({ mode: 'os-full' });
  });

  test('any non-empty DOCKER_HOST fails closed, even a unix socket that does not exist or an empty unix://', async () => {
    for (const dockerHost of ['unix:///nonexistent.sock', 'unix://', ' unix:///var/run/docker.sock ', '/nope.sock', 'npipe:////./pipe/docker']) {
      const status = await detectSandbox(false, host({ dockerHost, reaches: async () => false }));
      expect(status, dockerHost).toMatchObject({ mode: 'fallback', unrestrictedExecute: false });
      expect(status.reasons.some((line) => line.startsWith('DOCKER_HOST is set'))).toBe(true);
    }
    expect(await detectSandbox(false, host({ dockerHost: '   ' }))).toMatchObject({ mode: 'os-full' });
  });

  test('sudo is run from its fixed path, never PATH', () => {
    const source = readFileSync(new URL('./detect.ts', import.meta.url), 'utf8');
    expect(source).toContain("const SUDO = '/usr/bin/sudo'");
    expect(source).not.toMatch(/execFile\('sudo'/);
  });

  test('a missing helper, a throwing locate or a failed probe keeps the fallback', async () => {
    expect(await detectSandbox(false, host({ locate: () => null }))).toMatchObject({ mode: 'fallback', landlockAbi: null });
    expect(await detectSandbox(false, host({ locate: () => { throw new Error('x'); } }))).toMatchObject({ mode: 'fallback' });
    expect(await detectSandbox(false, host({ probe: async () => { throw new Error('exit 125'); } }))).toMatchObject({ mode: 'fallback', landlockAbi: null });
  });

  test('not Linux never probes', async () => {
    let probed = false;
    const status = await detectSandbox(false, host({ platform: 'darwin', locate: () => ((probed = true), '/x') }));
    expect(status.mode).toBe('fallback');
    expect(probed).toBe(false);
  });

  test('ephemeral home, no sudo, failing checks: os-landlock with each reason', async () => {
    const status = await detectSandbox(false, host({
      mountinfo: async () => EPHEMERAL_MOUNTS,
      sudoAgent: async () => { throw new Error('no sudo'); },
      isExecutable: async () => false,
      probe: async () => ({ abi: 5, enforced: true, dumpable: 0, noNewPrivs: 1 }),
    }));
    expect(status).toMatchObject({ mode: 'os-landlock', landlockAbi: 5, unrestrictedExecute: true });
    expect(status.reasons).toHaveLength(3);
  });

  test('an unreadable mountinfo is not taken as persistent', async () => {
    expect((await detectSandbox(false, host({ mountinfo: async () => null }))).mode).toBe('os-landlock');
  });
});

test('a detection that threw is reported fail-closed (fallback, bash never lifted, why given), never the last good verdict', () => {
  expect(failedDetection(new Error('probe timed out'))).toEqual({
    mode: 'fallback', landlockAbi: null, unrestrictedExecute: false, reasons: ['Sandbox detection failed: probe timed out'],
  });
  expect(failedDetection('odd').reasons).toEqual(['Sandbox detection failed: odd']);
});
