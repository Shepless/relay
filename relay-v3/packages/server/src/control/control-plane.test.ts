import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serverToEngine, type Subscription } from '@relay-v3/contract';
import { expect, test, vi } from 'vitest';
import { globalHandlers, SubscriptionService } from '../index';
import { engineArgs } from './engines';
import { controlStore, fakeEngines, fakeTools, probeAnswer } from './fixture';

/** What a probe recorded for `subscription`, to change one part of. */
const probeRecordOf = (subscription: Subscription) => ({
  status: subscription.status, lastError: null, auth: subscription.auth, capabilities: subscription.capabilities, options: subscription.options, versionCurrent: null,
});

function plane(active: string[], tools = fakeTools(), now: () => number = () => 1_000) {
  const store = controlStore({ now: 1_000 });
  const engines = fakeEngines(active);
  const subscriptions = new SubscriptionService(store, engines, tools, now);
  return { store, engines, tools, subscriptions, rpc: globalHandlers({ store, engines, subscriptions }) };
}

const sentTypes = (engines: ReturnType<typeof fakeEngines>) => engines.sent.map(([projectId, message]) => [projectId, message.type]);
const customTool = { command: 'opencode', args: ['acp'], env: {} };

test('subscription RPCs add, edit, probe, refresh, carry on and remove any tool, pushing quota, workflows and carryOn to active engines only', async () => {
  const tools = fakeTools({ run: vi.fn(async () => ({ code: 0, stdout: 'Gemini Models\tWeekly Limit Remaining\t60%\t2026-12-11T17:00:00Z\n' })) });
  const { store, engines, rpc } = plane(['p-a'], tools);

  await rpc['global.subscriptions.change']({ op: 'add', providerKey: 'agy', label: 'Antigravity' });
  await rpc['global.subscriptions.change']({ op: 'add', id: 'open-code', providerKey: 'acp', label: 'OpenCode', launch: customTool });
  await expect(rpc['global.subscriptions.change']({ op: 'add', providerKey: 'acp', label: 'Bad', launch: { ...customTool, env: { NODE_OPTIONS: '-r x' } } })).rejects.toThrow('NODE_OPTIONS');
  await expect(rpc['global.subscriptions.change']({ op: 'add', id: 'open-code', providerKey: 'acp', label: 'Again', launch: customTool })).rejects.toThrow('already exists');
  await expect(rpc['global.subscriptions.change']({ op: 'add', providerKey: 'acp', label: 'No launch' })).rejects.toThrow('needs a launch command');
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.quota'], ['p-a', 'snapshot.quota']]);
  engines.sent.length = 0;

  const probed = await rpc['global.subscriptions.probe']({});
  expect(probed.models).toEqual(['opus']);
  expect(probed.subscriptions.map((s) => [s.id, s.status, s.auth.signedIn])).toEqual([['agy', 'ready', true], ['open-code', 'ready', true]]);
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.quota'], ['p-a', 'snapshot.workflows']]);

  // a new launch is a new tool: what the old one offered is not served as fresh, and it is asked again at once
  tools.probe.mockResolvedValueOnce(probeAnswer(['big-pickle']));
  await rpc['global.subscriptions.change']({ op: 'edit', id: 'open-code', label: 'Open Code', launch: { command: 'npx', args: ['-y', 'opencode-ai@1.0.0', 'acp'], env: {} } });
  expect(store.subscriptions.get('open-code')).toMatchObject({ label: 'Open Code', version: { packageName: 'opencode-ai', updateKind: 'npm' } });
  expect((await rpc['global.subscriptions.probe']({ id: 'open-code' })).models).toEqual(['big-pickle']);
  expect(tools.probe.mock.lastCall?.[0]).toEqual({ command: 'npx', args: ['-y', 'opencode-ai@1.0.0', 'acp'], env: {} });
  engines.sent.length = 0;

  // agy reads its usage with its own program; the generic tool reads none, and keeps what it had
  await rpc['global.subscriptions.change']({ op: 'carryOn', id: 'agy' });
  expect(tools.run).toHaveBeenCalledWith('agy', ['-p', '/usage'], expect.any(Number));
  expect(store.subscriptions.get('agy')!.quotaWindows).toMatchObject([{ label: 'Gemini · Weekly limit', scope: 'Gemini', usedPercent: 40 }]);
  expect(engines.sent.map(([target, message]) => [target, serverToEngine.parse(message)])).toEqual([
    ['p-a', expect.objectContaining({ type: 'snapshot.quota' })],
    ['p-a', { type: 'quota.carryOn', subscriptionId: 'agy' }],
  ]);
  engines.sent.length = 0;

  await rpc['global.subscriptions.change']({ op: 'remove', id: 'open-code' });
  expect((await rpc['global.subscriptions.list']({})).subscriptions.map((s) => s.id)).toEqual(['agy']);
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.quota'], ['p-a', 'snapshot.workflows']]);
  expect(engines.sent.every(([target]) => target === 'p-a')).toBe(true);
});

test('registry answers the presets and the listed agents, asks again only after 5 minutes, and serves the last list when unreachable', async () => {
  const clock = { now: 1_000 };
  let online = true;
  const fetchJson = vi.fn(async () => {
    if (!online) throw new Error('offline');
    return { agents: [{ id: 'oc', name: 'OpenCode', version: '1.4.0', distribution: { npx: { package: 'opencode-ai@1.4.0' } } }, { id: 'bin-only' }] };
  });
  const { rpc } = plane([], fakeTools({ fetchJson }), () => clock.now);

  const first = await rpc['global.subscriptions.registry']({});
  expect(first.presets.map((preset) => [preset.id, preset.installed])).toEqual([['claude', false], ['agy', false], ['codex', false]]);
  expect(first.registry).toMatchObject([{ id: 'oc', launch: { command: 'npx', args: ['-y', 'opencode-ai@1.4.0'] }, version: '1.4.0', packageName: 'opencode-ai', updateKind: 'npm' }, { id: 'bin-only', launch: null, updateKind: 'own' }]);

  clock.now += 4 * 60_000;
  await rpc['global.subscriptions.registry']({});
  expect(fetchJson).toHaveBeenCalledTimes(1);

  online = false;
  clock.now += 2 * 60_000;
  expect(await rpc['global.subscriptions.registry']({})).toEqual({ ...first, fetchedAt: 1_000 });
  expect(fetchJson).toHaveBeenCalledTimes(2);
});

test('a usage read is skipped while a window over all models is full well before it resets, never for a full window of one model', async () => {
  const tools = fakeTools({ run: vi.fn(async () => ({ code: 0, stdout: '' })) });
  const { store, subscriptions } = plane([], tools);
  subscriptions.add({ op: 'add', providerKey: 'agy', label: 'Antigravity' });
  const full = (scope: string | null) => ({ id: scope ?? 'all', label: 'Week', scope, usedPercent: 100, resetsAt: 1_000 + 86_400_000, status: null });

  store.subscriptions.replaceQuotaWindows('agy', [full('Opus'), { ...full(null), usedPercent: 7 }], 1_000);
  await subscriptions.refreshUsage();
  expect(tools.run).toHaveBeenCalledTimes(1);

  store.subscriptions.replaceQuotaWindows('agy', [full(null)], 1_000);
  await subscriptions.refreshUsage();
  expect(tools.run).toHaveBeenCalledTimes(1);
  await subscriptions.refreshUsage('agy', true);
  expect(tools.run).toHaveBeenCalledTimes(2);
});

test('concurrent probes of one subscription join one run, at most 4 tool processes run at once, and a fresh probe is reused', async () => {
  const releases: (() => void)[] = [];
  let running = 0;
  let most = 0;
  const tools = fakeTools({
    probe: vi.fn(async () => {
      most = Math.max(most, ++running);
      await new Promise<void>((resolve) => releases.push(resolve));
      running -= 1;
      return probeAnswer(['opus']);
    }),
  });
  const { store, subscriptions } = plane([], tools);
  for (let n = 0; n < 6; n += 1) store.subscriptions.save({ id: `t${n}`, label: `T${n}`, providerKey: 'acp', launch: customTool });

  const all = Promise.all([subscriptions.probe(), subscriptions.probe('t0'), subscriptions.probe('t0')]);
  await vi.waitFor(() => expect(releases).toHaveLength(4));
  while (releases.length > 0) {
    releases.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await all;

  expect(tools.probe).toHaveBeenCalledTimes(6);
  expect(most).toBe(4);
  expect(store.subscriptions.get('t0')!.status).toBe('ready');
  await subscriptions.probe('t0'); // probed moments ago and found models: not asked again
  expect(tools.probe).toHaveBeenCalledTimes(6);
});

test('boot settles crashed probes; the catalog is read from global.db; a failed probe keeps its models but makes them unavailable', async () => {
  const { store, subscriptions, tools } = plane([]);
  subscriptions.add({ op: 'add', providerKey: 'claude', label: 'Claude' });
  await subscriptions.probe('claude');
  store.subscriptions.setStatus('claude', 'probing');

  const restarted = new SubscriptionService(store, fakeEngines([]), fakeTools());
  expect(store.subscriptions.get('claude')!.status).toBe('ready');
  expect(restarted.catalog()).toEqual([{ runner: 'claude', model: 'opus', available: true }]);

  tools.probe.mockRejectedValueOnce(new Error('claude-agent-acp: no ACP answer within 30000 ms'));
  await subscriptions.probe('claude', true);
  expect(store.subscriptions.get('claude')).toMatchObject({ status: 'error', lastError: expect.stringContaining('no ACP answer'), models: [{ id: 'opus' }] });
  expect(subscriptions.catalog()).toEqual([{ runner: 'claude', model: 'opus', available: false }]);
});

test('sign-in authenticates over ACP when the tool advertises a method, else answers its terminal command', async () => {
  const tools = fakeTools();
  const { store, rpc } = plane([], tools);
  await rpc['global.subscriptions.change']({ op: 'add', providerKey: 'codex', label: 'Codex' });
  expect(await rpc['global.subscriptions.signIn']({ id: 'codex' })).toEqual({ status: 'command_required', command: 'codex login', message: expect.any(String) });

  store.subscriptions.recordProbe('codex', { ...probeRecordOf(store.subscriptions.get('codex')!), auth: { signedIn: false, account: null, signInCommand: 'codex login', authMethods: [{ id: 'chatgpt', name: 'ChatGPT', description: null }] } });
  expect(await rpc['global.subscriptions.signIn']({ id: 'codex' })).toMatchObject({ status: 'signed_in' });
  expect(tools.probe).toHaveBeenLastCalledWith(expect.anything(), { methodId: 'chatgpt' });
  expect(store.subscriptions.get('codex')!.auth.signedIn).toBe(true);
});

test('each engine is started with its data folder and its git repository', () => {
  expect(engineArgs('/data/p-a', '/projects/a')).toEqual(['--project-dir', '/data/p-a', '--repo-dir', '/projects/a']);
});

test('agent changes push snapshot.agents to active engines only, and a refused reset changes nothing', async () => {
  const { engines, rpc } = plane(['p-a']);

  await rpc['global.agents.change']({ op: 'save', name: 'Scout', instructions: 'Look around.' });
  await expect(rpc['global.agents.change']({ op: 'reset', name: 'Scout' })).rejects.toThrow('cannot be reset');

  expect(engines.sent.map(([projectId, message]) => [projectId, serverToEngine.parse(message)])).toEqual([
    ['p-a', { type: 'snapshot.agents', agents: [{ name: 'Scout', role: 'Scout', instructions: 'Look around.', readOnly: false, tools: [], knowledgePacks: [] }] }],
  ]);
  await expect(rpc['global.agents.read']({ name: 'Scout' })).resolves.toMatchObject({ instructions: 'Look around.' });
});

test('the first successful probe fills every empty built-in model step, never one the owner filled', async () => {
  const tools = fakeTools();
  tools.probe.mockResolvedValue(probeAnswer(['claude-opus', 'claude-sonnet']));
  const { store, engines, rpc } = plane(['p-a'], tools);
  store.workflows.seedDefaults();
  const research = store.workflows.list().find(({ workflow }) => workflow.slug === 'research')!.workflow;
  store.workflows.save({ ...research, steps: research.steps.map((step) => ({ ...step, models: [{ runner: 'codex', model: 'gpt-x' }] })) });
  await rpc['global.subscriptions.change']({ op: 'add', providerKey: 'claude', label: 'Claude' });
  engines.sent.length = 0;

  expect(await rpc['global.subscriptions.probe']({ id: 'claude' })).toMatchObject({ models: ['claude-opus', 'claude-sonnet'], subscriptions: [{ id: 'claude' }] });

  const steps = Object.fromEntries(store.workflows.list().map(({ workflow }) => [workflow.slug, workflow.steps]));
  expect(steps['feature']!.find((step) => step.step_name === 'build')!.models).toEqual([{ runner: 'claude', model: 'claude-opus' }]);
  expect(steps['feature']!.find((step) => step.step_name === 'merge')!.models).toEqual([]);
  expect(steps['research']![0]!.models).toEqual([{ runner: 'codex', model: 'gpt-x' }]);
  const workflows = engines.sent.find(([, message]) => message.type === 'snapshot.workflows') as [string, { catalog: unknown }];
  expect(workflows[1].catalog).toEqual([{ runner: 'claude', model: 'claude-opus', available: true }, { runner: 'claude', model: 'claude-sonnet', available: true }]);
});

test('replaceModel swaps a model in host workflows and every override in one call, pushing only to active engines', async () => {
  const { store, engines, rpc } = plane(['p-a']);
  store.workflows.seedDefaults();
  const feature = store.workflows.list().find(({ workflow }) => workflow.slug === 'feature')!.workflow;
  const withOld = { ...feature, steps: feature.steps.map((step) => (step.adapter === null ? { ...step, models: [{ runner: 'claude' as const, model: 'old' }] } : step)) };
  await rpc['global.workflows.change']({ op: 'save', workflow: withOld });
  await rpc['global.workflows.change']({ op: 'save', projectId: 'p-b', workflow: { ...withOld, title: 'B feature' } });
  engines.sent.length = 0;

  const replaced = await rpc['global.workflows.replaceModel']({ from: { runner: 'claude', model: 'old' }, to: { runner: 'claude', model: 'new' } });

  expect(replaced).toEqual({ updatedSlots: 8, affectedWorkflows: ['feature'] });
  for (const projectId of [undefined, 'p-b']) {
    const { workflows } = await rpc['global.workflows.list']({ ...(projectId ? { projectId } : {}) });
    const models = workflows.find(({ workflow }) => workflow.slug === 'feature')!.workflow.steps.flatMap((step) => step.models);
    expect(models.map((slot) => slot.model)).toEqual(['new', 'new', 'new', 'new']);
  }
  // p-b's engine is cold: it reads the change when it wakes, and is never sent anything
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.workflows']]);
});

test("projects.add 'init' makes a new repository on main with an initial commit and registers it", async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-init-'));
  try {
    const { store, rpc } = plane([]);
    const path = join(root, 'blank');

    const { projectId } = await rpc['global.projects.add']({ op: 'init', path, name: 'Blank' });

    const git = (...args: string[]) => execFileSync('git', args, { cwd: path, encoding: 'utf8' }).trim();
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git('rev-list', '--count', 'HEAD')).toBe('1');
    expect(store.projects.get(projectId!)).toMatchObject({ name: 'Blank', path });

    writeFileSync(join(root, 'used.txt'), 'x');
    await expect(rpc['global.projects.add']({ op: 'init', path: root })).rejects.toThrow('not an empty folder');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
