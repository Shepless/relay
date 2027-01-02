import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RELAY_SUDOERS } from '@relay-v3/contract';
import { APT_SOUND_LIBS, BASE_APT_PACKAGES } from '@relay-v3/storage/tool-installer';
import { expect, test, describe } from 'vitest';
import { bootstrapOverSsh, normalizeSshTarget, SSH_STEPS, workerOrigin, type BootstrapOptions, type SshOptions } from '../../src/worker/ssh-bootstrap';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { ensureRelaySshPublicKey } from '../../src/worker/ssh-key';

function writeProgram(home: string, path: string, body: string): void {
  writeFileSync(join(home, path), `#!/bin/sh\n${body}\n`);
  chmodSync(join(home, path), 0o755);
}

function setup(fail?: string, online = true) {
  const calls: { args: readonly string[]; options: SshOptions }[] = [];
  const steps: number[] = [];
  const options: BootstrapOptions = {
    host: 'me@box', origin: 'https://relay.example.com', version: '3.4.5', nodeVersion: 'v24.1.2', signal: new AbortController().signal,
    pairing: () => ({ code: 'SECRET-CODE', online: () => online }),
    run: async (args, given) => {
      calls.push({ args, options: given });
      return fail !== undefined && args.at(-1)!.includes(fail) ? { code: 1, output: 'it broke\n' } : { code: 0, output: '' };
    },
    sleep: async () => undefined,
    onStep: (index) => void steps.push(index),
  };
  return { calls, steps, options };
}

test('checks, installs, pairs and starts in order, the code only on standard input', async () => {
  const { calls, steps, options } = setup();
  await bootstrapOverSsh(options);
  expect(steps).toEqual([0, 1, 2, 3, 4]);
  const scripts = calls.map(({ args }) => args.at(-1)!);
  expect(scripts[1]).toContain('RELAY_VERSION=3.4.5 sh "$file" --no-service');
  expect(scripts[2]).toContain('worker pair https://relay.example.com');
  expect(scripts[3]).toContain('worker service install');
  expect(calls.every(({ args }) => args.at(-3) === '--' && args.at(-2) === 'me@box' && args.includes('BatchMode=yes'))).toBe(true);
  expect(JSON.stringify(calls.map(({ args }) => args))).not.toContain('SECRET-CODE');
  expect(calls.map(({ options: given }) => given.input)).toEqual([undefined, undefined, 'SECRET-CODE\n', undefined]);

  // the worker's Node is the server's own release, or a fixed one when the server runs an unreleased build
  for (const [nodeVersion, release] of [[undefined, process.version], ['v25.0.0-nightly2025', 'v22.24.0']] as const) {
    const other = setup();
    await bootstrapOverSsh({ ...other.options, nodeVersion });
    expect(other.calls[1]!.args.at(-1)).toContain(`https://nodejs.org/dist/${release}/SHASUMS256.txt`);
  }
});

test('stops at the first failure or when the worker never connects, and refuses a target ssh would read as an option', async () => {
  const broken = setup('worker pair');
  await expect(bootstrapOverSsh(broken.options)).rejects.toThrow(`${SSH_STEPS[2]} failed: it broke`);
  expect(broken.calls).toHaveLength(3);
  await expect(bootstrapOverSsh(setup(undefined, false).options)).rejects.toThrow(SSH_STEPS[4]);
  // the session preflight is part of the first step, so a failure there never issues a pairing code
  const headless = setup('launchctl print');
  let issued = 0;
  await expect(bootstrapOverSsh({ ...headless.options, pairing: () => (issued++, { code: 'x', online: () => true }) })).rejects.toThrow(SSH_STEPS[0]);
  expect(issued).toBe(0);

  expect(normalizeSshTarget('office')).toBe('office');
  expect(normalizeSshTarget('worker.example.org')).toBe('root@worker.example.org');
  expect(normalizeSshTarget('2001:db8::a')).toBe('root@2001:db8::a');
  expect(normalizeSshTarget('me@2001:db8::a')).toBe('me@2001:db8::a');
  for (const host of ['bad:port', 'a@b@c', '::1%bad;cmd', '-oProxyCommand=x', 'me@-x', 'a b', 'a;rm']) {
    const bad = setup();
    await expect(bootstrapOverSsh({ ...bad.options, host }), host).rejects.toThrow('user@host');
    expect(bad.calls).toEqual([]);
  }
  expect(workerOrigin('http://a;rm')).toBeNull();
});

test('accepts Linux and logged-in macOS only, and on Linux switches linger on or fails when the worker would stop after SSH disconnects', async () => {
  const { calls, options } = setup();
  await bootstrapOverSsh(options);
  const home = mkdtempSync(join(tmpdir(), 'relay-ssh-bootstrap-'));
  const program = (path: string, body: string) => writeProgram(home, path, body);
  try {
    mkdirSync(join(home, '.relay/bin'), { recursive: true });
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    program('.relay/bin/relay', 'exit 0'); // a refused linger is only a warning there
    const remote = (step: number, os: string, linger = 'no') => {
      program('.local/bin/uname', `echo ${os}`);
      program('.local/bin/loginctl', `echo Linger=${linger}`);
      return spawnSync('sh', ['-c', calls[step]!.args.at(-1)!], { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8', timeout: 5000 });
    };
    program('.local/bin/id', 'case "$1" in -u) echo 1000 ;; *) echo me ;; esac');
    program('.local/bin/launchctl', '[ "$1 $2" = "print gui/$(id -u)" ]');
    // `enable-linger` works only where sudo (or being root) allows it, and then `show-user` reports it
    const lingerable = (allowed: boolean): void => {
      rmSync(join(home, 'lingering'), { force: true });
      program('.local/bin/sudo', `[ "$1" = -n ] || exit 9\nshift\n${allowed ? 'exec "$@"' : 'exit 1'}`);
      program('.local/bin/loginctl', `if [ "$1" = enable-linger ]; then echo "$2" >> "$HOME/enabled"; ${allowed ? ': > "$HOME/lingering"' : 'exit 1'}; exit 0; fi\nif [ -f "$HOME/lingering" ]; then echo Linger=yes; else echo Linger=no; fi`);
    };
    expect([remote(0, 'Linux').status, remote(0, 'Darwin').status]).toEqual([0, 0]);
    program('.local/bin/launchctl', 'exit 113'); // a Mac nobody is logged in to
    expect(remote(0, 'Darwin')).toMatchObject({ status: 1, stderr: expect.stringContaining('logged in') });
    expect(remote(0, 'Linux').status).toBe(0);
    expect(remote(0, 'FreeBSD')).toMatchObject({ status: 1, stderr: expect.stringContaining('Linux or macOS only') });
    expect(remote(3, 'Darwin').status).toBe(0); // no linger on macOS
    expect(remote(3, 'Linux', 'yes').status).toBe(0);
    const linux = () => (program('.local/bin/uname', 'echo Linux'), spawnSync('sh', ['-c', calls[3]!.args.at(-1)!], { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8', timeout: 5000 }));
    lingerable(true);
    expect(linux().status).toBe(0);
    expect(readFileSync(join(home, 'enabled'), 'utf8')).toBe('me\n');
    lingerable(false);
    const refused = linux();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('sudo loginctl enable-linger me');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('checks Node on Linux and provisions a persistent non-root worker for a bare IP', async () => {
  const { calls, options } = setup();
  await bootstrapOverSsh({ ...options, host: '203.0.113.10' });
  expect(calls.every(({ args }) => args.at(-2) === 'root@203.0.113.10')).toBe(true);
  const home = mkdtempSync(join(tmpdir(), 'relay-ssh-node-'));
  const bin = join(home, '.local/bin');
  const program = (name: string, body: string) => writeProgram(bin, name, body);
  try {
    mkdirSync(bin, { recursive: true });
    program('id', 'echo 1000');
    program('uname', 'if [ "$1" = -m ]; then echo aarch64; else echo Linux; fi');
    // the system's Node is too old: its version check fails
    program('node', 'exit 1');
    // serves a Node tarball and its checksum list, and an installer that records which `node` it finds
    program('curl', `echo "$2" >> "$HOME/fetched"
case "$2" in
  *.tar.gz) d=$(mktemp -d); name=$(basename "$2" .tar.gz); mkdir -p "$d/$name/bin"; printf '#!/bin/sh\\nexit 0\\n' > "$d/$name/bin/node"; chmod +x "$d/$name/bin/node"; tar -czf "$4" -C "$d" "$name"; rm -rf "$d" ;;
  */SHASUMS256.txt) cd "$(dirname "$4")"; if [ -f "$HOME/tampered" ]; then echo "0000  node-v24.1.2-linux-arm64.tar.gz" > "$4"; else sha256sum node-*.tar.gz > "$4"; fi ;;
  *) echo 'command -v node > "$HOME/used"' > "$4" ;;
esac`);
    // macOS has no `sha256sum`, and this test runs the Linux branch there too
    program('sha256sum', `[ "$1" = -c ] && { read -r sum file; [ "$(shasum -a 256 "$file" | cut -d ' ' -f 1)" = "$sum" ]; exit; }\nexec shasum -a 256 "$@"`);
    const run = (step = 1) => spawnSync('sh', ['-c', calls[step]!.args.at(-1)!], {
      env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8', input: calls[step]!.options.input, timeout: 5000,
    });

    writeFileSync(join(home, 'tampered'), '');
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining('checksum') });
    expect(existsSync(join(home, '.relay/node'))).toBe(false);
    rmSync(join(home, 'tampered'));

    expect(run()).toMatchObject({ status: 0 });
    expect(readFileSync(join(home, 'fetched'), 'utf8')).toContain('https://nodejs.org/dist/v24.1.2/node-v24.1.2-linux-arm64.tar.gz');
    expect(readFileSync(join(home, 'used'), 'utf8').trim()).toBe(join(home, '.relay/node/bin/node'));

    // already there and first on PATH: nothing more is downloaded
    rmSync(join(home, 'fetched'));
    expect(run().status).toBe(0);
    expect(readFileSync(join(home, 'fetched'), 'utf8')).not.toContain('nodejs.org');

    // Simulate a root login. Privileged commands are confined to the test directory: the sudoers file is `$HOME/sudoers`, and every
    // file published there is also logged so a rule written and later overwritten is still seen.
    program('id', `case "$1" in
  relay) test -f "$HOME/account" ;;
  -un) echo relay ;;
  *) if [ "$2" = relay ] || [ "$AS_RELAY" = yes ]; then echo 1001; else echo 0; fi ;;
esac`);
    // packages are installed as root, before the switch to the worker account; an older release has no time64 sound library
    program('apt-get', `[ "$AS_RELAY" = yes ] && exit 9
[ -f "$HOME/old-release" ] && [ "$4" = ${APT_SOUND_LIBS[0]} ] && exit 100
echo "$@" >> "$HOME/packages"`);
    program('useradd', 'echo "$@" > "$HOME/account"');
    program('cat', 'if [ "$1" = /etc/sudoers.d/relay ]; then set -- "$HOME/sudoers"; fi\nPATH=$(command -p getconf PATH); exec cat "$@"');
    program('mktemp', 'case "$1" in /etc/sudoers.d/*) echo "$HOME/rule" ;; *) PATH=$(command -p getconf PATH); exec mktemp "$@" ;; esac');
    program('mv', '[ "$3" = /etc/sudoers.d/relay ] || exit 9\ncat "$2" > "$HOME/sudoers"; { cat "$2"; echo ---; } >> "$HOME/published"; rm -f "$2"');
    program('loginctl', 'if [ "$1" = enable-linger ]; then echo "$2" > "$HOME/linger"; else echo Linger=yes; fi');
    program('systemctl', 'test "$*" = "start user@1001.service"');
    program('sudo', `[ "$1 $2 $3 $4 $5" = "-n -H -u relay --" ] || exit 9
shift 5
export AS_RELAY=yes
exec "$@"`);
    program('curl', `[ "$AS_RELAY" = yes ] || exit 9
echo 'echo "$XDG_RUNTIME_DIR" > "$HOME/runtime"' > "$4"`);
    mkdirSync(join(home, '.relay/bin'));
    writeProgram(home, '.relay/bin/relay', `[ "$AS_RELAY" = yes ] || exit 9
echo "$XDG_RUNTIME_DIR $*" >> "$HOME/actions"
if [ "$2" = pair ]; then cat > "$HOME/code"; fi`);

    // each root run gets its own writable copy of the prepared machine, seeded with the files given
    const copies: string[] = [];
    const root = (seed: Record<string, string> = {}) => {
      const machine = mkdtempSync(join(tmpdir(), 'relay-ssh-root-'));
      copies.push(machine);
      cpSync(home, machine, { recursive: true });
      for (const [name, body] of Object.entries(seed)) writeFileSync(join(machine, name), body);
      const step = (index: number) => spawnSync('sh', ['-c', calls[index]!.args.at(-1)!], {
        env: { HOME: machine, PATH: process.env.PATH }, encoding: 'utf8', input: calls[index]!.options.input, timeout: 5000,
      });
      const read = (name: string) => (existsSync(join(machine, name)) ? readFileSync(join(machine, name), 'utf8').trim() : null);
      return { result: step(1), step, read, published: () => (read('published') ?? '').split('\n---').map((rule) => rule.trim()).filter(Boolean) };
    };
    try {
      const sound = (libs: readonly string[]) => libs.map((lib) => `install -y --no-install-recommends ${lib}`);
      const fresh = root();
      expect(fresh.result.status).toBe(0);
      expect(fresh.read('packages')!.split('\n')).toEqual([
        'update',
        `install -y --no-install-recommends curl ca-certificates sudo dbus-user-session ${BASE_APT_PACKAGES.join(' ')}`,
        ...sound([APT_SOUND_LIBS[0]]),
      ]);
      expect(fresh.read('account')).toContain('-m -s /bin/bash relay');
      expect(fresh.read('sudoers')).toBe(RELAY_SUDOERS.marker);
      expect(fresh.published()).toEqual([RELAY_SUDOERS.marker]);
      expect(fresh.read('linger')).toBe('relay');
      expect(fresh.read('runtime')).toBe('/run/user/1001');
      expect([fresh.step(2).status, fresh.step(3).status]).toEqual([0, 0]);
      expect(fresh.read('actions')).toBe('/run/user/1001 worker pair https://relay.example.com\n/run/user/1001 worker service install');
      expect(fresh.read('code')).toBe('SECRET-CODE');
      expect(fresh.published()).toEqual([RELAY_SUDOERS.marker]);
      // the other steps neither carry nor publish an admin rule
      for (const step of [0, 2, 3]) expect(calls[step]!.args.at(-1)).not.toContain('NOPASSWD');

      // Debian 12 and older Ubuntu: the time64 sound library is missing, so the older one is installed
      const older = root({ 'old-release': '' });
      expect(older.result.status).toBe(0);
      expect(older.read('packages')!.split('\n').slice(2)).toEqual(sound([APT_SOUND_LIBS[1]]));

      // re-run on an account that already holds the marker: accepted, nothing rewritten
      const marked = root({ account: '', sudoers: `${RELAY_SUDOERS.marker}\n` });
      expect(marked.result.status).toBe(0);
      expect(marked.published()).toEqual([]);
      expect(marked.read('sudoers')).toBe(RELAY_SUDOERS.marker);

      // re-run on a legacy account: its permanent rule is replaced by the marker
      const legacy = root({ account: '', sudoers: `${RELAY_SUDOERS.policy}\n` });
      expect(legacy.result.status).toBe(0);
      expect(legacy.read('sudoers')).toBe(RELAY_SUDOERS.marker);
      expect(legacy.published()).toEqual([RELAY_SUDOERS.marker]);

      // anything else is refused untouched: an account this setup never made, other rules, or the marker beside a permanent rule
      for (const seed of [
        { account: '' },
        { account: '', sudoers: 'relay ALL=(root) NOPASSWD:/usr/bin/apt-get\n' },
        { account: '', sudoers: `${RELAY_SUDOERS.marker}\n${RELAY_SUDOERS.policy}\n` },
        { account: '', sudoers: `${RELAY_SUDOERS.policy}\nrelay ALL=(root) NOPASSWD:/usr/bin/apt-get\n` },
        { sudoers: 'other ALL=(ALL) NOPASSWD:ALL\n' },
      ]) {
        const refused = root(seed);
        expect(refused.result, JSON.stringify(seed)).toMatchObject({ status: 1, stderr: expect.stringContaining('already in use') });
        expect(refused.read('sudoers')).toBe(seed.sudoers?.trim() ?? null);
        expect(refused.published()).toEqual([]);
      }
    } finally {
      for (const machine of copies) rmSync(machine, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

describe('ssh-key', () => {
  const line = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDMIVrLvF3lx/phB+xqZTrGxyH7kAqmWzwvpIBk8Ur+C relay-server';

  test('creates a private SSH directory and reuses only a single public key line', async ({ onTestFinished }) => {
    const home = await mkdtemp(join(tmpdir(), 'relay-key-'));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const dir = join(home, '.ssh');
    const key = join(dir, 'id_ed25519');
    const pub = key + '.pub';
    const unavailable = async (): Promise<string> => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
    expect(await ensureRelaySshPublicKey({ home, run: unavailable })).toBeNull();
    const run = async (args: readonly string[]) => {
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect(args).toEqual(['-t', 'ed25519', '-N', '', '-f', key, '-C', 'relay-server']);
      await writeFile(pub, line + '\n');
      return '';
    };
    expect(await ensureRelaySshPublicKey({ home, run })).toBe(line);
    expect(await ensureRelaySshPublicKey({ home, run: unavailable })).toBe(line);
    await writeFile(pub, line + '\n' + line);
    await expect(ensureRelaySshPublicKey({ home, run })).rejects.toThrow('single');
    await rm(pub);
    await writeFile(key, 'preserve');
    expect(await ensureRelaySshPublicKey({ home, run: async (args) => {
      expect(args).toEqual(['-y', '-P', '', '-f', key]);
      return line;
    } })).toBe(line);
    expect(await readFile(key, 'utf8')).toBe('preserve');
  });
});
