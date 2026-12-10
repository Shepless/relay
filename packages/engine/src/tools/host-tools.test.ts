import type { EngineToServer } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { SessionRecords } from '../acp/records';
import { LEAD_CHAT } from '../views/fixture';
import { composeTools } from './actions';
import { approvalTools, executeApproval } from './approval-tools';
import { hostTools } from './host-tools';
import { settleQuestions } from './lead-tools';
import { HostBridge, PreviewForwarder } from './preview';
import { ToolServer } from './server';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const STATUS = {
  state: 'running', url: 'http://localhost:5173', pinned: false, adapter: 'web-compose', target: null,
  services: [{ name: 'web', state: 'running' }, { name: 'db', state: 'running' }],
  targets: [{ branch: 'main', path: '/project' }, { branch: 'slice/7', path: '/worktrees/7' }],
};
const REGISTRY = { presets: [], registry: [], fetchedAt: null };
const STEP = { step_name: 'build', step_type: 'agent', enabled: true, models: [{ runner: 'claude', model: 'opus', effort: 'high' }], max_retries: 1, timeout_ms: 60000 };
const QUICK = { slug: 'quick', title: 'Quick', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', steps: [STEP] };
/** The host's workflows: a built-in one, a custom one, and this project's override of the built-in. */
const WORKFLOWS = [
  { workflow: { ...QUICK, slug: 'feature', title: 'Feature', id: 'w1', builtIn: true }, scope: 'global', overridden: true },
  { workflow: { ...QUICK, id: 'w2', builtIn: false }, scope: 'global', overridden: false },
  { workflow: { ...QUICK, slug: 'feature', title: 'Feature', id: 'w3', builtIn: false }, scope: 'project', overridden: false },
];
/** The host's live settings, as `global.settings.get` answers them. */
const SETTINGS = { theme: 'midnight', leadDefault: null, spillWatermarkPercent: 90, governorReservedCores: 1, governorTestSlots: null, governorCoresPerTest: 2 };
/** What the host answers a call: its registry, workflows and settings, or done. */
const HOST_OUTPUT: Readonly<Record<string, unknown>> = {
  'global.subscriptions.registry': REGISTRY, 'global.workflows.list': { workflows: WORKFLOWS }, 'global.settings.get': { settings: SETTINGS },
};
const hostOutput = (name: string): unknown => HOST_OUTPUT[name] ?? { ok: true };
/** A subscription as the host pushes it in `snapshot.quota`, advertising `efforts` as its thought_level option. */
const subscription = (id: string, efforts: string[]) => ({
  id, options: [{ id: 'effort', category: 'thought_level', label: 'Effort', current: null, values: efforts.map((effort) => ({ id: effort, label: effort })) }],
});
const SUBSCRIPTIONS = [subscription('claude', ['low', 'medium', 'high', 'xhigh', 'max']), subscription('agy', ['low', 'high'])];
const CODER = { name: 'Coder', role: 'coder', instructions: 'Code.', tools: [], custom: false };
/** The host's agents. */
const AGENTS = [CODER, { ...CODER, name: 'Reviewer' }, { ...CODER, name: 'Fixer', role: 'mender' }, { ...CODER, name: 'Researcher', role: 'researcher' },
  { ...CODER, name: 'Helper', role: 'helper', custom: true }];

const RUN = '00000000-0000-4000-8000-0000000000e1';

/** The host tools on a fresh project, behind the ToolServer as Lead calls them, with a server that answers every call it is sent. */
function lead() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-host-tools-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const sent: EngineToServer[] = [];
  const bridge: HostBridge = new HostBridge((message) => {
    sent.push(message);
    if (message.type === 'preview.command') {
      const output = message.command.tool === 'status' ? STATUS : message.command.tool === 'logs' ? { lines: ['ready'] } : { ok: true };
      queueMicrotask(() => bridge.receive({ type: 'preview.answer', callId: message.callId, answer: { tool: message.command.tool, output } as never }));
    } else if (message.type === 'host.call') {
      queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output: hostOutput(message.call.name) } as never }));
    }
  });
  const snapshots = { workflows: null, config: null, agents: AGENTS, quota: { subscriptions: SUBSCRIPTIONS } } as never;
  /** The pipeline procedures each playbook call reached, with what it was asked. */
  const procedures: { name: string; input: unknown }[] = [];
  const pipeline = {
    'pipeline.runWorkflow': (input: unknown) => (procedures.push({ name: 'pipeline.runWorkflow', input }), Promise.resolve({ runId: RUN })),
    'pipeline.stop': (input: unknown) => (procedures.push({ name: 'pipeline.stop', input }), Promise.resolve({ ok: true as const })),
  } as never;
  const triggers = Object.fromEntries(['list', 'save', 'remove', 'toggle', 'test', 'runs', 'markRead'].map((name) =>
    [`triggers.${name}`, (input: unknown) => (procedures.push({ name: `triggers.${name}`, input }), Promise.resolve({ ok: true as const }))])) as never;
  const server = new ToolServer(composeTools(hostTools({ conn, bridge, projectId: 'p1', snapshots: () => snapshots, pipeline, triggers, now: () => 5 })));
  const token = server.grant({ role: 'lead', sessionId: LEAD_CHAT, dispatchId: null });
  /** Calls `tool` and answers its value, with what it sent over IPC (the preview command or host call alone). */
  const call = async (tool: string, args: Record<string, unknown>) => {
    const from = sent.length;
    const outcome = await server.call(token, tool, args);
    if (!outcome.ok) throw new Error(outcome.error);
    return { value: outcome.value, sent: sent.slice(from).map((m) => (m.type === 'host.call' ? m.call : m.type === 'preview.command' ? m.command : m)) };
  };
  return { conn, call, sent, procedures };
}

test('HostBridge pairs preview and host answers with their calls by callId, in any order, and close refuses what waits and what comes after', async () => {
  const sent: EngineToServer[] = [];
  const bridge = new PreviewForwarder((message) => sent.push(message));
  expect(bridge).toBeInstanceOf(HostBridge);

  const logs = bridge.preview('logs', { lines: 2 });
  const backup = bridge.host('preview.backup', { op: 'backup' });
  const status = bridge.host('global.server.status', {});
  const exec = bridge.preview('exec', { service: 'web', command: 'ls' });
  const restore = bridge.host('preview.backup', { op: 'restore', backupId: 'b0' });
  expect(sent.map((m) => [m.type, 'callId' in m ? m.callId : null])).toEqual([
    ['preview.command', 1], ['host.call', 2], ['host.call', 3], ['preview.command', 4], ['host.call', 5],
  ]);

  bridge.receive({ type: 'host.error', callId: 5, error: { code: 'failed', message: 'no backup b0' } });
  bridge.receive({ type: 'host.answer', callId: 2, answer: { name: 'preview.backup', output: { backupId: 'b1' } } });
  bridge.receive({ type: 'preview.error', callId: 4, error: { code: 'failed', message: 'no such service' } });
  bridge.receive({ type: 'preview.answer', callId: 1, answer: { tool: 'logs', output: { lines: ['up'] } } });
  bridge.receive({ type: 'host.answer', callId: 99, answer: { name: 'preview.backup', output: { backupId: 'b9' } } });
  expect(await backup).toEqual({ backupId: 'b1' });
  expect(await logs).toEqual({ lines: ['up'] });
  await expect(exec).rejects.toThrow('no such service');
  await expect(restore).rejects.toThrow('no backup b0');

  bridge.close(new Error('the engine is draining'));
  await expect(status).rejects.toThrow('the engine is draining');
  await expect(bridge.host('global.server.status', {})).rejects.toThrow('the engine is draining');
  expect(sent).toHaveLength(5);
});

test('the host-backed tools reach the host only over the bridge, and keep the project\'s own settings in project.db', async () => {
  const { conn, call, sent } = lead();
  const routes: [string, Record<string, unknown>, unknown[]][] = [
    ['preview_read', { action: 'logs', service: 'web', lines: 5 }, [{ tool: 'logs', input: { service: 'web', lines: 5 } }]],
    ['preview_read', { action: 'snapshot', path: '/board' }, [{ tool: 'snapshot', input: { path: '/board' } }]],
    ['preview', { action: 'exec', service: 'web', command: 'ls' }, [{ tool: 'exec', input: { service: 'web', command: 'ls' } }]],
    ['preview', { action: 'start', target: 'slice/7' }, [
      { tool: 'status', input: {} }, { tool: 'control', input: { action: 'start', target: { branch: 'slice/7', path: '/worktrees/7' } } },
    ]],
    ['preview', { action: 'stop' }, [{ tool: 'control', input: { action: 'stop' } }]],
    ['preview', { action: 'pin' }, [{ tool: 'control', input: { action: 'pin', pinned: true } }]],
    ['preview', { action: 'unpin' }, [{ tool: 'control', input: { action: 'pin', pinned: false } }]],
    ['preview', { action: 'restart_service', service: 'db' }, [{ tool: 'control', input: { action: 'restartService', service: 'db' } }]],
    ['preview', { action: 'backup' }, [{ name: 'preview.backup', input: { op: 'backup' } }]],
    ['recipe', { action: 'run', start: 'npm run dev', url: 'http://localhost:5173', prove: true }, [
      { name: 'preview.saveRecipe', input: { recipe: 'npm run dev', startNew: true } },
    ]],
    ['recipe', { action: 'build', install: ['npm ci'], test: 'npm test' }, []],
    ['project', { action: 'set_setting', setting: 'lead_model', value: 'opus' }, []],
    ['project', { action: 'set_setting', setting: 'notifyEvents.failures', value: 'off' }, [
      { name: 'global.settings.set', input: { changes: { notifyEvents: { failures: false } } } },
    ]],
    ['project', { action: 'set_setting', setting: 'governorReservedCores', value: '0' }, [
      { name: 'global.settings.set', input: { changes: { governorReservedCores: 0 } } },
    ]],
    ['project', { action: 'set_setting', setting: 'governorTestSlots', value: ' Auto ' }, [
      { name: 'global.settings.set', input: { changes: { governorTestSlots: null } } },
    ]],
    ['agent', { action: 'save', name: 'helper', renameTo: 'Builder', role: ' builder ' }, [
      { name: 'global.agents.change', input: { op: 'save', name: 'Builder', role: 'builder', instructions: 'Code.', tools: [] } },
      { name: 'global.agents.change', input: { op: 'remove', name: 'Helper' } },
    ]],
    ['agent', { action: 'save', name: 'coder', renameTo: ' Coder ', role: 'builder' }, [
      { name: 'global.agents.change', input: { op: 'save', name: 'Coder', role: 'builder', instructions: 'Code.', tools: [] } },
    ]],
    ['workflow', { action: 'save', workflow: QUICK, projectScoped: true }, [
      { name: 'global.workflows.change', input: { op: 'save', workflow: { ...QUICK, steps: [{ ...STEP, role: null, adapter: null, idle_timeout_ms: null }] }, projectId: 'p1' } },
    ]],
    ['workflow', { action: 'reset', slug: 'feature' }, [{ name: 'global.workflows.change', input: { op: 'reset', slug: 'feature' } }]],
    ['subscription', { action: 'add', label: 'Work', providerKey: 'claude' }, [
      { name: 'global.subscriptions.change', input: { op: 'add', label: 'Work', providerKey: 'claude' } },
    ]],
    ['subscription', { action: 'add', label: 'Mine', providerKey: 'acme', launch: { command: 'acme-acp', args: ['--acp'] } }, [
      { name: 'global.subscriptions.change', input: { op: 'add', label: 'Mine', providerKey: 'acme', launch: { command: 'acme-acp', args: ['--acp'], env: {} } } },
    ]],
    ['subscription', { action: 'edit', subscriptionId: 'claude', launch: { command: '/usr/local/bin/claude-acp', env: { CLAUDE_HOME: '/data' } } }, [
      { name: 'global.subscriptions.change', input: { op: 'edit', id: 'claude', launch: { command: '/usr/local/bin/claude-acp', args: [], env: { CLAUDE_HOME: '/data' } } } },
    ]],
    ['subscription', { action: 'refresh_usage', force: true }, [{ name: 'global.subscriptions.change', input: { op: 'refreshUsage', force: true } }]],
    ['subscription', { action: 'sign_in', subscriptionId: 'agy', methodId: 'oauth' }, [{ name: 'global.subscriptions.signIn', input: { id: 'agy', methodId: 'oauth' } }]],
    ['subscription', { action: 'probe', subscriptionId: 'agy' }, [{ name: 'global.subscriptions.probe', input: { id: 'agy' } }]],
  ];
  for (const [tool, args, expected] of routes) expect({ tool, args, sent: (await call(tool, args)).sent }).toEqual({ tool, args, sent: expected });

  expect(await call('preview_read', { action: 'status', includeTargets: false, service: 'db' })).toEqual({
    value: { state: 'running', url: STATUS.url, pinned: false, adapter: 'web-compose', target: null, services: [{ name: 'db', state: 'running' }] },
    sent: [{ tool: 'status', input: {} }],
  });
  expect(await call('ai_tools', {})).toEqual({ value: { subscriptions: SUBSCRIPTIONS, workflows: null }, sent: [] });
  expect(await call('ai_tools', { include: ['workflows', 'presets'] })).toEqual({
    value: { workflows: null, presets: [], fetchedAt: null }, sent: [{ name: 'global.subscriptions.registry', input: {} }],
  });
  // the host's live settings are never pushed, so they are read from it only when asked
  expect(await call('ai_tools', { include: ['settings'] })).toEqual({ value: { settings: SETTINGS }, sent: [{ name: 'global.settings.get', input: {} }] });
  await expect(call('ai_tools', { section: 'subscriptions' })).rejects.toThrow('section: unknown field');
  await expect(call('workflow', { action: 'save', slug: 'quick' })).rejects.toThrow('arguments: expected exactly one of action "save" with workflow | action "reset" with slug | action "remove" with slug | action "run" with slug, objective | action "stop" with runId | action "abtest_candidates" with slug, stepName | action "abtest_start" with slug, stepName, challenger | action "abtest_status" with runId | action "abtest_apply" with runId, target | action "list_triggers" | action "save_trigger" with slug, objective | action "remove_trigger" with triggerId | action "toggle_trigger" with triggerId, enabled | action "test_trigger" with triggerId | action "trigger_runs" with triggerId | action "mark_trigger_read" with triggerId, got none');
  await expect(call('workflow', { action: 'reset', slug: 'feature', projectScoped: true })).rejects.toThrow('use workflow remove with projectScoped');
  // agent save refuses before reaching the host: unknown agents, blank roles, built-in or case-only renames, renames onto
  // an agent that is there (ignoring case), and renames of one being added.
  const before = sent.length;
  for (const [args, error] of [
    [{ name: 'Nobody', instructions: 'x' }, 'No agent Nobody'],
    [{ name: 'Nobody', renameTo: 'Coder' }, 'No agent Nobody'],
    [{ name: 'Coder', role: '   ' }, 'role must be a non-empty string'],
    [{ name: 'Coder', renameTo: 'Builder' }, 'Coder is built in, so it cannot be renamed'],
    [{ name: 'Helper', renameTo: 'HELPER' }, 'Helper cannot be renamed to HELPER: agent names ignore case'],
    [{ name: 'Helper', renameTo: 'reviewer' }, 'There is already an agent Reviewer'],
    [{ name: 'Tester', new: true, instructions: 'x', renameTo: 'Tester' }, 'renameTo is for an existing one'],
    [{ name: 'coder', new: true, instructions: 'x' }, 'There is already an agent Coder'],
  ] as const) await expect(call('agent', { action: 'save', ...args })).rejects.toThrow(error);
  // a launch unsafe to start is refused before the host is asked
  await expect(call('subscription', { action: 'edit', subscriptionId: 'claude', launch: { command: 'claude; curl x', env: { LD_PRELOAD: 'x.so' } } }))
    .rejects.toThrow('launch is unsafe to start: command has a shell metacharacter; environment variable LD_PRELOAD may not be set');
  expect(sent).toHaveLength(before);
  expect(conn.prepare('SELECT check_command AS check_, lead_model AS model FROM project_settings').get()).toEqual({ check_: 'npm test', model: 'opus' });
  expect(conn.prepare("SELECT key, value FROM standing_consents WHERE key LIKE 'recipe:%' ORDER BY key").all()).toEqual([
    { key: 'recipe:build', value: JSON.stringify({ install: ['npm ci'], test: 'npm test' }) },
    { key: 'recipe:run', value: JSON.stringify({ start: 'npm run dev', url: 'http://localhost:5173' }) },
  ]);
});

test('workflow save holds each model\'s effort to what its subscription advertises', async () => {
  const { call } = lead();
  const slot = (runner: string, effort?: string) => ({ runner, model: 'm', ...(effort === undefined ? {} : { effort }) });
  const withModels = (models: unknown[]) => ({ ...QUICK, steps: [{ ...STEP, models }] });

  for (const models of [[slot('claude', 'xhigh'), slot('claude', 'max')], [slot('agy', 'default')], [slot('codex', 'max')]]) {
    expect((await call('workflow', { action: 'save', workflow: withModels(models) })).value, JSON.stringify(models)).toEqual({ ok: true });
  }
  const { sent } = await call('workflow', { action: 'save', workflow: withModels([slot('agy', 'default'), slot('agy', 'low')]) });
  const saved = sent[0] as unknown as { input: { workflow: { steps: { models: unknown[] }[] } } };
  expect(saved.input.workflow.steps[0]?.models).toEqual([slot('agy'), slot('agy', 'low')]);
  await expect(call('workflow', { action: 'save', workflow: withModels([slot('claude', 'low'), slot('agy', 'max')]) }))
    .rejects.toThrow('build model 1: agy offers effort low, high, not max');
});

test('workflow save carries a model step\'s playbook brief and output to the host, refusing an unknown output', async () => {
  const { call } = lead();
  const briefed = { ...QUICK, steps: [{ ...STEP, brief: 'Keep it small.', output: 'code' }] };
  const { sent } = await call('workflow', { action: 'save', workflow: briefed });
  expect(sent).toEqual([{ name: 'global.workflows.change', input: {
    op: 'save', workflow: { ...briefed, steps: [{ ...briefed.steps[0], role: null, adapter: null, idle_timeout_ms: null }] },
  } }]);
  await expect(call('workflow', { action: 'save', workflow: { ...QUICK, steps: [{ ...STEP, output: 'essay' }] } }))
    .rejects.toThrow('workflow.steps[0].output: expected one of none, report, design, verdict, slices, code, got "essay"');
});

test('workflow remove checks the workflow can be removed, asks the owner on a card, and removes it only on their approval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-workflow-remove-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const records = new SessionRecords(conn, blobs, {
    sessionId: LEAD_CHAT, agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null,
  }, () => 1);
  const calls: unknown[] = [];
  const bridge: HostBridge = new HostBridge((message) => {
    if (message.type !== 'host.call') return;
    calls.push(message.call);
    queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output: hostOutput(message.call.name) } as never }));
  });
  let turnId = records.startTurn('user');
  const places = {
    conn, blobs, bridge, projectId: 'p1', repoDir: dir, knowledgeDir: dir, now: () => 1, pipeline: {} as never,
    post: (_: string, update: Readonly<Record<string, unknown>>) => (records.item(turnId, `question:${turnId}:${calls.length}`, 'question', update), true),
    snapshots: () => ({ workflows: null, quota: null, config: null, agents: [] }),
  };
  const remove = (args: Record<string, unknown>) => composeTools(approvalTools(places)).workflow?.({ action: 'remove', ...args }, { role: 'lead', sessionId: LEAD_CHAT, dispatchId: null });
  const approve = async (title: string): Promise<string> => {
    turnId = records.startTurn('user');
    records.item(turnId, `user:${turnId}`, 'user_message', { text: 'answered', answers: { [title]: 'Remove workflow' } });
    settleQuestions(conn, blobs, LEAD_CHAT, turnId, () => 1);
    return (await executeApproval(places, LEAD_CHAT)).note;
  };

  await expect(remove({ slug: 'nope' })).rejects.toThrow('No workflow nope');
  await expect(remove({ slug: 'feature' })).rejects.toThrow('Workflow feature is built in: reset it with workflow reset instead');
  await expect(remove({ slug: 'quick', projectScoped: true })).rejects.toThrow('This project has no override of workflow quick');
  expect(await remove({ slug: 'feature', projectScoped: true })).toMatchObject({ awaitingOwner: true, card: 'Remove this project\'s override of workflow "Feature"?' });
  expect(calls.filter((call) => (call as { name: string }).name === 'global.workflows.change')).toEqual([]);
  expect(await approve('Remove this project\'s override of workflow "Feature"?')).toBe('The owner approved, and Relay ran:\n- workflow remove: removed');
  expect(calls.at(-1)).toEqual({ name: 'global.workflows.change', input: { op: 'remove', slug: 'feature', projectId: 'p1' } });
});

test('workflow run starts a playbook from Lead\'s own chat as Lead\'s, and stop stops its run as Lead, never over the bridge', async () => {
  const { call, procedures } = lead();
  expect((await call('workflow', { action: 'run', slug: 'research', objective: 'Why is it slow?' })).value).toEqual({ runId: RUN });
  expect((await call('workflow', { action: 'stop', runId: RUN })).sent).toEqual([]);
  expect(procedures).toEqual([
    { name: 'pipeline.runWorkflow', input: { slug: 'research', objective: 'Why is it slow?', sessionId: LEAD_CHAT, initiatedBy: 'lead' } },
    { name: 'pipeline.stop', input: { target: 'run', runId: RUN, actor: 'lead' } },
  ]);
});

const TRIGGER = '00000000-0000-4000-8000-0000000000f1';

test('workflow\'s trigger actions send the triggers procedures the owner\'s window calls, and a save names exactly one of an event or a cron', async () => {
  const { call, procedures } = lead();
  const save = { slug: 'research', objective: 'Why did it fail?' };
  await call('workflow', { action: 'list_triggers' });
  await call('workflow', { action: 'save_trigger', ...save, eventKind: 'baseline_failed', name: 'Triage' });
  await call('workflow', { action: 'save_trigger', ...save, cron: '0 6 * * *', name: 'Weekly', triggerId: TRIGGER, enabled: false, cooldownMs: 3_600_000 });
  await call('workflow', { action: 'toggle_trigger', triggerId: TRIGGER, enabled: true });
  await call('workflow', { action: 'test_trigger', triggerId: TRIGGER });
  await call('workflow', { action: 'trigger_runs', triggerId: TRIGGER, limit: 5 });
  await call('workflow', { action: 'mark_trigger_read', triggerId: TRIGGER });
  await call('workflow', { action: 'remove_trigger', triggerId: TRIGGER });
  expect(procedures).toEqual([
    { name: 'triggers.list', input: {} },
    { name: 'triggers.save', input: { on: 'event', eventKind: 'baseline_failed', name: 'Triage', workflowSlug: 'research', objective: 'Why did it fail?' } },
    { name: 'triggers.save', input: { on: 'cron', cron: '0 6 * * *', triggerId: TRIGGER, name: 'Weekly', workflowSlug: 'research', objective: 'Why did it fail?', enabled: false, cooldownMs: 3_600_000 } },
    { name: 'triggers.toggle', input: { triggerId: TRIGGER, enabled: true } },
    { name: 'triggers.test', input: { triggerId: TRIGGER } },
    { name: 'triggers.runs', input: { triggerId: TRIGGER, limit: 5 } },
    { name: 'triggers.markRead', input: { triggerId: TRIGGER } },
    { name: 'triggers.remove', input: { triggerId: TRIGGER } },
  ]);
  await expect(call('workflow', { action: 'save_trigger', ...save })).rejects.toThrow('give exactly one of eventKind or cron');
  await expect(call('workflow', { action: 'save_trigger', ...save, eventKind: 'baseline_failed', cron: '0 6 * * *' })).rejects.toThrow('give exactly one of eventKind or cron');
  await expect(call('workflow', { action: 'toggle_trigger', triggerId: 't-1', enabled: true })).rejects.toThrow('triggerId');
  expect(procedures).toHaveLength(8);
});
