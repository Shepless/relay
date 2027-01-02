import type { EngineToServer } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { SessionRecords } from '../../src/acp/records';
import { LEAD_CHAT } from '../_helpers/views';
import { ProjectIntegrationsStore } from '../../src/integrations/registry';
import { composeTools } from '../../src/tools/actions';
import { approvalTools, executeApproval } from '../../src/tools/approval-tools';
import { hostTools } from '../../src/tools/host-tools';
import { settleQuestions } from '../../src/tools/lead-tools';
import { HostBridge, PreviewForwarder } from '../../src/tools/preview';
import { ToolServer } from '../../src/tools/server';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const STATUS = {
  state: 'running', url: 'http://localhost:5173', pinned: false, adapter: 'web-compose', target: null,
  services: [{ name: 'web', state: 'running' }, { name: 'db', state: 'running' }],
  targets: [{ branch: 'main', path: '/project' }, { branch: 'slice/7', path: '/worktrees/7' }],
};
const REGISTRY = { presets: [], registry: [], fetchedAt: null };
const UNCAPPED_STEP = { step_name: 'build', step_type: 'agent', enabled: true, models: [{ runner: 'claude', model: 'opus', effort: 'high' }], max_retries: 1 };
const STEP = { ...UNCAPPED_STEP, timeout_ms: 60000 };
const QUICK = { slug: 'quick', title: 'Quick', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', steps: [STEP] };
/** The host's workflows: a built-in one, a custom one, and this project's override of the built-in. */
const WORKFLOWS = [
  { workflow: { ...QUICK, slug: 'feature', title: 'Feature', id: 'w1', builtIn: true }, scope: 'global', overridden: true },
  { workflow: { ...QUICK, id: 'w2', builtIn: false }, scope: 'global', overridden: false },
  { workflow: { ...QUICK, slug: 'feature', title: 'Feature', id: 'w3', builtIn: false }, scope: 'project', overridden: false },
];
/** The host's live settings, as `global.settings.get` answers them. */
const SETTINGS = { theme: 'pitch', leadDefault: null, spillWatermarkPercent: 90, governorReservedCores: 1, governorTestSlots: null, governorCoresPerTest: 2 };
const CAPABILITIES = {
  os: 'linux', arch: 'x64', cpuCores: 8, memoryMb: 16_384, browser: { ready: false }, webgl: { ready: false }, tools: [{ name: 'claude', ready: true, signedIn: true }],
};
const WORKER = { status: 'online', paused: false, labels: ['gpu'], capabilities: CAPABILITIES, telemetry: null, createdAt: 1, lastSeenAt: 1, running: 0, slots: 1, signIns: [] };
/** The host's machines, as `global.workers` `list` answers: of the machines labelled gpu, only `gpu` can take work now. */
const WORKERS = {
  serverVersion: '3.92.0', sshPublicKey: null, requests: [], setups: [],
  localHost: { name: 'This computer', version: '3.92.0', running: 0, slots: 1, telemetry: null, capabilities: CAPABILITIES, provisioning: true, labels: ['gpu'] },
  workers: [
    { ...WORKER, id: 'w1', name: 'gpu' },
    { ...WORKER, id: 'w2', name: 'paused', paused: true },
    { ...WORKER, id: 'w3', name: 'away', status: 'offline' },
    { ...WORKER, id: 'w4', name: 'busy', provisioning: true },
    { ...WORKER, id: 'w5', name: 'unprobed', capabilities: null },
    { ...WORKER, id: 'w6', name: 'plain', labels: [] },
  ],
};
/** What the host answers a call: its registry, workflows, settings and machines, or done. */
const HOST_OUTPUT: Readonly<Record<string, unknown>> = {
  'integrations.mcp': { servers: [{ id: 'm1', transport: 'http', url: 'https://a.example.com', authMode: 'none', entries: [] }, { id: 'm2', transport: 'stdio', url: null, authMode: 'none', entries: [] }, {
    id: 'm3', transport: 'http', url: 'https://h.example.com', authMode: 'headers', entries: [{ kind: 'header', key: 'Authorization' }, { kind: 'header', key: 'X-Team' }],
  }] },
  'global.subscriptions.registry': REGISTRY, 'global.projects.setIcon': { iconUrl: null }, 'global.workflows.list': { workflows: WORKFLOWS }, 'global.settings.get': { settings: SETTINGS }, 'global.workers': WORKERS,
  'global.subscriptions.signIn': {
    status: 'waiting',
    flow: {
      phase: 'waiting',
      methodId: 'oauth',
      interaction: { kind: 'browser_code', url: 'https://accounts.google.com/o/oauth2/v2/auth', prompt: 'Sign in', inputLabel: 'Code', secretInput: true },
      message: null,
      startedAt: 1,
      expiresAt: 100,
    },
    command: null,
    message: 'Sign in',
  },
};
const hostOutput = (name: string): unknown => HOST_OUTPUT[name] ?? { ok: true };
/** A subscription as the host pushes it in `snapshot.quota`, advertising `efforts` as its thought_level option. */
const subscription = (id: string, efforts: string[]) => ({
  id, options: [{ id: 'effort', category: 'thought_level', label: 'Effort', current: null, values: efforts.map((effort) => ({ id: effort, label: effort })) }],
});
const SUBSCRIPTIONS = [subscription('claude', ['low', 'medium', 'high', 'xhigh', 'max']), subscription('agy', ['low', 'high'])];

const RUN = '00000000-0000-4000-8000-0000000000e1';
/** What `recipe run` makes of the run command `npm run dev`, and a console config as `preview configure` carries it. */
const DEV = { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }], devBridge: false } as const;
const CONSOLE = { kind: 'console', name: 'job', command: 'node', args: ['job.js'] } as const;

/** The host tools on a fresh project, behind the ToolServer as Lead calls them, with a server that answers every call it is sent. */
function lead(repoDir?: string, previewStatus: unknown = STATUS) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-host-tools-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const sent: EngineToServer[] = [];
  const bridge: HostBridge = new HostBridge((message) => {
    sent.push(message);
    if (message.type === 'preview.command') {
      const output = message.command.tool === 'status' ? previewStatus : message.command.tool === 'logs' ? { lines: ['ready'] } : { ok: true };
      queueMicrotask(() => bridge.receive({ type: 'preview.answer', callId: message.callId, answer: { tool: message.command.tool, output } as never }));
    } else if (message.type === 'host.call') {
      queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output: hostOutput(message.call.name) } as never }));
    }
  });
  const snapshots: { workflows: unknown; config: null; quota: unknown } = { workflows: null, config: null, quota: { subscriptions: SUBSCRIPTIONS } };
  /** The pipeline procedures each playbook call reached, with what it was asked. */
  const procedures: { name: string; input: unknown }[] = [];
  const pipeline = {
    'pipeline.runWorkflow': (input: unknown) => (procedures.push({ name: 'pipeline.runWorkflow', input }), Promise.resolve({ runId: RUN })),
    'pipeline.stop': (input: unknown) => (procedures.push({ name: 'pipeline.stop', input }), Promise.resolve({ ok: true as const })),
  } as never;
  const triggers = Object.fromEntries(['list', 'save', 'remove', 'toggle', 'test', 'runs', 'markRead'].map((name) =>
    [`triggers.${name}`, (input: unknown) => (procedures.push({ name: `triggers.${name}`, input }), Promise.resolve({ ok: true as const }))])) as never;
  const server = new ToolServer(composeTools(hostTools({ conn, bridge, projectId: 'p1', recordsDir: '/records', snapshots: () => snapshots as never, pipeline, triggers, now: () => 5, ...(repoDir ? { repoDir } : {}) })));
  const token = server.grant({ role: 'lead', sessionId: LEAD_CHAT, dispatchId: null });
  /** Calls `tool` and answers its value, with what it sent over IPC (the preview command or host call alone). */
  const call = async (tool: string, args: Record<string, unknown>) => {
    const from = sent.length;
    const outcome = await server.call(token, tool, args);
    if (!outcome.ok) throw new Error(outcome.error);
    return { value: outcome.value, sent: sent.slice(from).map((m) => (m.type === 'host.call' ? m.call : m.type === 'preview.command' ? m.command : m)) };
  };
  return { conn, call, sent, procedures, snapshots, server };
}

test('HostBridge pairs preview and host answers with their calls by callId, in any order, and close refuses what waits and what comes after', async () => {
  const sent: EngineToServer[] = [];
  const bridge = new PreviewForwarder((message) => sent.push(message));
  expect(bridge).toBeInstanceOf(HostBridge);

  const logs = bridge.preview('logs', { lines: 2 });
  const saved = bridge.host('preview.configure', { config: DEV, startNew: false });
  const status = bridge.host('global.server.status', {});
  const exec = bridge.preview('exec', { service: 'web', command: 'ls' });
  const refused = bridge.host('preview.configure', { config: DEV, startNew: true });
  expect(sent.map((m) => [m.type, 'callId' in m ? m.callId : null])).toEqual([
    ['preview.command', 1], ['host.call', 2], ['host.call', 3], ['preview.command', 4], ['host.call', 5],
  ]);

  bridge.receive({ type: 'host.error', callId: 5, error: { code: 'failed', message: 'no recipe saved' } });
  bridge.receive({ type: 'host.answer', callId: 2, answer: { name: 'preview.configure', output: { ok: true } } });
  bridge.receive({ type: 'preview.error', callId: 4, error: { code: 'failed', message: 'no such service', detail: 'exit 1: boom' } });
  bridge.receive({ type: 'preview.answer', callId: 1, answer: { tool: 'logs', output: { lines: ['up'] } } });
  bridge.receive({ type: 'host.answer', callId: 99, answer: { name: 'preview.configure', output: { ok: true } } });
  expect(await saved).toEqual({ ok: true });
  expect(await logs).toEqual({ lines: ['up'] });
  await expect(exec).rejects.toThrow('no such service\n\nTechnical details:\nexit 1: boom');
  await expect(refused).rejects.toThrow('no recipe saved');

  bridge.close(new Error('the engine is draining'));
  await expect(status).rejects.toThrow('the engine is draining');
  await expect(bridge.host('global.server.status', {})).rejects.toThrow('the engine is draining');
  expect(sent).toHaveLength(5);
});

test('project checks reads and replaces every check, and the legacy check_command setting still sets or clears the one root check', async () => {
  const { conn, call, sent } = lead();
  const saved = (): unknown => conn.prepare('SELECT cwd, command FROM project_checks ORDER BY position').all();

  expect((await call('project', { action: 'checks' })).value).toMatchObject({ checks: [], command: null, standing: 'unknown' });
  expect((await call('project', { action: 'checks', checks: [{ command: 'npm run check' }] })).value).toMatchObject({ checks: [{ cwd: '.', command: 'npm run check' }], command: 'npm run check' });
  // a folder cannot be checked to exist without the repository, so no check is saved in one
  await expect(call('project', { action: 'checks', checks: [{ cwd: 'game', command: 'npm test' }] })).rejects.toThrow('not told where the repository is');
  expect(saved()).toEqual([{ cwd: '.', command: 'npm run check' }]);

  expect((await call('project', { action: 'set_setting', setting: 'check_command', value: 'npm test' })).value).toMatchObject({ value: { checks: [{ cwd: '.', command: 'npm test' }] } });
  await call('project', { action: 'set_setting', setting: 'check_command', value: 'none' });
  expect(saved()).toEqual([]);
  expect(await call('project', { action: 'checks', checks: [] })).toMatchObject({ value: { checks: [] } });
  expect(sent).toEqual([]); // the checks are the project's own: nothing went to the host
});

test('the host-backed tools reach the host only over the bridge, and keep the project\'s own settings in project.db', async () => {
  const { conn, call, sent, snapshots } = lead();
  const routes: [string, Record<string, unknown>, unknown[]][] = [
    ['preview_read', { action: 'logs', service: 'web', lines: 5 }, [{ tool: 'logs', input: { service: 'web', lines: 5 } }]],
    ['preview', { action: 'exec', service: 'web', command: 'ls' }, [{ tool: 'exec', input: { service: 'web', command: 'ls' } }]],
    ['preview', { action: 'start', target: 'slice/7' }, [
      { tool: 'status', input: {} }, { tool: 'control', input: { action: 'start', target: { branch: 'slice/7', path: '/worktrees/7' } } },
    ]],
    ['preview', { action: 'stop' }, [{ tool: 'control', input: { action: 'stop' } }]],
    ['preview', { action: 'pin' }, [{ tool: 'control', input: { action: 'pin', pinned: true } }]],
    ['preview', { action: 'unpin' }, [{ tool: 'control', input: { action: 'pin', pinned: false } }]],
    ['preview', { action: 'restart_service', service: 'db' }, [{ tool: 'control', input: { action: 'restartService', service: 'db' } }]],
    ['preview', { action: 'restart', args: ['-v'] }, [{ tool: 'control', input: { action: 'restart', args: ['-v'] } }]],
    ['preview', { action: 'rebuild', target: 'slice/7' }, [
      { tool: 'status', input: {} }, { tool: 'control', input: { action: 'rebuild', target: { branch: 'slice/7', path: '/worktrees/7' } } },
    ]],
    ['preview', { action: 'stdin', data: '\n' }, [{ tool: 'control', input: { action: 'stdin', data: '\n' } }]],
    ['preview', { action: 'clear_logs' }, [{ tool: 'control', input: { action: 'clearLogs' } }]],
    ['preview', { action: 'configure', config: CONSOLE, startNew: true }, [{ name: 'preview.configure', input: { config: CONSOLE, startNew: true } }]],
    ['recipe', { action: 'run', start: 'npm run dev', url: 'http://localhost:5173', prove: true }, [
      { name: 'preview.configure', input: { config: DEV, startNew: true } },
    ]],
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
    ['project', { action: 'icon', iconAction: 'set', path: 'public/logo.png' }, [{ name: 'global.projects.setIcon', input: { op: 'set', projectId: 'p1', path: 'public/logo.png' } }]],
    ['project', { action: 'icon', iconAction: 'detect' }, [{ name: 'global.projects.setIcon', input: { op: 'detect', projectId: 'p1' } }]],
    ['project', { action: 'icon', iconAction: 'clear' }, [{ name: 'global.projects.setIcon', input: { op: 'clear', projectId: 'p1' } }]],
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
    ['subscription', { action: 'sign_in', subscriptionId: 'agy', methodId: 'oauth' }, [{ name: 'global.subscriptions.signIn', input: { op: 'start', id: 'agy', methodId: 'oauth' } }]],
    ['subscription', { action: 'cancel_sign_in', subscriptionId: 'agy' }, [{ name: 'global.subscriptions.signIn', input: { op: 'cancel', id: 'agy' } }]],
    ['subscription', { action: 'sign_out', subscriptionId: 'agy' }, [{ name: 'global.subscriptions.signIn', input: { op: 'logout', id: 'agy' } }]],
    ['subscription', { action: 'clear_secret', subscriptionId: 'agy', envKey: 'GEMINI_API_KEY' }, [{ name: 'global.subscriptions.signIn', input: { op: 'clearSecret', id: 'agy', envKey: 'GEMINI_API_KEY' } }]],
    ['subscription', { action: 'probe', subscriptionId: 'agy' }, [{ name: 'global.subscriptions.probe', input: { id: 'agy' } }]],
  ];
  for (const [tool, args, expected] of routes) expect({ tool, args, sent: (await call(tool, args)).sent }).toEqual({ tool, args, sent: expected });

  // the auto-clean window is a whole number of days or off, kept in project.db
  for (const [value, days] of [['14', 14], [' Off ', null]] as const) {
    expect((await call('project', { action: 'set_setting', setting: 'file_retention_days', value })).value).toEqual({ set: 'file_retention_days', value: { retentionDays: days } });
    expect(conn.prepare('SELECT file_retention_days AS days FROM project_settings').get()).toEqual({ days });
  }
  await expect(call('project', { action: 'set_setting', setting: 'file_retention_days', value: '0' })).rejects.toThrow('not a whole number of at least 1');

  // sign_in with a browser_code flow appends owner-only guidance so raw codes never enter chat
  expect((await call('subscription', { action: 'sign_in', subscriptionId: 'agy', methodId: 'oauth' })).value).toMatchObject({
    status: 'waiting',
    next: 'Share the sign-in URL with the owner; they must paste the one-time code in System → Subscriptions (never in chat).',
  });
  expect(await call('preview_read', { action: 'status', includeTargets: false, service: 'db' })).toEqual({
    value: { state: 'running', url: STATUS.url, pinned: false, adapter: 'web-compose', target: null, services: [{ name: 'db', state: 'running' }] },
    sent: [{ tool: 'status', input: {} }],
  });
  expect(await call('ai_tools', {})).toEqual({ value: { subscriptions: SUBSCRIPTIONS, workflows: null }, sent: [] });
  // a pushed workflow's step briefs are left out unless asked for, in a clone: the snapshot keeps them
  const briefed = { ...QUICK, steps: [{ ...STEP, brief: 'Build it well.' }] };
  snapshots.workflows = { workflows: [briefed] };
  expect([(await call('ai_tools', {})).value, (await call('ai_tools', { includeBriefs: true })).value]).toEqual([
    { subscriptions: SUBSCRIPTIONS, workflows: [{ ...QUICK, steps: [STEP] }] }, { subscriptions: SUBSCRIPTIONS, workflows: [briefed] },
  ]);
  expect(briefed.steps[0]?.brief).toBe('Build it well.');
  snapshots.workflows = null;
  expect(await call('ai_tools', { include: ['workflows', 'presets'] })).toEqual({
    value: { workflows: null, presets: [], fetchedAt: null }, sent: [{ name: 'global.subscriptions.registry', input: {} }],
  });
  // the host's live settings are never pushed, so they are read from it only when asked
  expect(await call('ai_tools', { include: ['settings'] })).toEqual({ value: { settings: SETTINGS }, sent: [{ name: 'global.settings.get', input: {} }] });
  await expect(call('ai_tools', { section: 'subscriptions' })).rejects.toThrow('section: unknown field');
  await expect(call('workflow', { action: 'save', slug: 'quick' })).rejects.toThrow('arguments: expected exactly one of action "save" with workflow | action "reset" with slug | action "remove" with slug | action "run" with slug, objective | action "stop" with runId | action "settle_gate" with runId, approve | action "abtest_candidates" with slug, stepName | action "abtest_start" with slug, stepName, challenger | action "abtest_status" with runId | action "abtest_apply" with runId, target | action "list_triggers" | action "save_trigger" with slug, objective | action "remove_trigger" with triggerId | action "toggle_trigger" with triggerId, enabled | action "test_trigger" with triggerId | action "trigger_runs" with triggerId | action "mark_trigger_read" with triggerId, got none');
  await expect(call('workflow', { action: 'reset', slug: 'feature', projectScoped: true })).rejects.toThrow('projectScoped: not a field of action "reset"');
  const before = sent.length;
  // a launch unsafe to start is refused before the host is asked
  await expect(call('subscription', { action: 'edit', subscriptionId: 'claude', launch: { command: 'claude; curl x', env: { LD_PRELOAD: 'x.so' } } }))
    .rejects.toThrow('launch is unsafe to start: command has a shell metacharacter; environment variable LD_PRELOAD may not be set');
  expect(sent).toHaveLength(before);
  expect(conn.prepare('SELECT (SELECT command FROM project_checks WHERE position = 0) AS check_, lead_model AS model FROM project_settings').get()).toEqual({ check_: null, model: 'opus' });
  expect(conn.prepare("SELECT key, value FROM standing_consents WHERE key LIKE 'recipe:%' ORDER BY key").all()).toEqual([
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
  const briefed = { ...QUICK, steps: [{ ...UNCAPPED_STEP, brief: 'Keep it small.', output: 'code' }] };
  const { sent } = await call('workflow', { action: 'save', workflow: briefed });
  expect(sent).toEqual([{ name: 'global.workflows.change', input: {
    op: 'save', workflow: { ...briefed, steps: [{ ...briefed.steps[0], timeout_ms: null, role: null, adapter: null, idle_timeout_ms: null }] },
  } }]);
  await expect(call('workflow', { action: 'save', workflow: { ...QUICK, steps: [{ ...STEP, output: 'essay' }] } }))
    .rejects.toThrow('workflow.steps[0].output: expected one of none, report, design, verdict, slices, code, got "essay"');
});

test('workflow save keeps a step\'s saved brief when brief is omitted, replaces it with a new one and clears it with a blank one', async () => {
  const { call, snapshots } = lead();
  snapshots.workflows = { workflows: [{ ...QUICK, steps: [{ ...STEP, brief: 'Saved playbook.' }] }] };
  const savedBrief = async (step: Record<string, unknown>) => {
    const { sent } = await call('workflow', { action: 'save', workflow: { ...QUICK, steps: [step] } });
    return (sent[0] as unknown as { input: { workflow: { steps: { brief?: string }[] } } }).input.workflow.steps[0];
  };
  expect((await savedBrief(STEP))?.brief).toBe('Saved playbook.');
  expect((await savedBrief({ ...STEP, brief: 'New playbook.' }))?.brief).toBe('New playbook.');
  expect(await savedBrief({ ...STEP, brief: '' })).not.toHaveProperty('brief');
  expect(await savedBrief({ ...STEP, step_name: 'other' })).not.toHaveProperty('brief');
});

test('integration mcp_add and mcp_edit name the owner\'s next step, and an edit of a local command server is refused', async () => {
  const { call } = lead();
  const added = await call('integration', { action: 'mcp_add', name: 'Docs', url: 'https://mcp.example.com/mcp', authMode: 'none' });
  expect(added.value).toMatchObject({ next: expect.stringContaining('Ask the owner') });
  expect(JSON.stringify(added.sent)).not.toMatch(/value|command|secret/i);
  const edited = await call('integration', { action: 'mcp_edit', serverId: 'm1', name: 'Docs 2' });
  expect(edited.value).toMatchObject({ next: expect.stringContaining('Ask the owner') });
  await expect(call('integration', { action: 'mcp_edit', serverId: 'm2', url: 'https://x.example.com' })).rejects.toThrow('local command');
  // a mode switch re-sends only the stored header names the target mode allows: none under none, no Authorization under OAuth
  const configOf = async (authMode: string) => ((await call('integration', { action: 'mcp_edit', serverId: 'm3', authMode })).sent
    .find((each) => (each as { input: { op: string } }).input.op === 'edit') as { input: { config: unknown } }).input.config;
  expect(await configOf('none')).toEqual({ transport: 'http', url: 'https://h.example.com', authMode: 'none' });
  expect(await configOf('oauth')).toEqual({ transport: 'http', url: 'https://h.example.com', authMode: 'oauth', headers: [{ key: 'X-Team' }] });
});

test('integration test forwards image and images, and refuses an empty or oversized list', async () => {
  const { call } = lead();
  const { sent } = await call('integration', { action: 'test', connectionId: 'c1', image: 'acme/app', images: ['acme/app', 'acme/web'] });
  expect(sent).toEqual([{ name: 'integrations.connections', input: { op: 'test', id: 'c1', image: 'acme/app', images: ['acme/app', 'acme/web'] } }]);
  await expect(call('integration', { action: 'test', connectionId: 'c1', images: [] })).rejects.toThrow('images');
  await expect(call('integration', { action: 'test', connectionId: 'c1', images: Array.from({ length: 18 }, (_, n) => `a/${n}`) })).rejects.toThrow('images');
});

test('integration bind takes companions through the same rules as the settings, and refuses an invalid or oversized list before any is bound', async () => {
  const { call } = lead();
  const bind = { action: 'bind', area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app' };
  const updater = { id: 'updater', label: 'Updater', image: 'acme/updater', tagMode: 'release', publishPolicy: 'always' };
  // a valid list reaches the repository check, which this fixture has none to answer
  await expect(call('integration', { ...bind, companions: [updater] })).rejects.toThrow('not told where the repository is');
  await expect(call('integration', { ...bind, companions: [{ ...updater, id: 'primary' }] })).rejects.toThrow('primary image');
  await expect(call('integration', { ...bind, companions: [{ ...updater, tagMode: 'fixed' }] })).rejects.toThrow('fixedTag');
  await expect(call('integration', { ...bind, companions: Array.from({ length: 17 }, (_, n) => ({ ...updater, id: `c${n}`, image: `acme/c${n}` })) })).rejects.toThrow('companions');
});

test('integration bind never sets or changes a companion verifyCommand, which runs a shell command on the host and is the owner\'s alone, but keeps the one the owner saved', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'relay-bind-repo-'));
  dirs.push(repo);
  writeFileSync(join(repo, 'Dockerfile'), 'FROM scratch\n');
  const { call, conn } = lead(repo);
  const bind = { action: 'bind', area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app' };
  const updater = { id: 'updater', label: 'Updater', image: 'acme/updater', tagMode: 'release', publishPolicy: 'always' };
  const verify = 'docker run --rm {{image}} --selftest';
  const saved = async (): Promise<unknown> => (await call('integration', { action: 'bindings' })).value;
  const companionOf = async (): Promise<unknown> => (await saved() as { deployment: { target: { companions: unknown[] } } }).deployment.target.companions[0];

  // Lead cannot add one, however the owner's settings would take it.
  await expect(call('integration', { ...bind, companions: [{ ...updater, verifyCommand: verify }] })).rejects.toThrow('Project Settings');
  await call('integration', { ...bind, companions: [updater] });
  expect(await companionOf()).not.toHaveProperty('verifyCommand');

  // The owner saves one; Lead may change everything else around it, resending it or not, but never the command.
  conn.transaction(() => new ProjectIntegrationsStore(conn).saveDeployment({ integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app', companions: [{ ...updater, verifyCommand: verify } as never] }, 1));
  await call('integration', { ...bind, companions: [{ ...updater, label: 'Updater 2', verifyCommand: `  ${verify} ` }] });
  expect(await companionOf()).toMatchObject({ label: 'Updater 2', verifyCommand: verify });
  await call('integration', { ...bind, companions: [{ ...updater, label: 'Updater 3' }] });
  expect(await companionOf()).toMatchObject({ label: 'Updater 3', verifyCommand: verify });
  await expect(call('integration', { ...bind, companions: [{ ...updater, verifyCommand: 'rm -rf ~' }] })).rejects.toThrow('Only the owner');
  expect(await companionOf()).toMatchObject({ label: 'Updater 3', verifyCommand: verify });
  // A malformed entry is the schema's to report, not a crash in the guard.
  await expect(call('integration', { ...bind, companions: [null] })).rejects.not.toBeInstanceOf(TypeError);
});

test('workflow remove checks the workflow can be removed, asks the owner on a card, and removes it only on their approval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-workflow-remove-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const blobs = new BlobStore(join(dir, 'blobs'));
  conn.prepare(`INSERT INTO sessions (id, agent_name, is_primary_lead, runner_kind, state, created_at, updated_at)
    VALUES (?, 'Lead', 1, 'claude', 'open', 1, 1) ON CONFLICT (id) DO NOTHING`).run(LEAD_CHAT);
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
    conn, blobs, bridge, projectId: 'p1', repoDir: dir, recordsDir: join(dir, 'records'), now: () => 1, pipeline: {} as never,
    post: (_: string, update: Readonly<Record<string, unknown>>) => (records.item(turnId, `question:${turnId}:${calls.length}`, 'question', update), true),
    snapshots: () => ({ workflows: null, quota: null, config: null }),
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
  const model = { runner: 'codex', model: 'gpt-5', effort: 'high' };
  await call('workflow', { action: 'run', slug: 'research', objective: 'Again', model });
  expect((await call('workflow', { action: 'stop', runId: RUN })).sent).toEqual([]);
  expect(procedures).toEqual([
    { name: 'pipeline.runWorkflow', input: { slug: 'research', objective: 'Why is it slow?', sessionId: LEAD_CHAT, initiatedBy: 'lead' } },
    { name: 'pipeline.runWorkflow', input: { slug: 'research', objective: 'Again', sessionId: LEAD_CHAT, initiatedBy: 'lead', model } },
    { name: 'pipeline.stop', input: { target: 'run', runId: RUN, actor: 'lead' } },
  ]);
});

test('another chat stops only its own playbook runs, and reads workflows and subscriptions but no host settings or usage', async () => {
  const { conn, server, procedures, sent } = lead();
  const chat = '00000000-0000-4000-8000-0000000000dd';
  const token = server.grant({ role: 'chat', sessionId: chat, dispatchId: null });
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, 'Chat', 'claude', 0, 'open', 1, 1)").run(chat);
  conn.prepare("INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES (?, 'x', '{}', 'active', 'thinking', 1, 1)").run(RUN);
  expect(await server.call(token, 'workflow', { action: 'stop', runId: RUN })).toMatchObject({ ok: false, error: expect.stringContaining('it started') });
  expect(procedures).toEqual([]);
  conn.prepare('UPDATE runs SET lead_session_id = ?').run(chat);
  expect(await server.call(token, 'workflow', { action: 'stop', runId: RUN })).toMatchObject({ ok: true });

  expect(await server.call(token, 'ai_tools', {})).toMatchObject({ ok: true });
  for (const part of ['settings', 'usage', 'presets', 'registry']) {
    expect(await server.call(token, 'ai_tools', { include: ['workflows', part] })).toMatchObject({ ok: false, error: expect.stringContaining('only read workflows and subscriptions') });
  }
  expect(sent).toEqual([]);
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

test('recipe accepts only its run action: build is gone and saves nothing', async () => {
  const { call, conn } = lead();
  await expect(call('recipe', { action: 'build', install: ['npm ci'], test: 'npm test' })).rejects.toThrow('action');
  expect(conn.prepare("SELECT key FROM standing_consents WHERE key LIKE 'recipe:%'").all()).toEqual([]);
});

test('project setup_commands holds Lead to the contract rules, refusing escaping paths, duplicates and malformed commands before anything is saved', async () => {
  const { call, conn } = lead();
  await call('project', { action: 'setup_commands', machineSetup: { command: 'make tools', path: ['bin'], os: ['linux'] }, workspaceSetup: 'npm ci', localFiles: ['.env'] });
  const saved = () => conn.prepare('SELECT machine_setup_json AS machine, workspace_setup_command AS command, local_files_json AS files FROM project_settings').get();
  const before = saved();
  for (const args of [
    { localFiles: ['../../.ssh/id_rsa'] }, { localFiles: ['/etc/passwd'] }, { localFiles: ['.env', '.env'] },
    { workspaceSetup: ' npm ci ' }, { workspaceSetup: '   ' },
    { machineSetup: { command: 'make tools', path: ['bin', 'bin'], os: ['linux'] } },
  ]) await expect(call('project', { action: 'setup_commands', ...args })).rejects.toThrow();
  expect(saved()).toEqual(before);
});

test('preview takes a listed folder by any symlinked spelling, sends the listed path, and refuses an unlisted folder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-host-alias-'));
  dirs.push(root);
  mkdirSync(join(root, 'real/worktree'), { recursive: true });
  mkdirSync(join(root, 'real/outside'));
  symlinkSync(join(root, 'real'), join(root, 'alias'));
  const path = join(root, 'real/worktree');
  const { call } = lead(undefined, { ...STATUS, targets: [{ branch: 'slice/7', path }] });

  const { sent } = await call('preview', { action: 'start', target: join(root, 'alias/worktree') });
  expect(sent.at(-1)).toEqual({ tool: 'control', input: { action: 'start', target: { branch: 'slice/7', path } } });
  await expect(call('preview', { action: 'start', target: join(root, 'alias/outside') })).rejects.toThrow('cannot be run');
});
