import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { authorizeTool, engineToServer, LEAD_PARITY_EXCEPTIONS, RPC_CATALOG, serverToEngine, TOOL_REGISTRY, validateToolArgs, type ToolSession } from './index';

const MATRIX = join(import.meta.dirname, '..', '..', '..', 'parity-matrix.json');
const NEW_V3_TOOLS = [
  'preview_status', 'preview_logs', 'preview_snapshot', 'preview_exec',
  'workflow_save', 'workflow_remove', 'subscription_change', 'subscription_probe',
];

/** The tools that only look: every other tool sends, saves, starts, stops or removes something. */
const LOOK_ONLY = [
  'agent_read', 'ai_tools', 'chat_history', 'efficiency_report', 'git_status', 'inbox', 'knowledge_get',
  'preview_logs', 'preview_snapshot', 'preview_status', 'roadmap_item', 'roadmap_status', 'worker_read',
];

/** The tools that only put a card to the owner: their click, never the agent's call, does it. */
const OWNER_CARDS = [
  'agent_remove', 'agent_reset', 'backup_restore', 'command_run', 'failure_settle', 'milestone_remove', 'project_remove',
  'release_go', 'slice_remove', 'topic_remove', 'workflow_remove',
];

const tools = Object.entries(TOOL_REGISTRY);

test('every RPC the owner\'s screens use is reachable by a Lead tool, or is a stated owner-only exception', () => {
  const leadReaches = new Set(tools.filter(([, tool]) => tool.audiences.includes('lead')).flatMap(([, tool]) => tool.rpc));
  const excepted = LEAD_PARITY_EXCEPTIONS.map((exception) => exception.rpc);
  expect(new Set(excepted).size).toBe(excepted.length);
  expect(LEAD_PARITY_EXCEPTIONS.filter((exception) => exception.reason.trim() === '')).toEqual([]);
  expect(Object.keys(RPC_CATALOG).filter((rpc) => !leadReaches.has(rpc as never) && !excepted.includes(rpc as never))).toEqual([]);
  // an exception the Lead can reach after all is stale: the list stays minimal
  expect(excepted.filter((rpc) => leadReaches.has(rpc))).toEqual([]);
});

test('look-only tools declare readOnlyHint: true, and access goes by registry and role alone, denied by default', () => {
  expect(tools.filter(([, tool]) => tool.annotations.readOnlyHint).map(([name]) => name).sort()).toEqual(LOOK_ONLY);

  const lead: ToolSession = { role: 'lead' };
  const worker: ToolSession = { role: 'worker' };
  for (const unknown of ['', 'nope', '__proto__', 'toString', 'constructor']) {
    expect(authorizeTool(unknown, lead), unknown).toMatchObject({ ok: false });
  }
  expect(authorizeTool('slice_build', worker)).toEqual({ ok: false, reason: 'slice_build is not given to a worker' });
  expect(authorizeTool('report_done', lead)).toMatchObject({ ok: false });
  for (const role of ['lead', 'chat', 'worker'] as const) {
    for (const [name, tool] of tools) {
      expect(authorizeTool(name, { role }).ok, `${role} ${name}`).toBe(tool.audiences.includes(role));
    }
  }
  for (const name of ['slice_save', 'save_design', 'write_report']) expect(authorizeTool(name, lead), name).toMatchObject({ ok: true, tool: TOOL_REGISTRY[name] });
  for (const name of ['verdict', 'report_done', 'tests_run', 'preview_exec']) expect(authorizeTool(name, worker), name).toMatchObject({ ok: true });
  // v2's retired agent fields are unknown; role is how an agent is found by workflow steps
  for (const field of ['access', 'default', 'description', 'effort', 'handoffs', 'icon', 'maxRounds', 'tier']) {
    expect(validateToolArgs('agent_save', { name: 'Coder', [field]: 'x' }), field).toBe(`${field}: unknown field`);
  }
  expect(validateToolArgs('agent_save', { name: 'Coder', role: 'coder' })).toBeNull();
  expect(validateToolArgs('project_setting_set', { setting: 'theme', value: 'carbon', agent: 'Coder' })).toBe('agent: unknown field');
});

test('removing a milestone, slice, topic, agent or project, and the other owner cards, need the owner\'s click', () => {
  expect(tools.filter(([, tool]) => tool.approval === 'owner').map(([name]) => name).sort()).toEqual(OWNER_CARDS);
});

test('the registry declares exactly the active parity-matrix tools plus the new v3 tools, and imports only the contract\'s own modules', () => {
  const { entries } = JSON.parse(readFileSync(MATRIX, 'utf8')) as { entries: { status: string; v3?: { surface: string; target: string } }[] };
  const active = entries.filter((entry) => entry.status === 'active' && entry.v3?.surface === 'tool').map((entry) => entry.v3!.target);
  expect(active).toHaveLength(63);
  expect(Object.keys(TOOL_REGISTRY).sort()).toEqual([...active, ...NEW_V3_TOOLS].sort());
  expect(tools.filter(([, tool]) => tool.audiences.length === 0).map(([name]) => name)).toEqual([]);

  for (const file of ['tools.ts', 'tool-schemas.ts']) {
    const from = [...readFileSync(join(import.meta.dirname, file), 'utf8').matchAll(/^import .* from '(.*)';$/gm)].map((match) => match[1]);
    expect(from.length, file).toBeGreaterThan(0);
    expect(from.filter((path) => !path?.startsWith('./')), file).toEqual([]);
  }
});

test('every tool names its fields, and a tool whose fields are all optional takes none and refuses any it does not name', () => {
  expect(tools.filter(([, tool]) => Object.keys(tool.inputSchema.properties).length === 0).map(([name]) => name)).toEqual([]);
  for (const name of ['ai_tools', 'inbox', 'preview_status', 'roadmap_status']) expect(validateToolArgs(name, {}), name).toBeNull();
  expect(validateToolArgs('ai_tools', { do: 'list' })).toBe('do: unknown field');
  expect(validateToolArgs('ai_tools', { include: ['presets', 'registry'] })).toBeNull();
  expect(validateToolArgs('ai_tools', { include: ['agents'] })).toBe('include[0]: expected one of subscriptions, workflows, presets, registry, got "agents"');
  expect(validateToolArgs('milestone_save', { title: 'Screens', purpose: 'Build the screens' })).toBeNull();
  expect(validateToolArgs('milestone_save', { title: 'Screens', goal: 'Build the screens' })).toBe('goal: unknown field');
  expect(validateToolArgs('slice_save', { title: 'Board', plan: '# Board', deps: ['s-1', 's-2'] })).toBeNull();
  expect(validateToolArgs('slice_save', { title: 'Board', plan: '# Board', deps: 's-1' })).toBe('deps: expected array, got string');
  // report_done names no ids, which the caller's session holds, and no v2-only fields
  expect(validateToolArgs('report_done', { outcome: 'succeeded', summary: 'Done.' })).toBeNull();
  for (const field of ['taskId', 'dispatchId', 'rulings', 'covers', 'answers']) {
    expect(validateToolArgs('report_done', { outcome: 'succeeded', summary: 'Done.', [field]: [] }), field).toBe(`${field}: unknown field`);
  }
});

test('workflow_save holds a workflow\'s nested steps to their roles, models (effort, speed) and limits', () => {
  const step = {
    step_name: 'build', step_type: 'agent', enabled: true, role: 'Coder', max_retries: 1, timeout_ms: 600000, token_or_cost_cap: 2.5,
    models: [{ runner: 'claude', model: 'opus', effort: 'high', speed: 'fast' }, { runner: 'codex', model: 'gpt' }],
  };
  const workflow = { slug: 'quick', title: 'Quick', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', steps: [step] };
  expect(validateToolArgs('workflow_save', { workflow, projectScoped: true })).toBeNull();
  expect(validateToolArgs('workflow_save', { reset: 'feature' })).toBeNull();
  expect(validateToolArgs('workflow_save', { workflow: { ...workflow, steps: [] } })).toBe('workflow.steps: expected at least 1 items, got 0');
  for (const effort of ['default', 'xhigh', 'max']) {
    expect(validateToolArgs('workflow_save', { workflow: { ...workflow, steps: [{ ...step, models: [{ runner: 'claude', model: 'opus', effort }] }] } }), effort).toBeNull();
  }
  expect(validateToolArgs('workflow_save', { workflow: { ...workflow, steps: [{ ...step, models: [{ runner: 'claude', model: 'opus', effort: 'ultra' }] }] } }))
    .toBe('workflow.steps[0].models[0].effort: expected one of default, low, medium, high, xhigh, max, got "ultra"');
  expect(validateToolArgs('workflow_save', { workflow: { ...workflow, steps: [{ ...step, timeout_ms: '10m' }] } }))
    .toBe('workflow.steps[0].timeout_ms: expected integer, got string');
  expect(validateToolArgs('workflow_save', { workflow: { ...workflow, steps: [{ ...step, step_type: undefined }] } })).toBe('workflow.steps[0].step_type: missing');
});

test('ask_user takes 1 to 4 questions of plain string options, an optional upload, and refuses a header or object options', () => {
  const asked = (count: number) => Array.from({ length: count }, (_, index) => ({ question: `Question ${index + 1}?`, options: ['Yes', 'No'] }));
  expect(validateToolArgs('ask_user', { questions: asked(1) })).toBeNull();
  expect(validateToolArgs('ask_user', { questions: [{ question: 'Which files?', upload: { hint: 'The logo', accept: '.png', multiple: false } }, ...asked(3)] })).toBeNull();
  expect(validateToolArgs('ask_user', { question: 'Go?', options: ['Yes', 'No'], upload: { hint: 'A sketch' } })).toBeNull();
  expect(validateToolArgs('ask_user', { questions: [] })).toBe('questions: expected at least 1 items, got 0');
  expect(validateToolArgs('ask_user', { questions: asked(5) })).toBe('questions: expected at most 4 items, got 5');
  expect(validateToolArgs('ask_user', { questions: [{ question: 'Go?', header: 'Go', options: ['Yes'] }] })).toBe('questions[0].header: unknown field');
  expect(validateToolArgs('ask_user', { question: 'Go?', options: [{ label: 'Yes', description: 'Go on' }] })).toBe('options[0]: expected string, got object');
});

/** A valid input for each host procedure an engine may call. */
const HOST_CALLS = {
  'global.agents.change': { op: 'remove', name: 'Helper' },
  'global.settings.get': {},
  'global.settings.set': { changes: { theme: 'midnight' } },
  'global.subscriptions.registry': {},
  'global.subscriptions.change': { op: 'remove', id: 'agy' },
  'global.subscriptions.probe': {},
  'global.subscriptions.signIn': { id: 'agy' },
  'global.workflows.list': {},
  'global.workflows.change': { op: 'remove', slug: 'quick' },
  'global.projects.backups': { op: 'list', projectId: 'p-a' },
  'global.projects.remove': { projectId: 'p-a', deleteFiles: false },
  'global.server.status': {},
  'preview.saveRecipe': { recipe: 'npm run dev', startNew: false },
  'host.appRules': { op: 'set', content: '# Rules' },
};

test('an engine may call only the allowed host procedures over host.call; running the host and other projects stay the owner\'s', () => {
  const hostCall = (name: string, input: unknown) => engineToServer.safeParse({ type: 'host.call', callId: 1, call: { name, input } });
  for (const [name, input] of Object.entries(HOST_CALLS)) expect(hostCall(name, input), name).toMatchObject({ ok: true });
  const ownerOnly = {
    'global.server.act': { action: 'restart' },
    'global.projects.add': { op: 'folder', path: '/w/x' },
    'global.projects.browse': { op: 'list', path: '/w' },
    'global.projects.restartEngine': { projectId: 'p-a' },
  };
  for (const [name, input] of Object.entries(ownerOnly)) {
    expect(RPC_CATALOG[name as keyof typeof RPC_CATALOG].input.safeParse(input), name).toMatchObject({ ok: true });
    expect(hostCall(name, input), name).toMatchObject({ ok: false });
  }
  expect(hostCall('host.appRules', { op: 'set' })).toMatchObject({ ok: false });
  expect(serverToEngine.safeParse({ type: 'host.answer', callId: 1, answer: { name: 'host.appRules', output: { content: '# Rules' } } })).toMatchObject({ ok: true });
  expect(serverToEngine.safeParse({ type: 'host.error', callId: 1, error: { code: 'invalid', message: 'no' } })).toMatchObject({ ok: true });
});
