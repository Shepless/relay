import { expect, test, vi, describe } from 'vitest';
import type { RunCommand } from '../updater/commands';
import { HostProbe, probeEnvOf, serviceStateOf, type HostProbeDeps } from './host-probe';
import { createCliVersions } from './cli-versions';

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
