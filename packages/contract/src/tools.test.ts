import { expect, test } from 'vitest';
import { ALWAYS_LOAD_META, alwaysLoads, authorizeTool, engineToServer, mcpInstructions, LEAD_PARITY_EXCEPTIONS, roleSchema, RPC_CATALOG, serverToEngine, TOOL_REGISTRY, validateToolArgs, type JsonSchema, type ToolSession } from './index';
import { actionSchema, actionsOf, TOOL_SCHEMAS } from './tool-schemas';


/** The tools that only look: every other tool sends, saves, starts, stops or removes something. */
const LOOK_ONLY = ['ai_tools', 'architecture_read', 'chat_history', 'efficiency_report', 'external_read', 'files_read', 'git_status', 'preview_read', 'roadmap', 'worker_read'];

/** What only puts a card to the owner, whose click (never the agent's call) does it: a whole tool, or one action of a tool. */
const OWNER_CARDS = [
  'architecture configure', 'architecture ignore', 'architecture reopen', 'architecture resolve', 'architecture resume',
  'chat delete', 'chat fix_checks', 'command_run', 'files cleanup', 'files delete', 'integration mcp_remove', 'integration remove', 'milestone release', 'milestone remove', 'project remove', 'project save_owners', 'project set_host_access',
  'release decide', 'remote_workers approve_join', 'remote_workers pair', 'remote_workers setup_over_ssh', 'slice remove', 'slice_run settle', 'subscription remove', 'workflow remove', 'workflow settle_gate',
  'workspace discard', 'workspace hand_off',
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

test('look-only tools declare readOnlyHint: true and take no action that changes, and access goes by registry and role alone, denied by default', () => {
  expect(tools.filter(([, tool]) => tool.annotations.readOnlyHint).map(([name]) => name).sort()).toEqual(LOOK_ONLY);

  const lead: ToolSession = { role: 'lead' };
  const worker: ToolSession = { role: 'worker' };
  // the retired coordinator tools (workers, mail, inbox, ask, report_done) are unknown to every role
  for (const unknown of ['', 'nope', '__proto__', 'toString', 'constructor', 'investigation_save', 'slice_save', 'workers', 'mail', 'inbox', 'ask', 'report_done']) {
    for (const session of [lead, worker]) expect(authorizeTool(unknown, session), unknown).toEqual({ ok: false, reason: `there is no tool named ${unknown}` });
  }
  expect(authorizeTool('slice_run', worker)).toEqual({ ok: false, reason: 'slice_run is not given to a worker' });
  expect(authorizeTool('worker_read', worker)).toMatchObject({ ok: false });
  for (const role of ['lead', 'chat', 'worker'] as const) {
    for (const [name, tool] of tools) {
      expect(authorizeTool(name, { role }).ok, `${role} ${name}`).toBe(tool.audiences.includes(role));
    }
  }
  for (const name of ['slice', 'artifact', 'milestone']) expect(authorizeTool(name, lead), name).toMatchObject({ ok: true, tool: TOOL_REGISTRY[name] });
  for (const name of ['verdict', 'task_done', 'tests_run', 'preview']) expect(authorizeTool(name, worker), name).toMatchObject({ ok: true });
  expect(issues('project', { action: 'set_setting', setting: 'theme', value: 'pitch', agent: 'Coder' })).toEqual(['agent: unknown field']);
});

test('an action tool names each of its actions with what it needs, uses every field in some action, and a role is held to its own actions', () => {
  const actionTools = tools.filter(([name]) => actionsOf(name).length > 0);
  for (const [name, tool] of actionTools) {
    const used = new Set(actionsOf(name).flatMap((action) => Object.keys(actionSchema(name, [action]).properties ?? {})));
    expect([...used].sort(), name).toEqual(Object.keys(tool.inputSchema.properties).sort());
    expect(tool.inputSchema.required, name).toEqual(['action']);
    // an action a tool gives fewer roles, or only to the owner, is one the tool has
    expect(Object.keys(tool.actions ?? {}).filter((action) => !actionsOf(name).includes(action)), name).toEqual([]);
  }
  const shown = (name: string, role: 'lead' | 'chat' | 'worker') => roleSchema(name, { role }).properties?.action?.enum;
  expect([shown('preview', 'lead'), shown('preview', 'worker')]).toEqual([actionsOf('preview'), ['exec']]);
  expect([shown('artifact', 'worker'), shown('slice', 'chat')]).toEqual([['write_report', 'save_design', 'visual_qa'], ['save', 'remove', 'save_batch', 'archive', 'unarchive', 'attach', 'detach']]);
  expect(roleSchema('preview', { role: 'worker' }).properties).not.toHaveProperty('target');
  expect(roleSchema('tests_run', { role: 'worker' })).toBe(TOOL_REGISTRY.tests_run?.inputSchema);
});

test('removing a milestone, slice, file or project, and the other owner cards, need the owner\'s click', () => {
  const cards = tools.flatMap(([name, tool]) => [
    ...(tool.approval === 'owner' ? [name] : []),
    ...Object.entries(tool.actions ?? {}).filter(([, action]) => action.approval === 'owner').map(([action]) => `${name} ${action}`),
  ]);
  expect(cards.sort()).toEqual(OWNER_CARDS);
  const proposal = { expectedRev: 0, base: 'a'.repeat(40), rows: [] };
  for (const invalid of [{ approved: true }, { rows: [{ do: 'Reuse', dont: 'Duplicate' }] }, { counts: [] }, { base: undefined }, { expectedRev: -1 }]) {
    expect(validateToolArgs('project', { action: 'save_owners', ...proposal, ...invalid })).not.toBeNull();
    expect(RPC_CATALOG['roadmap.rules'].input.safeParse({ op: 'saveOwners', ...proposal, ...invalid }).ok).toBe(false);
  }
});

test('every tool has an audience', () => {
  expect(tools.filter(([, tool]) => tool.audiences.length === 0).map(([name]) => name)).toEqual([]);
});

test('every tool names its fields, and a tool whose fields are all optional takes none and refuses any it does not name', () => {
  expect(tools.filter(([, tool]) => Object.keys(tool.inputSchema.properties).length === 0).map(([name]) => name)).toEqual([]);
  for (const name of ['ai_tools', 'tests_run', 'git_status']) expect(issues(name, {}), name).toBeNull();
  expect(issues('roadmap', { action: 'status' })).toBeNull();
  expect(issues('roadmap', { action: 'status', verbose: true })).toBeNull();
  expect(issues('ai_tools', { includeBriefs: true })).toBeNull();
  expect(issues('ai_tools', { do: 'list' })).toEqual(['do: unknown field']);
  expect(issues('ai_tools', { include: ['presets', 'registry', 'settings'] })).toBeNull();
  expect(issues('ai_tools', { include: ['agents'] })).toEqual(['include[0]: expected one of subscriptions, workflows, presets, registry, settings, usage, got "agents"']);
  expect(issues('milestone', { action: 'save', title: 'Screens', purpose: 'Build the screens' })).toBeNull();
  expect(issues('milestone', { action: 'save', title: 'Screens', goal: 'Build the screens' })).toEqual(['goal: unknown field']);
  expect(issues('slice', { action: 'save', title: 'Board', plan: '# Board', deps: ['s-1', 's-2'] })).toBeNull();
  expect(issues('slice', { action: 'save', title: 'Board', plan: '# Board', deps: 's-1' })).toEqual(['deps: expected array, got string']);
  const one = { title: 'A', plan: '# A', key: 'a', deps: ['b'] };
  expect(issues('slice', { action: 'save_batch', milestoneId: 'm-1', slices: [one] })).toBeNull();
  expect(issues('slice', { action: 'save_batch', milestoneId: 'm-1', slices: [] })).toEqual(['slices: expected at least 1 items, got 0']);
  expect(issues('slice', { action: 'save_batch', milestoneId: 'm-1', slices: Array.from({ length: 26 }, () => one) })).toEqual(['slices: expected at most 25 items, got 26']);
  expect(issues('slice', { action: 'save_batch', slices: [one] })).toEqual([expect.stringContaining('milestoneId')]);
});

test('files_read lists by kind and reads a doc by path; files saves a doc from a title and body and deletes 1 to 200 paths, only on the owner\'s click', () => {
  expect(issues('files_read', { action: 'list', kind: 'screenshot' })).toBeNull();
  expect(issues('files_read', { action: 'list', kind: 'pack' })).toEqual(['kind: expected one of doc, report, design, screenshot, upload, got "pack"']);
  expect(issues('files_read', { action: 'read_doc' })).toEqual(expect.arrayContaining(['arguments: expected exactly one of action "list" | action "read_doc" with path | action "guide" with name | action "owner_sites" with ownerId | action "cleanup_preview", got none']));
  expect(issues('files', { action: 'save_doc', title: 'House rules', body: '# Rules', alwaysInclude: true, path: 'docs/house-rules.md' })).toBeNull();
  expect(issues('files', { action: 'save_doc', body: '# Rules' })).not.toBeNull();
  expect(issues('files', { action: 'delete', paths: ['qa/a.png'] })).toBeNull();
  expect(issues('files', { action: 'delete', paths: [] })).toEqual(['paths: expected at least 1 items, got 0']);
  expect(issues('files', { action: 'delete', paths: Array.from({ length: 201 }, (_, i) => `qa/${i}.png`) })).toEqual(['paths: expected at most 200 items, got 201']);
  expect(issues('files', { action: 'cleanup', buckets: ['unlinkedScreenshots', 'archivedMilestoneFiles'] })).toBeNull();
  expect(issues('files', { action: 'cleanup', buckets: [] })).toEqual(['buckets: expected at least 1 items, got 0']);
  expect(issues('files', { action: 'cleanup', buckets: ['docs'] })).toEqual(['buckets[0]: expected one of unlinkedScreenshots, unlinkedUploads14d, unlinkedReportsDesigns, archivedMilestoneFiles, got "docs"']);
  expect(issues('files_read', { action: 'guide' })).not.toBeNull();
  expect(issues('files_read', { action: 'guide', name: 'unknown' })).toEqual(['name: expected one of testing, boundaries, performance, hygiene, got "unknown"']);
  expect(issues('files_read', { action: 'cleanup_preview' })).toBeNull();
  expect(issues('project', { action: 'set_setting', setting: 'file_retention_days', value: 'off' })).toBeNull();
  // every role reads the guides; a worker may also write docs; the clean-up (preview and card) is Lead's
  expect(roleSchema('files_read', { role: 'chat' }).properties?.action?.enum).toEqual(['list', 'read_doc', 'guide', 'owner_sites']);
  expect(roleSchema('files_read', { role: 'worker' }).properties?.action?.enum).toEqual(['list', 'read_doc', 'guide', 'owner_sites']);
  expect(roleSchema('files_read', { role: 'lead' }).properties?.action?.enum).toEqual(['list', 'read_doc', 'guide', 'owner_sites', 'cleanup_preview']);
  expect(roleSchema('files', { role: 'worker' }).properties?.action?.enum).toEqual(['save_doc']);
  expect(authorizeTool('files', { role: 'worker' })).toMatchObject({ ok: true });
});

test('workflow save holds a workflow\'s nested steps to their models (effort, speed) and limits', () => {
  const step = {
    step_name: 'build', step_type: 'agent', enabled: true, max_retries: 1, token_or_cost_cap: 2.5,
    models: [{ runner: 'claude', model: 'opus', effort: 'high', speed: 'fast' }, { runner: 'codex', model: 'gpt' }],
  };
  const workflow = { slug: 'quick', title: 'Quick', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', steps: [step] };
  const save = (given: unknown) => issues('workflow', { action: 'save', workflow: given });
  expect(issues('workflow', { action: 'save', workflow, projectScoped: true })).toBeNull();
  expect(issues('workflow', { action: 'reset', slug: 'feature' })).toBeNull();
  expect(save({ ...workflow, steps: [{ ...step, timeout_ms: null }] })).toBeNull();
  expect(save({ ...workflow, steps: [] })).toEqual(['workflow.steps: expected at least 1 items, got 0']);
  for (const effort of ['default', 'xhigh', 'max']) {
    expect(save({ ...workflow, steps: [{ ...step, models: [{ runner: 'claude', model: 'opus', effort }] }] }), effort).toBeNull();
  }
  expect(save({ ...workflow, steps: [{ ...step, models: [{ runner: 'claude', model: 'opus', effort: 'ultra' }] }] })).toEqual(['workflow.steps[0].models[0].effort: expected one of default, low, medium, high, xhigh, max, got "ultra"']);
  expect(save({ ...workflow, steps: [{ ...step, timeout_ms: '10m' }] })).toEqual(['workflow.steps[0].timeout_ms: expected integer or null, got string']);
  expect(save({ ...workflow, steps: [{ ...step, step_type: undefined }] })).toEqual(['workflow.steps[0].step_type: missing']);
  expect(save({ ...workflow, steps: [{ ...step, role: 'Coder' }] })).toEqual(['workflow.steps[0].role: unknown field']);
});

test('workflow save_trigger takes an event kind or a cron, a name and a cooldown held to their least lengths; trigger_runs holds its limit to 1 to 20; every trigger action needs its id', () => {
  const save = { action: 'save_trigger', slug: 'research', objective: 'Why?' };
  expect(issues('workflow', { ...save, eventKind: 'release_shipped', name: 'Ship notes', cooldownMs: 0, enabled: false })).toBeNull();
  expect(issues('workflow', { ...save, cron: '0 6 * * *', name: '' })).toBeNull();
  expect(issues('workflow', { ...save, eventKind: 'slice_done' })).toEqual(['eventKind: expected one of baseline_failed, preview_unhealthy, release_shipped, got "slice_done"']);
  expect(issues('workflow', { ...save, cron: '', cooldownMs: -1 })).toEqual(['cron: expected at least 1 characters, got 0', 'cooldownMs: expected 0 or more, got -1']);
  expect(issues('workflow', { action: 'trigger_runs', triggerId: 't-1', limit: 20 })).toBeNull();
  expect(issues('workflow', { action: 'trigger_runs', triggerId: 't-1', limit: 21 })).toEqual(['limit: expected 20 or less, got 21']);
  for (const action of ['remove_trigger', 'toggle_trigger', 'test_trigger', 'trigger_runs', 'mark_trigger_read']) expect(issues('workflow', { action })?.join(), action).toContain('triggerId');
});

test('reminder is lazy-loaded for lead and chat, non-open-world, and validates set, list, cancel and clear_sent', () => {
  expect(authorizeTool('reminder', { role: 'lead' }).ok).toBe(true);
  expect(authorizeTool('reminder', { role: 'chat' }).ok).toBe(true);
  expect(authorizeTool('reminder', { role: 'worker' }).ok).toBe(false);
  expect(alwaysLoads('reminder', { role: 'lead' })).toBe(false);
  expect(alwaysLoads('reminder', { role: 'chat' })).toBe(false);
  expect(TOOL_REGISTRY.reminder?.annotations.openWorldHint).toBe(false);

  expect(issues('reminder', { action: 'set', note: 'Check deploy', afterSeconds: 300 })).toBeNull();
  expect(issues('reminder', { action: 'set', note: 'Check deploy', at: '2026-12-21T15:00:00Z' })).toBeNull();
  expect(issues('reminder', { action: 'set', note: 'Daily check', cron: '0 9 * * *' })).toBeNull();
  expect(issues('reminder', { action: 'set', afterSeconds: 60 })?.[0]).toContain('action "set" with note');
  expect(issues('reminder', { action: 'set', note: 'Bad', afterSeconds: 0 })).toEqual(['afterSeconds: expected 1 or more, got 0']);
  expect(issues('reminder', { action: 'set', note: 'Bad', afterSeconds: 1.5 })).toEqual(['afterSeconds: expected integer, got number']);
  expect(issues('reminder', { action: 'set', note: '', cron: '' })).toEqual(['note: expected at least 1 characters, got 0', 'cron: expected at least 1 characters, got 0']);
  expect(issues('reminder', { action: 'list' })).toBeNull();
  expect(issues('reminder', { action: 'list', includeFired: true })).toBeNull();
  expect(issues('reminder', { action: 'cancel', reminderId: 'rem-1' })).toBeNull();
  expect(issues('reminder', { action: 'clear_sent' })).toBeNull();
  expect(issues('reminder', { action: 'cancel' })?.[0]).toContain('action "cancel" with reminderId');
  expect(mcpInstructions({ role: 'lead' })).toContain('`reminder`');
  expect(mcpInstructions({ role: 'chat' })).toContain('`reminder`');
});

test('a chat runs, stops and settles playbooks and reads them and its runs, while workflow editing, A/B tests and triggers are Lead\'s alone', () => {
  expect(roleSchema('workflow', { role: 'chat' }).properties?.action?.enum).toEqual(['run', 'stop', 'settle_gate']);
  expect(roleSchema('workflow', { role: 'lead' }).properties?.action?.enum).toEqual(actionsOf('workflow'));
  for (const name of ['workflow', 'ai_tools', 'worker_read']) {
    expect([authorizeTool(name, { role: 'chat' }).ok, authorizeTool(name, { role: 'worker' }).ok], name).toEqual([true, false]);
  }
});

test('workspace hand_off takes an optional review or quick mode', () => {
  const handOff = (mode?: string) => issues('workspace', { action: 'hand_off', sessionId: '00000000-0000-4000-8000-000000000001', mode });
  expect([handOff(), handOff('review'), handOff('quick')]).toEqual([null, null, null]);
  expect(handOff('force')?.join()).toContain('mode: expected one of review, quick');
});

test('workspace start launches a new prototype from a title and prompt, and only Lead is told how', () => {
  expect(issues('workspace', { action: 'start', title: 'Map', prompt: 'Try a map view' })).toBeNull();
  expect(mcpInstructions({ role: 'lead' })).toMatch(/`workspace` "start"[^]*title and starter prompt/);
  expect(mcpInstructions({ role: 'chat' })).toContain('In a prototype, edit files');
  expect(mcpInstructions({ role: 'chat' })).not.toContain('Never edit project files');
});

test('workflow run takes an optional one-off model held to the step model\'s fields', () => {
  expect(issues('workflow', { action: 'run', slug: 'r', objective: 'Go', model: { runner: 'codex', model: 'gpt-5', effort: 'high' } })).toBeNull();
  expect(issues('workflow', { action: 'run', slug: 'r', objective: 'Go', model: { runner: 'codex', model: 'gpt-5', effort: 'ultra' } })).toEqual(['model.effort: expected one of default, low, medium, high, xhigh, max, got "ultra"']);
});

test('workflow settle_gate needs the run and a yes or no, and may carry a note', () => {
  expect(issues('workflow', { action: 'settle_gate', runId: 'r-1', approve: true, note: 'Use option B' })).toBeNull();
  expect(issues('workflow', { action: 'settle_gate', runId: 'r-1' })?.[0]).toContain('approve');
  expect(issues('workflow', { action: 'settle_gate', approve: false })?.[0]).toContain('runId');
  expect(issues('workflow', { action: 'settle_gate', runId: 'r-1', approve: false, revise: true, note: 'Redo it' })).toBeNull();
});

test('workflow abtest_start takes a challenger model and 1 to 3 slices or a count, and abtest_apply one of its targets', () => {
  const start = { action: 'abtest_start', slug: 'feature', stepName: 'review', challenger: { runner: 'codex', model: 'gpt', effort: 'high' } };
  expect(issues('workflow', { ...start, sliceIds: ['s-1', 's-2', 's-3'] })).toBeNull();
  expect(issues('workflow', { ...start, sliceIds: ['s-1', 's-2', 's-3', 's-4'] })).toEqual(['sliceIds: expected at most 3 items, got 4']);
  expect(issues('workflow', { ...start, stepName: 'merge', count: 4 })).toEqual([
    'stepName: expected one of build, review, got "merge"', 'count: expected 3 or less, got 4',
  ]);
  expect(issues('workflow', { action: 'abtest_apply', runId: 'r-1', target: 'everywhere' })).toEqual(['target: expected one of project, global, keep, got "everywhere"']);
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

test('a refused call names the tool, lists every issue with a "did you mean" for near misses, then the fields the tool takes and which action needs what', () => {
  const refused = validateToolArgs('slice_run', { action: 'put_back', sliceid: 's-1', reson: 'Plan changed' }) ?? '';
  expect(refused.split('\n').slice(0, 4)).toEqual([
    'slice_run was called with invalid arguments:',
    '- sliceid: unknown field (did you mean "sliceId"?)',
    '- reson: unknown field (did you mean "reason"?)',
    '- arguments: expected exactly one of action "build" | action "quick" with intent | action "retry" | action "put_back" with sliceId, reason | action "stop" with sliceId '
      + '| action "revert" with sliceId | action "settle" with decision, got none',
  ]);
  expect(refused).toContain('\nslice_run takes these fields:\n  action (required): "build" | "quick" | "retry" | "put_back" | "stop" | "revert" | "settle"\n  sliceId: string\n');
  expect(refused).toContain('\nGive exactly one of: action "build" | action "quick" with intent | action "retry" | action "put_back" with sliceId, reason');
  expect(issues('slice_run', { action: 'put-back', sliceId: 's-1' })?.[0]).toBe('action: expected one of build, quick, retry, put_back, stop, revert, settle, got "put-back" (did you mean "put_back"?)');
  expect(issues('slice_run', { action: 'put_back', sliceId: 's-1', reason: 'Plan changed' })).toBeNull();
  expect(issues('project', { action: 'set_setting', setting: 'governorTestSlot', value: '2' })?.[0]).toMatch(/^setting: expected one of .*\(did you mean "governorTestSlots"\?\)$/);
  for (const setting of ['governorReservedCores', 'governorTestSlots', 'governorCoresPerTest', 'notifyEvents.leadReplied', 'notifyEvents.highApproval', 'check_command']) {
    expect(issues('project', { action: 'set_setting', setting, value: 'auto' }), setting).toBeNull();
  }
});

test('project checks reads, or replaces every check with at most 32 non-empty commands, and is Lead\'s alone', () => {
  expect(issues('project', { action: 'checks' })).toBeNull();
  expect(issues('project', { action: 'checks', checks: [{ cwd: 'game', command: 'npm run lint' }, { command: 'npm test' }] })).toBeNull();
  expect(issues('project', { action: 'checks', checks: [] })).toBeNull();
  expect(issues('project', { action: 'checks', checks: [{ cwd: 'game' }] })).toEqual(['checks[0].command: missing']);
  expect(issues('project', { action: 'checks', checks: [{ command: '' }] })).toEqual(['checks[0].command: expected at least 1 characters, got 0']);
  expect(issues('project', { action: 'checks', checks: Array.from({ length: 33 }, (_, i) => ({ command: `c${i}` })) })).toEqual(['checks: expected at most 32 items, got 33']);
  expect(TOOL_REGISTRY['project']?.rpc).toContain('pipeline.tests');
});

test('exactly-one-of rules, least lengths and least values are held, and the rule is listed with the fields taken', () => {
  expect(issues('workflow', {})).toEqual(['action: missing', 'arguments: expected exactly one of action "save" with workflow | action "reset" with slug | action "remove" with slug | action "run" with slug, objective | action "stop" with runId | action "settle_gate" with runId, approve | action "abtest_candidates" with slug, stepName | action "abtest_start" with slug, stepName, challenger | action "abtest_status" with runId | action "abtest_apply" with runId, target | action "list_triggers" | action "save_trigger" with slug, objective | action "remove_trigger" with triggerId | action "toggle_trigger" with triggerId, enabled | action "test_trigger" with triggerId | action "trigger_runs" with triggerId | action "mark_trigger_read" with triggerId, got none']);
  expect(validateToolArgs('workflow', {})).toContain('\nGive exactly one of: action "save" with workflow | action "reset" with slug | action "remove" with slug');
  expect(issues('ask_user', { questions: [{ question: 'Go?' }], question: 'Go?' })).toEqual(['arguments: expected exactly one of questions | question, got 2']);
  expect(issues('slice_run', { action: 'retry', sliceId: 's-1' })).toBeNull();
  expect(issues('roadmap', { action: 'milestone', milestoneId: 'm-1' })).toBeNull();
  expect([issues('milestone', { action: 'archive', milestoneId: 'm-1' }), issues('roadmap', { action: 'status', includeArchived: true })]).toEqual([null, null]);
  expect([issues('milestone', { action: 'archive', milestoneIds: ['m-1', 'm-2'] }), issues('milestone', { action: 'archive_shipped' }), issues('slice', { action: 'unarchive', sliceIds: ['s-1'] })]).toEqual([null, null, null]);
  expect(issues('milestone', { action: 'archive', milestoneIds: [] })).not.toBeNull();
  expect([issues('slice', { action: 'attach', sliceId: 's-1', path: 'designs/x.html', note: 'Use the header' }), issues('milestone', { action: 'detach', milestoneId: 'm-1', path: 'qa/x.png' })])
    .toEqual([null, null]);
  expect(issues('slice', { action: 'attach', sliceId: 's-1' })?.join()).toContain('action "attach" with sliceId, path');
  expect([issues('chat', { action: 'rename', chatId: 'c-1', title: 'Plans' }), issues('chat', { action: 'list', includeArchived: true }), issues('chat', { action: 'delete', chatIds: ['c-1'] })])
    .toEqual([null, null, null]);
  expect(issues('chat', { action: 'rename', chatIds: ['c-1'], title: 'Plans' })?.join()).toContain('action "rename" with chatId, title');
  expect(issues('roadmap', { action: 'slice', milestoneId: 'm-1' })).toEqual([
    'milestoneId: not a field of action "slice"',
    'arguments: expected exactly one of action "status" | action "slice" with sliceId | action "milestone" with milestoneId | action "releases", got none',
  ]);
  expect(issues('slice_run', { action: 'stop', sliceId: '' })).toEqual(['sliceId: expected at least 1 characters, got 0']);
  expect(issues('task_done', { task: 0 })).toEqual(['task: expected 1 or more, got 0']);
});

test('an action is refused a field only a sibling action takes, for a role\'s narrowed actions too', () => {
  expect(issues('slice_run', { action: 'stop', sliceId: 's-1', whenReady: true })).toEqual(['whenReady: not a field of action "stop"']);
  expect(issues('preview', { action: 'stop', target: 'main', service: 'web' })).toEqual(['target: not a field of action "stop"', 'service: not a field of action "stop"']);
  expect(validateToolArgs('preview', { action: 'exec', service: 'web', command: 'ls', config: { kind: 'console', name: 'n', command: 'c' } }, roleSchema('preview', { role: 'lead' })))
    .toContain('- config: not a field of action "exec"');
  expect(validateToolArgs('artifact', { action: 'write_report', title: 't', markdown: 'm', target: 'x' }, roleSchema('artifact', { role: 'worker' })))
    .toContain('- target: not a field of action "write_report"');
});

/** Every field of `schema`, nested ones included, by its path. */
const fieldsOf = (schema: JsonSchema, path = ''): [string, JsonSchema][] =>
  Object.entries(schema.properties ?? {}).flatMap(([key, field]) => {
    const at = `${path}${key}`;
    return [[at, field], ...fieldsOf(field, `${at}.`), ...(field.items ? fieldsOf(field.items, `${at}[].`) : [])] as [string, JsonSchema][];
  });

test('the GitHub tools take every action the screens offer, with the same bounds as their procedures', () => {
  for (const [name, args] of [
    ['external_read', { action: 'settings' }], ['external_read', { action: 'list', search: 'crash', filter: 'started', cursor: 'c', limit: 100 }],
    ['external_read', { action: 'inspect', remoteId: 'I_1' }], ['external_read', { action: 'links', sessionId: 's1' }],
    ['external', { action: 'set_settings', workSource: 'local', githubPrAlerts: true, githubIssueFilter: { state: 'all', label: 'bug' } }],
    ['external', { action: 'import', remoteId: 'I_1', requestId: 'r1', destination: 'worktree', includeOutsiderCommentIds: ['c1'] }],
    ['external', { action: 'unlink', linkId: 'l1' }],
    ['external', { action: 'react', requestId: 'r1', prNumber: 7, alertKind: 'github_conflict', fingerprint: 'f', reaction: 'quick' }],
  ] as const) expect(validateToolArgs(name, args), `${name} ${args.action}`).toBeNull();
  for (const [name, args] of [
    ['external_read', { action: 'list', limit: 101 }], ['external_read', { action: 'inspect' }], ['external_read', { action: 'import', remoteId: 'I_1' }],
    ['external', { action: 'set_settings', workSource: 'relay-local' }], ['external', { action: 'import', remoteId: 'I_1', requestId: 'r1', destination: 'elsewhere' }],
    ['external', { action: 'unlink' }], ['external', { action: 'react', requestId: 'r1', prNumber: 0, alertKind: 'github_ci', fingerprint: 'f', reaction: 'lead' }],
    ['external', { action: 'react', requestId: 'r1', prNumber: 7, alertKind: 'failed_run', fingerprint: 'f', reaction: 'lead' }],
  ] as const) expect(validateToolArgs(name, args), `${name} ${JSON.stringify(args)}`).not.toBeNull();
});

test('both Architecture tools mirror the System Architecture audit operations and require owner approval for settings and issue decisions', () => {
  const snapshot = 'a'.repeat(64);
  const id = 'b'.repeat(64);
  const fixRef = 'c'.repeat(40);
  expect(validateToolArgs('architecture_read', {})).toBeNull();
  expect(validateToolArgs('architecture_read', { op: 'map', snapshot, limit: 10 })).toBeNull();
  expect(validateToolArgs('architecture_read', { op: 'detail', snapshot, id })).toBeNull();
  expect(validateToolArgs('architecture_read', { op: 'map', snapshot, limit: 51 })).toContain('limit: expected 50 or less');
  expect(validateToolArgs('architecture', { action: 'configure', expectedRev: 0, enabled: true, afterMilestone: false })).toBeNull();
  expect(validateToolArgs('architecture', { action: 'run', expectedRev: 0 })).toBeNull();
  expect(validateToolArgs('architecture', { action: 'pause', runId: 'r1', expectedRev: 1 })).toBeNull();
  expect(validateToolArgs('architecture', { action: 'resume', runId: 'r1', expectedRev: 1 })).toBeNull();
  expect(validateToolArgs('architecture', { action: 'cancel', runId: 'r1', expectedRev: 1 })).toBeNull();
  expect(validateToolArgs('architecture', { action: 'ignore', id, expected: { rev: 1, snapshot, status: 'open' }, reason: 'Later', expiresOn: '2027-01-15' })).toBeNull();
  expect(validateToolArgs('architecture', { action: 'resolve', id, expected: { rev: 1, snapshot, status: 'open' }, reason: 'Fixed', fixRef })).toBeNull();
  expect(validateToolArgs('architecture', { action: 'reopen', id, expected: { rev: 2, snapshot, status: 'ignored' } })).toBeNull();
  expect(validateToolArgs('architecture', { action: 'scan' })).not.toBeNull();
  expect(authorizeTool('architecture', { role: 'chat' }).ok).toBe(false);
  expect(authorizeTool('architecture', { role: 'worker' }).ok).toBe(false);
});

test('every tool has a title and complete MCP hints, every parameter a description, and only tools reaching past Relay\'s records are open-world', () => {
  for (const [name, tool] of tools) {
    expect(tool.title.trim(), name).not.toBe('');
    expect(Object.keys(tool.annotations).sort(), name).toEqual(['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint']);
    expect(fieldsOf(tool.inputSchema).filter(([, field]) => !field.description?.trim()).map(([path]) => path), name).toEqual([]);
  }
  expect(tools.filter(([, tool]) => tool.annotations.openWorldHint).map(([name]) => name).sort()).toEqual(['artifact', 'command_run', 'external', 'external_read', 'integration', 'milestone', 'preview', 'release', 'subscription', 'tests_run']);
});

/** A valid input for each host procedure an engine may call. */
const HOST_CALLS = {
  'global.settings.get': {},
  'global.settings.set': { changes: { theme: 'pitch' } },
  'global.subscriptions.registry': {},
  'global.subscriptions.change': { op: 'remove', id: 'agy' },
  'global.subscriptions.probe': {},
  'global.subscriptions.signIn': { op: 'start', id: 'agy' },
  'global.workflows.list': {},
  'global.workflows.change': { op: 'remove', slug: 'quick' },
  'global.projects.remove': { projectId: 'p-a', deleteFiles: false },
  'global.server.status': {},
  'global.rules': { op: 'saveStandards', expectedRev: 0, rows: [{ do: 'Reuse', dont: 'Duplicate' }] },
  'global.host.access': { op: 'get' },
  'integrations.connections': { op: 'test', id: 'c1', image: 'acme/app' },
  'preview.configure': { config: { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev' }] }, startNew: false },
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
  for (const input of [
    { op: 'get' }, { op: 'set', content: '# Rules' }, { op: 'saveStandards', rows: [] },
    { op: 'saveStandards', expectedRev: -1, rows: [] }, { op: 'saveStandards', expectedRev: 0, rows: [], tokens: 0 },
  ]) expect(hostCall('global.rules', input)).toMatchObject({ ok: false });
  expect(validateToolArgs('project', { action: 'house_rules', scope: 'app' })).not.toBeNull();
  expect(serverToEngine.safeParse({ type: 'host.answer', callId: 1, answer: { name: 'global.rules', output: { rev: 0, rows: [], tokens: 0 } } })).toMatchObject({ ok: true });
  expect(serverToEngine.safeParse({ type: 'host.error', callId: 1, error: { code: 'invalid', message: 'no' } })).toMatchObject({ ok: true });
});

test('each role\'s MCP instructions fit 4,096 chars, open with a standalone first 512, and only the role\'s core tools load eagerly', () => {
  const core = {
    lead: ['ai_tools', 'ask_user', 'relay_health', 'roadmap', 'slice', 'slice_run', 'worker_read'],
    chat: ['ai_tools', 'ask_user', 'relay_health', 'roadmap', 'slice', 'slice_run', 'worker_read'],
    worker: ['artifact', 'task_done', 'verdict'],
  } as const;
  for (const role of ['lead', 'chat', 'worker'] as const) {
    const instructions = mcpInstructions({ role });
    expect(instructions.length, role).toBeLessThanOrEqual(4096);
    // Codex reads only the first 512: it is a whole paragraph, so no sentence is cut off there
    expect(instructions.split('\n\n')[0]!.length, role).toBeLessThanOrEqual(512);
    const given = tools.filter(([, tool]) => tool.audiences.includes(role)).map(([name]) => name);
    expect(given.filter((name) => alwaysLoads(name, { role })).sort(), role).toEqual(core[role]);
    // Never advertise a tool the role is refused: tool names are written in backticks, as "slice" or "project" are plain words too
    const named = [...instructions.matchAll(/`([a-z_]+)`/g)].map((match) => match[1] ?? '').filter((name) => name !== 'action');
    expect(named.filter((name) => !authorizeTool(name, { role }).ok), role).toEqual([]);
  }
  expect(mcpInstructions({ role: 'lead' }).slice(0, 512)).toMatch(/`roadmap`[^]*`ai_tools`[^]*`ask_user`[^]*`slice`[^]*`slice_run`/);
  expect(mcpInstructions({ role: 'worker' }).slice(0, 512)).toMatch(/`task_done`[^]*`verdict`[^]*`ask_user`[^]*`artifact`/);
  expect(ALWAYS_LOAD_META).toEqual({ 'antigravity/alwaysLoad': true, 'anthropic/alwaysLoad': true });
});

test('the planning guidance asks for parallel diamond deps and says what a milestone build queues', () => {
  for (const role of ['lead', 'chat'] as const) expect(mcpInstructions({ role }), role).toMatch(/for one small change[^]*save_batch[^]*A → \{B, C\} → D/);
  const described = (name: 'slice' | 'slice_run') => JSON.stringify(TOOL_SCHEMAS[name]);
  expect(described('slice')).toMatch(/A → \{B, C\} → D[^"]*never chain them by list order/);
  expect(described('slice_run')).toMatch(/queues all its unheld planned slices[^"]*only the project's ready slices/);
});

test('chat handover actions mirror chat.update\'s inputs, take no draft or bypass, and are Lead\'s alone', () => {
  const chatId = '00000000-0000-4000-8000-000000000001';
  const requestId = '00000000-0000-4000-8000-000000000002';
  const start = { action: 'handover_start', chatId, requestId, previousRequestId: null, draftRevision: 0 };
  expect([
    start, { ...start, previousRequestId: requestId }, { action: 'handover_status', chatId }, { action: 'handover_read', chatId },
    { action: 'handover_cancel', chatId, requestId }, { action: 'handover_suggestion', chatId, choice: 'not_now' },
  ].map((args) => issues('chat', args))).toEqual([null, null, null, null, null, null]);
  expect(issues('chat', { ...start, previousRequestId: undefined })?.join()).toContain('action "handover_start" with chatId, requestId, previousRequestId, draftRevision');
  expect([{ requestId: 'r-1' }, { previousRequestId: 'r-1' }, { draftRevision: -1 }, { draftRevision: 1.5 }].map((bad) => issues('chat', { ...start, ...bad })?.length))
    .toEqual([1, 1, 1, 1]);
  expect([{ text: 'draft' }, { force: true }].map((extra) => issues('chat', { ...start, ...extra })?.join())).toEqual([
    'text: not a field of action "handover_start"', 'force: unknown field',
  ]);
  expect(issues('chat', { action: 'handover_suggestion', chatId, choice: 'dismiss' })?.join()).toContain('choice: expected one of not_now');
  expect([authorizeTool('chat', { role: 'chat' }).ok, authorizeTool('chat', { role: 'worker' }).ok]).toEqual([false, false]);
});

test('chat_history takes a predecessor chat from Lead only; workers have no chat_history at all', () => {
  const args = { query: 'plan', previousSessionId: '00000000-0000-4000-8000-000000000001' };
  const check = (role: 'lead' | 'chat', given: object) => validateToolArgs('chat_history', given, roleSchema('chat_history', { role }));
  expect(check('lead', args)).toBeNull();
  expect(check('lead', { previousSessionId: 'other' })).toContain('previousSessionId: expected a lowercase UUID');
  expect(check('chat', args)).toContain('previousSessionId: unknown field');
  expect(authorizeTool('chat_history', { role: 'worker' }).ok).toBe(false);
});

test('Lead reads the Inbox through chat, and only the owner snoozes or dismisses what is in it', () => {
  expect(issues('chat', { action: 'inbox' })).toBeNull();
  expect(Object.keys(TOOL_REGISTRY).filter((name) => TOOL_REGISTRY[name]!.rpc.includes('global.inbox.triage'))).toEqual([]);
  expect(LEAD_PARITY_EXCEPTIONS.map((exception) => exception.rpc)).toContain('global.inbox.triage');
});
