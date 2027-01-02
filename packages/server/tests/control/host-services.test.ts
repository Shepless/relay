import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi, describe, afterEach } from 'vitest';
import type { RunCommand } from '../../src/updater/commands';
import { HostProbe, probeEnvOf, serviceStateOf, type HostProbeDeps } from '../../src/control/host-probe';
import { createCliVersions } from '../../src/control/cli-versions';
import { dockerEndpointOf, endpointRunner, type DockerEndpointSource } from '../../src/control/docker-endpoint';
import { LocalDockerReleases } from '../../src/control/local-docker-releases';
import { layoutOf } from '../../src/cli/runtime';
import { relayHome, scratch } from '../updater/fixture';
import { NativeSelfUpdater, type NativeSelfUpdaterDeps } from '../../src/control/native-updater';
import { updateStatusWatch } from '../../src/control/update-status-watch';

describe('host-probe', () => {
  const service = { mode: 'native-direct', installed: false, enabled: false, running: false, unitName: null } as const;

  /** A host that has every tool except those in `missing`; `failing` names the commands (joined) that exit non-zero. */
  function probeOf(options: { missing?: string[]; failing?: string[]; sidecar?: boolean; signedIn?: string[]; existing?: string[] } = {}) {
    const missing = new Set(options.missing ?? []);
    const failing = new Set(options.failing ?? []);
    const run = vi.fn<RunCommand>(async (cmd, args) => {
      const ok = !missing.has(cmd) && !failing.has([cmd, ...args].join(' '));
      return { code: ok ? 0 : 1, output: ok ? `${cmd} 1.2.3\nmore` : 'nope' };
    });
    let subscriptions = (options.existing ?? []).map((providerKey) => ({ id: providerKey, providerKey, auth: { signedIn: true } }));
    const service$ = {
      list: () => subscriptions,
      add: vi.fn((input: { providerKey: string }) => void (subscriptions = [...subscriptions, { id: input.providerKey, providerKey: input.providerKey, auth: { signedIn: false } }])),
      probe: vi.fn(async (id?: string) => {
        subscriptions = subscriptions.map((subscription) => ({ ...subscription, auth: { signedIn: subscription.id === id ? (options.signedIn ?? []).includes(subscription.providerKey) : subscription.auth.signedIn } }));
        return { models: [], subscriptions };
      }),
      remove: vi.fn((id: string) => void (subscriptions = subscriptions.filter((subscription) => subscription.id !== id))),
    };
    let now = 1_000;
    const deps = { run, subscriptions: service$, labelOf: () => 'Label', sidecarConfigured: options.sidecar ?? false, service: async () => service, now: () => now } as unknown as HostProbeDeps;
    return { probe: new HostProbe(deps), run, subscriptions: service$, tick: (ms: number) => (now += ms) };
  }

  test('a scan asks the seven tools at once, is shared by concurrent callers and kept for a minute unless refreshed', async () => {
    const { probe, run, tick } = probeOf();
    const [first, second] = await Promise.all([probe.probe(), probe.probe()]);
    expect(second).toStrictEqual(first);
    const asked = run.mock.calls.length;
    expect(run.mock.calls.filter(([, args]) => args[0] === '--version').map(([cmd]) => cmd).sort()).toEqual(['agy', 'claude', 'codex', 'copilot', 'docker', 'gh', 'git']);
    tick(59_999);
    await probe.probe();
    expect(run).toHaveBeenCalledTimes(asked);
    tick(1);
    await probe.probe();
    expect(run.mock.calls.length).toBe(asked * 2);
    await probe.probe({ refresh: true });
    expect(run.mock.calls.length).toBe(asked * 3);
  });

  test('AI CLI version probes get 10s for a cold start while git and gh keep 3s, and probed tools see no RELAY_* secrets', async () => {
    const { probe, run } = probeOf();
    await probe.probe();
    const timeoutOf = (cmd: string) => run.mock.calls.find(([name, args]) => name === cmd && args[0] === '--version')?.[2];
    expect(['claude', 'codex', 'agy', 'copilot'].map(timeoutOf)).toEqual([10_000, 10_000, 10_000, 10_000]);
    expect([timeoutOf('git'), timeoutOf('docker')]).toEqual([3_000, 3_000]);
    const env = { PATH: '/bin', HOME: '/h', USER: 'u', TMPDIR: '/t', DOCKER_HOST: 'd', DOCKER_CONTEXT: 'c', RELAY_ACCESS_TOKEN: 's', NODE_OPTIONS: 'x' };
    expect(probeEnvOf(env)).toEqual({ PATH: '/bin', HOME: '/h', USER: 'u', TMPDIR: '/t', DOCKER_HOST: 'd', DOCKER_CONTEXT: 'c' });
  });

  test('each tool reads as missing, needing sign-in or ready from what it answered', async () => {
    const { capabilities } = await probeOf({ missing: ['codex', 'git'], failing: ['gh auth status', 'docker info --format {{.ServerVersion}}'] }).probe.probe();
    expect(capabilities.codex).toMatchObject({ installed: false, state: 'missing', version: null });
    expect(capabilities.git.state).toBe('missing');
    expect(capabilities.claude).toMatchObject({ installed: true, state: 'needs_auth', version: 'claude 1.2.3' });
    expect(capabilities.gh).toMatchObject({ installed: true, state: 'needs_auth', detail: 'nope' });
    expect(capabilities.docker).toMatchObject({ installed: true, state: 'not_running', daemonRunning: false, viaSidecar: false, detail: "Docker is installed, but the daemon isn't running. Start Docker Desktop or the docker service." });
    expect((await probeOf({ missing: ['docker'] }).probe.probe()).capabilities.docker).toMatchObject({ installed: false, state: 'missing' });
    expect((await probeOf({ failing: ['docker compose version --short'] }).probe.probe()).capabilities.docker).toMatchObject({ state: 'missing', daemonRunning: true, composeAvailable: false });
  });

  test('a configured sidecar stands for Docker without asking this host', async () => {
    const { probe, run } = probeOf({ sidecar: true });
    expect((await probe.probe()).capabilities.docker).toMatchObject({ state: 'ready', viaSidecar: true });
    expect(run.mock.calls.some(([cmd]) => cmd === 'docker')).toBe(false);
  });

  test('autoAdd signs up only installed, signed-in AI CLIs without a subscription, and a repeat adds nothing', async () => {
    const { probe, subscriptions } = probeOf({ missing: ['agy'], signedIn: ['claude', 'copilot'], existing: ['codex'] });
    const { capabilities } = await probe.probe({ autoAdd: true });
    // claude signed in and kept; codex already had one; agy is not installed
    expect(subscriptions.add).toHaveBeenCalledTimes(2);
    expect(capabilities.claude).toMatchObject({ state: 'ready', autoAdded: true });
    expect(capabilities.copilot).toMatchObject({ state: 'ready', autoAdded: true });
    expect(capabilities.codex).toMatchObject({ state: 'ready' });
    expect(capabilities.codex).not.toHaveProperty('autoAdded');
    expect((await probe.probe({ autoAdd: true })).capabilities.claude).not.toHaveProperty('autoAdded');
    expect(subscriptions.add).toHaveBeenCalledTimes(2);
  });

  test('an AI CLI that is not signed in is taken out again, so nothing half-set-up is left behind', async () => {
    const { probe, subscriptions } = probeOf({ signedIn: [] });
    const { capabilities } = await probe.probe({ autoAdd: true });
    expect(subscriptions.add).toHaveBeenCalledTimes(4);
    expect(subscriptions.list()).toEqual([]);
    expect(capabilities.claude).toMatchObject({ state: 'needs_auth' });
  });

  test('the service is reported for a native user service and as not installed for any other way of running', async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: '' }));
    const ctx = { platform: 'linux', home: '/nowhere', user: 'u', uid: 1, nodePath: '/node', envPath: '/bin', toolsBinDir: '/t/bin', entry: '/cli', run, sleep: async () => undefined } as const;
    expect(await serviceStateOf('docker', ctx)).toEqual({ mode: 'docker', installed: false, enabled: false, running: false, unitName: null });
    expect(await serviceStateOf('native-systemd', { ...ctx, platform: 'win32' })).toMatchObject({ mode: 'native-systemd', installed: false, unitName: null });
    expect(await serviceStateOf('native-systemd', ctx)).toMatchObject({ enabled: true, running: true, unitName: 'relay.service' });
  });

  describe('cli-versions', () => {
    // The leading fields of npm's real `/latest` bodies for the CLI packages (versions pinned for the test).
    const LATEST: Record<string, unknown> = {
      'https://registry.npmjs.org/@anthropic-ai%2Fclaude-code/latest': { bin: { claude: 'bin/claude.exe' }, name: '@anthropic-ai/claude-code', version: '2.1.353' },
      'https://registry.npmjs.org/@openai%2Fcodex/latest': { bin: { codex: 'bin/codex.js' }, name: '@openai/codex', version: '0.179.0' },
    };

    const setup = (answers: Record<string, unknown>) => {
      let clock = 0;
      const fetchJson = vi.fn(async (url: string) => {
        if (!(url in answers)) throw new Error('fetch failed');
        return answers[url];
      });
      const changed = vi.fn();
      const read = createCliVersions({ fetchJson }, () => clock, changed);
      return { read, fetchJson, changed, advance: (ms: number) => { clock += ms; } };
    };

    test('reads the CLI packages themselves, drops unreadable ones, and asks npm at most once an hour', async () => {
      const { read, fetchJson, changed, advance } = setup(LATEST);
      expect(read()).toEqual([]);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
      // copilot's lookup failed, so it is left out rather than stored as null; no ACP adapter is ever asked
      expect(fetchJson.mock.calls.map(([url]) => url).sort()).toEqual([...Object.keys(LATEST), 'https://registry.npmjs.org/@github%2Fcopilot/latest'].sort());
      expect(read()).toEqual([{ tool: 'claude', version: '2.1.353' }, { tool: 'codex', version: '0.179.0' }]);

      advance(59 * 60_000);
      read();
      expect(fetchJson).toHaveBeenCalledTimes(3);
      advance(2 * 60_000);
      // reading again until the earlier lookup has settled and the stale answer is refreshed
      await vi.waitFor(() => { read(); expect(fetchJson).toHaveBeenCalledTimes(6); });
      // the same answers again announce nothing
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(1);
    });

    test('a lookup that found nothing is retried within minutes, not after the hour', async () => {
      const { read, fetchJson, advance } = setup({});
      read();
      await vi.waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(3));
      advance(4 * 60_000);
      read();
      expect(fetchJson).toHaveBeenCalledTimes(3);
      advance(60_000);
      await vi.waitFor(() => { read(); expect(fetchJson).toHaveBeenCalledTimes(6); });
    });
  });
});

describe('docker-endpoint', () => {
  const answering = (output: string, code = 0) => vi.fn<RunCommand>(async () => ({ code, output }));

  test('the active context\'s local socket is pinned as DOCKER_HOST, replacing DOCKER_CONTEXT', async () => {
    const run = answering('unix:///Users/x/.docker/run/docker.sock\n');
    await expect(dockerEndpointOf({ HOME: '/Users/x', DOCKER_CONTEXT: 'desktop-linux' }, { run })()).resolves.toEqual({ env: { HOME: '/Users/x', DOCKER_HOST: 'unix:///Users/x/.docker/run/docker.sock' }, remote: null });
  });

  test('an explicit DOCKER_HOST wins without asking Docker', async () => {
    const run = answering('unix:///other.sock');
    await expect(dockerEndpointOf({ DOCKER_HOST: 'tcp://10.0.0.1:2375', DOCKER_CONTEXT: 'c' }, { run })()).resolves.toEqual({ env: { DOCKER_HOST: 'tcp://10.0.0.1:2375' }, remote: null });
    expect(run).not.toHaveBeenCalled();
  });

  test('a remote context is named and left alone, and no Docker changes nothing', async () => {
    const env = { DOCKER_CONTEXT: 'build-box' };
    await expect(dockerEndpointOf(env, { run: answering('ssh://me@build-box') })()).resolves.toEqual({ env, remote: 'ssh://me@build-box' });
    await expect(dockerEndpointOf(env, { run: answering('spawn docker ENOENT', 1) })()).resolves.toEqual({ env, remote: null });
  });

  test('commands follow a context activated between two calls; a burst asks once and a failed look-up is not kept', async () => {
    let time = 0;
    const run = answering('unix:///var/run/docker.sock');
    const endpoint = dockerEndpointOf({}, { run, now: () => time });
    // `docker` is the only command given the endpoint, so a stand-in runner reads the environment each one would see
    const hostOf = async () => {
      let seen: string | undefined;
      await endpointRunner(endpoint, (env = {}) => {
        seen = env['DOCKER_HOST'];
        return { PATH: '/nonexistent' };
      })('docker', ['info'], 1_000);
      return seen;
    };
    await expect(Promise.all([hostOf(), hostOf()])).resolves.toEqual(['unix:///var/run/docker.sock', 'unix:///var/run/docker.sock']);
    expect(run).toHaveBeenCalledTimes(1);

    time = 2_000;
    run.mockResolvedValueOnce({ code: 1, output: 'docker timed out after 3000 ms' });
    await expect(hostOf()).resolves.toBeUndefined();
    run.mockResolvedValue({ code: 0, output: 'unix:///Users/x/.docker/run/docker.sock' });
    await expect(hostOf()).resolves.toBe('unix:///Users/x/.docker/run/docker.sock');
  });
});

describe('local-docker-releases', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const REQUEST = { idempotencyKey: 'release-1.4.0', phase: 'push', registry: 'localhost:5000', image: 'relay/app', version: '1.4.0', commitId: 'abc1234def' } as const;

  /** A `docker` that records the environment it was run with, then fails. */
  function fakeDocker(): { path: string; seen: string } {
    dir = mkdtempSync(join(tmpdir(), 'local-releases-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const seen = join(dir, 'seen.txt');
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\nenv > '${seen}'\nexit 1\n`);
    chmodSync(join(bin, 'docker'), 0o755);
    return { path: bin, seen };
  }

  test('boot removes the credentials folders a killed server left behind', async () => {
    const stale = mkdtempSync(join(tmpdir(), 'relay-docker-cfg-'));
    dir = mkdtempSync(join(tmpdir(), 'local-releases-'));
    await LocalDockerReleases.boot({ projectPath: () => null, worktreesRoot: () => dir });
    expect(existsSync(stale)).toBe(false);
  });

  test('a job runs Docker with the minimal environment and is answered as a ReleaseJobOutput', async () => {
    const { path, seen } = fakeDocker();
    const releases = await LocalDockerReleases.boot({
      projectPath: () => dir,
      worktreesRoot: () => dir,
      env: { PATH: `${path}:/usr/bin:/bin`, HOME: '/home/x', RELAY_TOOL_TOKEN: 'secret' },
    });
    const started = await releases.startReleaseJob('p-1', REQUEST);
    expect(started).toMatchObject({ phase: 'push', digest: null });
    await vi.waitFor(async () => expect((await releases.pollReleaseJob('p-1', started.jobId)).status).toBe('failed'));
    const environment = readFileSync(seen, 'utf8');
    expect(environment).toContain('HOME=/home/x');
    expect(environment).not.toContain('RELAY_TOOL_TOKEN');
  });

  test('authenticated jobs reach the resolved daemon through a private config, and are refused for a remote context', async () => {
    const { path, seen } = fakeDocker();
    const env = { PATH: `${path}:/usr/bin:/bin` };
    // the context changes while Relay runs: each job asks again
    const endpoint = vi.fn<DockerEndpointSource>(async () => ({ env, remote: 'ssh://build-box' }));
    const auth = { username: 'u', password: 'p' };
    const options = { projectPath: () => dir, worktreesRoot: () => dir, env, endpoint };
    // a build needs a committed source: the last Docker command is then the authenticated `docker build`
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
    writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
    git('init', '-q');
    git('add', 'Dockerfile');
    git('commit', '-qm', 'source');

    const local = await LocalDockerReleases.boot(options);
    await expect(local.startReleaseJob('p-1', { ...REQUEST, auth })).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('ssh://build-box') });
    endpoint.mockResolvedValue({ env: { ...env, DOCKER_HOST: 'unix:///desktop.sock' }, remote: null });
    const started = await local.startReleaseJob('p-1', { ...REQUEST, phase: 'build', commitId: git('rev-parse', 'HEAD'), auth });
    await vi.waitFor(async () => expect((await local.pollReleaseJob('p-1', started.jobId)).status).toBe('failed'));
    const environment = readFileSync(seen, 'utf8');
    expect(environment).toContain('DOCKER_HOST=unix:///desktop.sock');
    expect(environment).toMatch(/^DOCKER_CONFIG=.*relay-docker-cfg-/m);
    // one look-up per job: its image query and its build used the same daemon
    expect(endpoint).toHaveBeenCalledTimes(2);
  });

  test('refusals keep their meaning', async () => {
    dir = mkdtempSync(join(tmpdir(), 'local-releases-'));
    const releases = await LocalDockerReleases.boot({ projectPath: (id) => (id === 'p-1' ? dir : null), worktreesRoot: () => dir });
    await expect(releases.startReleaseJob('p-2', REQUEST)).rejects.toMatchObject({ code: 'notFound' });
    await expect(releases.pollReleaseJob('p-1', 'nope')).rejects.toMatchObject({ code: 'invalid' });
    await expect(releases.cancelReleaseJob('bad id', 'x')).rejects.toMatchObject({ code: 'invalid' });
  });
});

describe('native-updater', () => {
  let dir = '';
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const release = (tag: string) => ({ tag_name: tag, assets: [{ name: `relay-${tag}.tar.gz`, browser_download_url: 'https://x/t' }, { name: 'SHA256SUMS.txt', browser_download_url: 'https://x/s' }] });

  function updater(overrides: Partial<NativeSelfUpdaterDeps> = {}, tag = 'v3.40.0') {
    dir = mkdtempSync(join(tmpdir(), 'native-updater-'));
    const fetchFn = vi.fn(async () => Response.json(release(tag))) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    let now = 0;
    const deps: NativeSelfUpdaterDeps = {
      layout: layoutOf({ RELAY_INSTALL_DIR: join(dir, 'install'), RELAY_GLOBAL_DB: join(dir, 'global.db') }, dir),
      mode: 'native-direct', version: '3.32.0', cliPath: '/cli.mjs', nodePath: '/node', port: () => 4170,
      fetchFn, exec: async () => ({ code: 0, stdout: '' }), now: () => now, ...overrides,
    };
    return { native: new NativeSelfUpdater(deps), fetchFn, tick: (ms: number) => (now += ms) };
  }

  test('status reads the newest release once per five minutes, unless asked fresh, and never caches a failure', async () => {
    // no token keeps the public flow: the mock's redirect lookup names no tag, so each read lands on api.github.com
    vi.stubEnv('RELAY_GITHUB_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    const { native, fetchFn, tick } = updater();
    const apiReads = () => fetchFn.mock.calls.filter(([url]) => String(url).startsWith('https://api.github.com/')).length;
    const expected = { image: '', latestDigest: 'v3.40.0', latestVersion: '3.40.0', updateAvailable: true, busy: false };
    expect(await native.status()).toEqual(expected);
    await native.status();
    expect(apiReads()).toBe(1);
    await native.status(undefined, { fresh: true });
    tick(300_000);
    await native.status();
    expect(apiReads()).toBe(3);
    native.invalidateStatusCache();
    // offline fails both the redirect lookup and its API fallback
    fetchFn.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    expect(await native.status()).toBeNull();
    expect((await native.status())?.latestVersion).toBe('3.40.0');
  });

  test('a release older than the running one is no update', async () => {
    expect((await updater({}, 'v3.1.0').native.status())?.updateAvailable).toBe(false);
  });

  test('Homebrew and Docker installs are not updated in place, and a missing install is said so', async () => {
    await expect(updater({ mode: 'homebrew' }).native.apply()).rejects.toMatchObject({ code: 'conflict' });
    expect(await updater({ mode: 'docker' }).native.status()).toBeNull();
    await expect(updater().native.apply()).rejects.toThrow('not installed');
  });

  test('a second apply while one is staging is refused, and a failed one frees the next', async () => {
    const { native, fetchFn } = updater();
    mkdirSync(join(dir, 'install', 'current'), { recursive: true });
    // the tarball download fails, so staging throws after the first apply has claimed the update
    fetchFn.mockResolvedValueOnce(Response.json(release('v3.40.0'))).mockResolvedValue(new Response('gone', { status: 404 }));
    const first = native.apply();
    await expect(native.apply()).rejects.toThrow('An update is already in progress.');
    await expect(first).rejects.toBeDefined();
    await expect(native.apply()).rejects.not.toThrow('already in progress');
  });

  test('busy comes from update.lock: a live holder blocks an update, a dead one never deadlocks it', async () => {
    const alive = new Set([4242]);
    const { native } = updater({ pidAlive: (pid) => alive.has(pid) });
    mkdirSync(join(dir, 'install', 'current'), { recursive: true });
    writeFileSync(join(dir, 'install', 'update.lock'), '4242');
    expect((await native.status())?.busy).toBe(true);
    await expect(native.apply()).rejects.toThrow('An update is already in progress.');
    alive.clear(); // the detached apply exited early, leaving its lock behind
    expect((await native.status())?.busy).toBe(false);
    await expect(native.apply()).rejects.not.toThrow('already in progress');
  });

  test('the version already running is refused cleanly and frees the next attempt', async () => {
    const { native } = updater({}, 'v3.32.0');
    mkdirSync(join(dir, 'install', 'current'), { recursive: true });
    await expect(native.apply()).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('already running') });
    await expect(native.apply()).rejects.toThrow('already running');
  });

  test('a latest release that went backwards after the check is never applied', async () => {
    const exec = vi.fn(async () => ({ code: 0, stdout: '' }));
    const { native, fetchFn } = updater({ exec });
    mkdirSync(join(dir, 'install', 'current'), { recursive: true });
    expect((await native.status())?.updateAvailable).toBe(true);
    fetchFn.mockImplementation(async () => Response.json(release('v3.1.0')));
    await expect(native.apply()).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('not newer') });
    expect(exec).not.toHaveBeenCalled();
  });

  test('overlapping backups run one after another, so neither clears the other\'s working folder, and a failed one frees the next', async () => {
    const home = relayHome();
    const backupsDir = scratch();
    const layout = { ...layoutOf({}, home), dataHome: home, backupsDir };
    const { native } = updater({ layout });
    mkdirSync(join(backupsDir, '.partial-abandoned'));

    await Promise.all([native.backup(), native.backup()]);
    expect(readdirSync(backupsDir).filter((name) => name.startsWith('.partial-'))).toEqual([]);
    expect(readdirSync(backupsDir)).toHaveLength(2);

    const garbled = join(home, 'projects', 'p-b', 'project.db');
    writeFileSync(garbled, 'not a database');
    const failed = native.backup();
    const next = failed.catch(() => rmSync(garbled)).then(() => native.backup());
    await expect(failed).rejects.toThrow('file is not a database');
    await next;
    expect(readdirSync(backupsDir)).toHaveLength(3);
  });

  test('dockerPrune says plainly when Docker is not usable', async () => {
    const docker = vi.fn(async () => ({ code: 1, output: 'Cannot connect' }));
    await expect(updater({ docker }).native.dockerPrune()).rejects.toThrow('Docker is not installed or running');
    const ok = vi.fn(async () => ({ code: 0, output: '' }));
    await updater({ docker: ok }).native.dockerPrune();
    expect(ok.mock.calls[0]?.slice(0, 2)).toEqual(['docker', ['system', 'prune', '-f']]);
  });

  describe('update-status-watch', () => {
    test('only the update connection choice, or the connection it names, drops the cached update status', () => {
      let chosen: string | null = 'c1';
      const refresh = vi.fn();
      const watch = updateStatusWatch(() => chosen, refresh);

      // an unrelated setting (a theme) and an unrelated connection leave the cache alone
      watch({ table: 'settings', entityId: 1 });
      watch({ table: 'integration_connections', entityId: 'c2' });
      watch({ table: 'workflows', entityId: 'c1' });
      expect(refresh).not.toHaveBeenCalled();

      watch({ table: 'integration_connections', entityId: 'c1' });
      expect(refresh).toHaveBeenCalledTimes(1);

      chosen = 'c2';
      watch({ table: 'settings', entityId: 1 });
      expect(refresh).toHaveBeenCalledTimes(2);
      // the new choice is now the one that matters, the old one no longer does
      watch({ table: 'integration_connections', entityId: 'c1' });
      watch({ table: 'integration_connections', entityId: 'c2' });
      expect(refresh).toHaveBeenCalledTimes(3);
    });
  });
});
