import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { ALWAYS_LOAD_META, alwaysLoads, authorizeTool, engineToServer, mcpInstructions, LEAD_PARITY_EXCEPTIONS, RPC_CATALOG, serverToEngine, TOOL_REGISTRY, validateToolArgs, type JsonSchema, type ToolSession } from './index';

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

/** The issues a refused call lists, one per line, or null when the call fits. */
const issues = (name: string, args: unknown): string[] | null =>
  validateToolArgs(name, args)?.split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2)) ?? null;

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
    expect(issues('agent_save', { name: 'Coder', [field]: 'x' }), field).toEqual([`${field}: unknown field`]);
  }
  expect(issues('agent_save', { name: 'Coder', role: 'coder' })).toBeNull();
  expect(issues('project_setting_set', { setting: 'theme', value: 'carbon', agent: 'Coder' })).toEqual(['agent: unknown field']);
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
  for (const name of ['ai_tools', 'inbox', 'preview_status', 'roadmap_status']) expect(issues(name, {}), name).toBeNull();
  expect(issues('ai_tools', { do: 'list' })).toEqual(['do: unknown field']);
  expect(issues('ai_tools', { include: ['presets', 'registry'] })).toBeNull();
  expect(issues('ai_tools', { include: ['agents'] })).toEqual(['include[0]: expected one of subscriptions, workflows, presets, registry, settings, got "agents"']);
  expect(issues('milestone_save', { title: 'Screens', purpose: 'Build the screens' })).toBeNull();
  expect(issues('milestone_save', { title: 'Screens', goal: 'Build the screens' })).toEqual(['goal: unknown field']);
  expect(issues('slice_save', { title: 'Board', plan: '# Board', deps: ['s-1', 's-2'] })).toBeNull();
  expect(issues('slice_save', { title: 'Board', plan: '# Board', deps: 's-1' })).toEqual(['deps: expected array, got string']);
  // report_done names no ids, which the caller's session holds, and no v2-only fields
  expect(issues('report_done', { outcome: 'succeeded', summary: 'Done.' })).toBeNull();
  for (const field of ['taskId', 'dispatchId', 'rulings', 'covers', 'answers']) {
    expect(issues('report_done', { outcome: 'succeeded', summary: 'Done.', [field]: [] }), field).toEqual([`${field}: unknown field`]);
  }
});

test('workflow_save holds a workflow\'s nested steps to their roles, models (effort, speed) and limits', () => {
  const step = {
    step_name: 'build', step_type: 'agent', enabled: true, role: 'Coder', max_retries: 1, timeout_ms: 600000, token_or_cost_cap: 2.5,
    models: [{ runner: 'claude', model: 'opus', effort: 'high', speed: 'fast' }, { runner: 'codex', model: 'gpt' }],
  };
  const workflow = { slug: 'quick', title: 'Quick', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', steps: [step] };
  expect(issues('workflow_save', { workflow, projectScoped: true })).toBeNull();
  expect(issues('workflow_save', { reset: 'feature' })).toBeNull();
  expect(issues('workflow_save', { workflow: { ...workflow, steps: [] } })).toEqual(['workflow.steps: expected at least 1 items, got 0']);
  for (const effort of ['default', 'xhigh', 'max']) {
    expect(issues('workflow_save', { workflow: { ...workflow, steps: [{ ...step, models: [{ runner: 'claude', model: 'opus', effort }] }] } }), effort).toBeNull();
  }
  expect(issues('workflow_save', { workflow: { ...workflow, steps: [{ ...step, models: [{ runner: 'claude', model: 'opus', effort: 'ultra' }] }] } })).toEqual(['workflow.steps[0].models[0].effort: expected one of default, low, medium, high, xhigh, max, got "ultra"']);
  expect(issues('workflow_save', { workflow: { ...workflow, steps: [{ ...step, timeout_ms: '10m' }] } })).toEqual(['workflow.steps[0].timeout_ms: expected integer, got string']);
  expect(issues('workflow_save', { workflow: { ...workflow, steps: [{ ...step, step_type: undefined }] } })).toEqual(['workflow.steps[0].step_type: missing']);
});

test('ask_user takes 1 to 4 questions of plain string options, an optional upload, and refuses a header or object options', () => {
  const asked = (count: number) => Array.from({ length: count }, (_, index) => ({ question: `Question ${index + 1}?`, options: ['Yes', 'No'] }));
  expect(issues('ask_user', { questions: asked(1) })).toBeNull();
  expect(issues('ask_user', { questions: [{ question: 'Which files?', upload: { hint: 'The logo', accept: '.png', multiple: false } }, ...asked(3)] })).toBeNull();
  expect(issues('ask_user', { question: 'Go?', options: ['Yes', 'No'], upload: { hint: 'A sketch' } })).toBeNull();
  expect(issues('ask_user', { questions: [] })).toEqual(['questions: expected at least 1 items, got 0']);
  expect(issues('ask_user', { questions: asked(5) })).toEqual(['questions: expected at most 4 items, got 5']);
  expect(issues('ask_user', { questions: [{ question: 'Go?', header: 'Go', options: ['Yes'] }] })).toEqual(['questions[0].header: unknown field']);
  expect(issues('ask_user', { question: 'Go?', options: [{ label: 'Yes', description: 'Go on' }] })).toEqual(['options[0]: expected string, got object']);
});

test('a refused call names the tool, lists every issue with a "did you mean" for near misses, then the fields the tool takes', () => {
  expect(validateToolArgs('slice_mark', { sliceid: 's-1', reson: 'Plan changed', as: 'not-done' })).toBe([
    'slice_mark was called with invalid arguments:',
    '- sliceId: missing',
    '- reason: missing',
    '- sliceid: unknown field (did you mean "sliceId"?)',
    '- reson: unknown field (did you mean "reason"?)',
    '- as: expected one of not_done, got "not-done" (did you mean "not_done"?)',
    'slice_mark takes these fields:',
    '  sliceId (required): string',
    '  reason (required): string',
    '  as: "not_done"',
  ].join('\n'));
  // slice_mark.as stays optional until it folds into slice
  expect(issues('slice_mark', { sliceId: 's-1', reason: 'Plan changed' })).toBeNull();
  expect(issues('project_setting_set', { setting: 'governorTestSlot', value: '2' })?.[0]).toMatch(/^setting: expected one of .*\(did you mean "governorTestSlots"\?\)$/);
  for (const setting of ['governorReservedCores', 'governorTestSlots', 'governorCoresPerTest', 'notifyEvents.leadReplied', 'check_command']) {
    expect(issues('project_setting_set', { setting, value: 'auto' }), setting).toBeNull();
  }
});

test('exactly-one-of rules, least lengths and least values are held, and the rule is listed with the fields taken', () => {
  expect(issues('workflow_save', {})).toEqual(['arguments: expected exactly one of workflow | reset, got none']);
  expect(issues('workflow_save', { reset: 'feature', workflow: {} })).toContain('arguments: expected exactly one of workflow | reset, got 2');
  expect(validateToolArgs('workflow_save', {})).toContain('\nGive exactly one of: workflow | reset');
  expect(issues('ask_user', { questions: [{ question: 'Go?' }], question: 'Go?' })).toEqual(['arguments: expected exactly one of questions | question, got 2']);
  expect(issues('try_again', { sliceId: 's-1' })).toBeNull();
  expect(issues('roadmap_item', { target: 'milestone', milestoneId: 'm-1' })).toBeNull();
  expect(issues('roadmap_item', { target: 'slice', milestoneId: 'm-1' }))
    .toEqual(['arguments: expected exactly one of target "slice" with sliceId | target "milestone" with milestoneId, got none']);
  expect(issues('slice_stop', { sliceId: '' })).toEqual(['sliceId: expected at least 1 characters, got 0']);
  expect(issues('task_done', { task: 0 })).toEqual(['task: expected 1 or more, got 0']);
});

/** Every field of `schema`, nested ones included, by its path. */
const fieldsOf = (schema: JsonSchema, path = ''): [string, JsonSchema][] =>
  Object.entries(schema.properties ?? {}).flatMap(([key, field]) => {
    const at = `${path}${key}`;
    return [[at, field], ...fieldsOf(field, `${at}.`), ...(field.items ? fieldsOf(field.items, `${at}[].`) : [])] as [string, JsonSchema][];
  });

test('every tool has a title and complete MCP hints, every parameter a description, and only tools reaching past Relay\'s records are open-world', () => {
  for (const [name, tool] of tools) {
    expect(tool.title.trim(), name).not.toBe('');
    expect(Object.keys(tool.annotations).sort(), name).toEqual(['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint']);
    expect(fieldsOf(tool.inputSchema).filter(([, field]) => !field.description?.trim()).map(([path]) => path), name).toEqual([]);
  }
  expect(tools.filter(([, tool]) => tool.annotations.openWorldHint).map(([name]) => name).sort()).toEqual([
    'backup_restore', 'command_run', 'preview_exec', 'product_backup', 'product_run', 'product_services', 'release_go', 'subscription_change',
    'subscription_probe', 'tests_run',
  ]);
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
  'global.projects.remove': { projectId: 'p-a', deleteFiles: false },
  'global.server.status': {},
  'preview.saveRecipe': { recipe: 'npm run dev', startNew: false },
  'preview.backup': { op: 'restore', backupId: 'b1' },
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
    'global.projects.backups': { op: 'restore', projectId: 'p-a', backupId: 'b1' },
  };
  for (const [name, input] of Object.entries(ownerOnly)) {
    expect(RPC_CATALOG[name as keyof typeof RPC_CATALOG].input.safeParse(input), name).toMatchObject({ ok: true });
    expect(hostCall(name, input), name).toMatchObject({ ok: false });
  }
  expect(hostCall('host.appRules', { op: 'set' })).toMatchObject({ ok: false });
  expect(serverToEngine.safeParse({ type: 'host.answer', callId: 1, answer: { name: 'host.appRules', output: { content: '# Rules' } } })).toMatchObject({ ok: true });
  expect(serverToEngine.safeParse({ type: 'host.error', callId: 1, error: { code: 'invalid', message: 'no' } })).toMatchObject({ ok: true });
});

test('each role\'s MCP instructions fit 4,096 chars, open with a standalone first 512, and only the role\'s core tools load eagerly', () => {
  const core = {
    lead: ['ai_tools', 'ask_user', 'relay_health', 'roadmap_item', 'roadmap_status', 'slice_build', 'slice_save', 'worker_read'],
    chat: ['ask_user', 'relay_health', 'roadmap_item', 'roadmap_status', 'slice_build', 'slice_save'],
    worker: ['ask', 'report_done', 'task_done', 'verdict', 'write_report'],
  } as const;
  for (const role of ['lead', 'chat', 'worker'] as const) {
    const instructions = mcpInstructions({ role });
    expect(instructions.length, role).toBeLessThanOrEqual(4096);
    // Codex reads only the first 512: it is a whole paragraph, so no sentence is cut off there
    expect(instructions.split('\n\n')[0]!.length, role).toBeLessThanOrEqual(512);
    const given = tools.filter(([, tool]) => tool.audiences.includes(role)).map(([name]) => name);
    expect(given.filter((name) => alwaysLoads(name, { role })).sort(), role).toEqual(core[role]);
    // Never advertise a tool the role is refused
    const named = tools.map(([name]) => name).filter((name) => new RegExp(`\\b${name}\\b`).test(instructions));
    expect(named.filter((name) => !authorizeTool(name, { role }).ok), role).toEqual([]);
  }
  expect(mcpInstructions({ role: 'lead' }).slice(0, 512)).toMatch(/roadmap_status[^]*ai_tools[^]*ask_user[^]*slice_save[^]*slice_build/);
  expect(mcpInstructions({ role: 'worker' }).slice(0, 512)).toMatch(/exactly one report_done[^]*task_done[^]*verdict[^]*ask/);
  expect(ALWAYS_LOAD_META).toEqual({ 'antigravity/alwaysLoad': true, 'anthropic/alwaysLoad': true });
});
