import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serverToEngine } from '@relay-v3/contract';
import { expect, test, vi } from 'vitest';
import { globalHandlers, QuotaPoller, type QuotaSource } from '../index';
import { engineArgs } from './engines';
import { controlStore, fakeEngines } from './fixture';

function plane(active: string[], source: Partial<QuotaSource> = {}, now: () => number = Date.now) {
  const store = controlStore({ now: 1_000 });
  const engines = fakeEngines(active);
  const usage = vi.fn<QuotaSource['usage']>(async () => ({ signedIn: true, usage: { usedPercent: 42, resetsAt: 9_000 } }));
  const quota = new QuotaPoller(store, { usage, models: async () => [], ...source }, engines, now);
  return { store, engines, usage, quota, rpc: globalHandlers({ store, engines, quota }) };
}

const sentTypes = (engines: ReturnType<typeof fakeEngines>) => engines.sent.map(([projectId, message]) => [projectId, message.type]);

test('the quota poller asks each provider once however many engines run, and pushes snapshot.quota to the active ones', async () => {
  const { store, engines, usage, quota } = plane(['p-a', 'p-b'], { models: async () => [] });
  store.subscriptions.save({ id: 's-claude', providerKey: 'claude', label: 'Claude', launch: { command: 'claude', args: [], env: {} } });
  store.subscriptions.save({ id: 's-codex', providerKey: 'codex', label: 'Codex', launch: { command: 'codex', args: [], env: {} } });

  await Promise.all([quota.poll(), quota.poll()]);

  expect(usage).toHaveBeenCalledTimes(2);
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.quota'], ['p-b', 'snapshot.quota']]);
  expect(store.subscriptions.list().map((s) => s.quotaWindows)).toMatchObject([[{ usedPercent: 42, resetsAt: 9_000 }], [{ usedPercent: 42, resetsAt: 9_000 }]]);
});

test('a poll rebuilds the model catalog with no probe, so it survives a restart, and pushes it to active engines', async () => {
  const { store, engines, quota } = plane(['p-a'], { models: async () => ['claude-opus'] });
  store.subscriptions.save({ id: 's-claude', providerKey: 'claude', label: 'Claude', launch: { command: 'claude', args: [], env: {} } });

  await quota.poll();

  expect(quota.catalog()).toEqual([{ runner: 'claude', model: 'claude-opus', available: true }]);
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.quota'], ['p-a', 'snapshot.workflows']]);
});

test("a runner's tool is probed once however many ask at once; a recent non-empty probe is reused, an empty or old one is not", async () => {
  let release: (models: string[]) => void = () => undefined;
  const answers: string[][] = [[], ['claude-sonnet']];
  let calls = 0;
  const models = vi.fn<QuotaSource['models']>(() =>
    ++calls === 1 ? new Promise<string[]>((resolve) => (release = resolve)) : Promise.resolve(answers.shift()!),
  );
  let clock = 0;
  const { store, quota } = plane([], { models }, () => clock);
  store.subscriptions.save({ id: 's-work', providerKey: 'claude', label: 'Work', launch: { command: 'claude', args: [], env: {} } });
  store.subscriptions.save({ id: 's-home', providerKey: 'claude', label: 'Home', launch: { command: 'claude', args: [], env: {} } });

  const probe = (id: string): Promise<string[]> => quota.probe([store.subscriptions.get(id)!]);
  const polled = quota.poll();
  const probed = Promise.all([probe('s-work'), probe('s-home')]);
  release(['claude-opus']);
  await polled;
  expect(await probed).toEqual([['claude-opus'], ['claude-opus']]);
  expect(await probe('s-home')).toEqual(['claude-opus']);
  expect(models).toHaveBeenCalledTimes(1);

  clock = 5 * 60_000; // past MODELS_FRESH_MS: the tool is asked again, and an empty answer is not reused
  expect(await probe('s-home')).toEqual([]);
  expect(await probe('s-home')).toEqual(['claude-sonnet']);
  expect(models).toHaveBeenCalledTimes(3);
});

test('each engine is started with its data folder and its git repository', () => {
  expect(engineArgs('/data/p-a', '/projects/a')).toEqual(['--project-dir', '/data/p-a', '--repo-dir', '/projects/a']);
});

test('agent and subscription changes push snapshot.agents and snapshot.quota to active engines only', async () => {
  const { engines, rpc } = plane(['p-a']);

  await rpc['global.agents.change']({ op: 'save', name: 'Scout', instructions: 'Look around.' });
  await rpc['global.subscriptions.change']({ op: 'add', providerKey: 'claude', label: 'Claude' });
  await expect(rpc['global.agents.change']({ op: 'reset', name: 'Scout' })).rejects.toThrow('cannot be reset');

  expect(engines.sent.map(([projectId, message]) => [projectId, serverToEngine.parse(message)])).toEqual([
    ['p-a', { type: 'snapshot.agents', agents: [{ name: 'Scout', role: 'Scout', instructions: 'Look around.', readOnly: false, tools: [], knowledgePacks: [] }] }],
    ['p-a', { type: 'snapshot.quota', quota: { subscriptions: [expect.objectContaining({ providerKey: 'claude', label: 'Claude' })] } }],
  ]);
  // a refused reset leaves the agent as it was
  await expect(rpc['global.agents.read']({ name: 'Scout' })).resolves.toMatchObject({ instructions: 'Look around.' });
  // an add never overwrites a subscription that already has its id
  await rpc['global.subscriptions.change']({ op: 'add', id: 'work', providerKey: 'claude', label: 'Work' });
  await expect(rpc['global.subscriptions.change']({ op: 'add', id: 'work', providerKey: 'codex', label: 'Other' })).rejects.toThrow('already exists');
});

test('the first successful probe fills every empty built-in model step, never one the owner filled', async () => {
  const { store, engines, rpc } = plane(['p-a'], { models: async () => ['claude-opus', 'claude-sonnet'] });
  store.workflows.seedDefaults();
  const research = store.workflows.list().find(({ workflow }) => workflow.slug === 'research')!.workflow;
  store.workflows.save({ ...research, steps: research.steps.map((step) => ({ ...step, models: [{ runner: 'codex', model: 'gpt-x' }] })) });
  await rpc['global.subscriptions.change']({ op: 'add', providerKey: 'claude', label: 'Claude' });
  const id = store.subscriptions.list()[0]!.id;
  engines.sent.length = 0;

  expect(await rpc['global.subscriptions.probe']({ id })).toMatchObject({ models: ['claude-opus', 'claude-sonnet'], subscriptions: [{ id }] });

  const steps = Object.fromEntries(store.workflows.list().map(({ workflow }) => [workflow.slug, workflow.steps]));
  expect(steps['feature']!.find((step) => step.step_name === 'build')!.models).toEqual([{ runner: 'claude', model: 'claude-opus' }]);
  expect(steps['feature']!.find((step) => step.step_name === 'merge')!.models).toEqual([]);
  expect(steps['research']![0]!.models).toEqual([{ runner: 'codex', model: 'gpt-x' }]);
  const [[target, snapshot]] = engines.sent as [[string, { type: string; catalog: unknown }]];
  expect([target, snapshot.type, snapshot.catalog]).toEqual([
    'p-a',
    'snapshot.workflows',
    [{ runner: 'claude', model: 'claude-opus', available: true }, { runner: 'claude', model: 'claude-sonnet', available: true }],
  ]);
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
