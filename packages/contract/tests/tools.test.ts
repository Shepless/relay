import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  acpMcpEntries,
  ADAPTER_CAPABILITIES,
  ALWAYS_LOAD_META,
  alwaysLoads,
  AUDIT_REASONS,
  authorizeTool,
  encodeSurfaceDetails,
  engineToServer,
  HOLD_CODES,
  isLoopbackUrl,
  type JsonSchema,
  LEAD_PARITY_EXCEPTIONS,
  MCP_AUTH_MODES,
  MCP_LIMITS,
  MCP_ROLE_SCOPES,
  MCP_TOOL_WARN_THRESHOLD,
  mcpAttachable,
  mcpAttachesTo,
  mcpCardStatus,
  mcpInstructions,
  mcpIpProblem,
  mcpIsLarge,
  mcpNameProblem,
  type McpRoleScope,
  type McpServer,
  mcpServerSchema,
  type McpSessionKind,
  mcpSlugOf,
  mcpUrlProblem,
  oauthUrlProblem,
  parseAcpMcpCapabilities,
  parseSurfaceDetails,
  type PreviewAdapter,
  PROBLEM_REASONS,
  problemToSurfaceCode,
  type RenderedSurface,
  renderedSurfaceSchema,
  renderSurface,
  resolvedMcpServer,
  type ResolvedMcpServer,
  roleSchema,
  RPC_CATALOG,
  type RunnerDialect,
  serverToEngine,
  SURFACE_ACTION_KINDS,
  SURFACE_CODES,
  SURFACE_TONES,
  type SurfaceAction,
  type SurfaceActionKind,
  type SurfaceCode,
  type SurfaceRef,
  surfaceRefSchema,
  SURFACES,
  type SurfaceTone,
  TOOL_REGISTRY,
  type ToolSession,
  validateToolArgs,
} from '../src/index';
import { actionSchema, actionsOf, TOOL_SCHEMAS } from '../src/tool-schemas';

describe('tools', () => {
  /** The tools that only look: every other tool sends, saves, starts, stops or removes something. */
  const LOOK_ONLY = ['ai_tools', 'architecture_read', 'chat_history', 'efficiency_report', 'external_read', 'files_read', 'git_status', 'preview_read', 'roadmap', 'worker_read'];

  /** What only puts a card to the owner, whose click (never the agent's call) does it: a whole tool, or one action of a tool. */
  const OWNER_CARDS = [
    'architecture configure', 'architecture resume',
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

  test('both Architecture tools mirror the System Architecture audit operations and refuse the retired ones', () => {
    expect(validateToolArgs('architecture_read', {})).toBeNull();
    expect(validateToolArgs('architecture_read', { op: 'findings', limit: 10 })).toBeNull();
    expect(validateToolArgs('architecture_read', { op: 'findings', limit: 51 })).toContain('limit: expected 50 or less');
    expect(validateToolArgs('architecture_read', { op: 'map' })).not.toBeNull();
    expect(validateToolArgs('architecture', { action: 'configure', expectedRev: 0, enabled: true, afterMilestone: false })).toBeNull();
    expect(validateToolArgs('architecture', { action: 'run', expectedRev: 0 })).toBeNull();
    expect(validateToolArgs('architecture', { action: 'pause', runId: 'r1', expectedRev: 1 })).toBeNull();
    expect(validateToolArgs('architecture', { action: 'resume', runId: 'r1', expectedRev: 1 })).toBeNull();
    expect(validateToolArgs('architecture', { action: 'cancel', runId: 'r1', expectedRev: 1 })).toBeNull();
    expect(validateToolArgs('architecture', { action: 'ignore_finding', findingId: 'F-1', reason: 'Later', expiresOn: '2027-01-15' })).toBeNull();
    for (const action of ['ignore', 'resolve', 'reopen']) expect(validateToolArgs('architecture', { action }), action).not.toBeNull();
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
});

describe('tool-schemas', () => {
  test('ai_tools.usageDays takes only the windows global.usage.summary answers', () => {
    for (const usageDays of [7, 30, 90]) expect(validateToolArgs('ai_tools', { include: ['usage'], usageDays }), String(usageDays)).toBeNull();
    for (const usageDays of [14, 45]) expect(validateToolArgs('ai_tools', { include: ['usage'], usageDays }), String(usageDays)).not.toBeNull();
  });

  test('planning, question, report and command tools ask for plain owner words and keep technical detail in tasks', () => {
    const field = (tool: keyof typeof TOOL_SCHEMAS, name: string, of: JsonSchema = TOOL_SCHEMAS[tool].inputSchema): string => of.properties?.[name]?.description ?? '';
    const batch = TOOL_SCHEMAS.slice.inputSchema.properties?.['slices']?.items;
    const owner = [field('milestone', 'title'), field('milestone', 'purpose'), field('slice', 'title'), field('slice', 'title', batch),
      field('ask_user', 'question'), field('ask_user', 'question', TOOL_SCHEMAS.ask_user.inputSchema.properties?.['questions']?.items), field('artifact', 'title'), field('command_run', 'summary')];
    for (const description of owner) expect(description).toMatch(/plain everyday English for the owner, with no file paths or code identifiers/);
    for (const plan of [field('slice', 'plan'), field('slice', 'plan', batch), TOOL_SCHEMAS.slice.description]) {
      expect(plan).toMatch(/exact file paths[^]*only under "## Tasks"/);
    }
    expect(field('artifact', 'markdown')).toMatch(/plain everyday English[^]*exact paths, code and evidence in the details/);
    expect(field('command_run', 'command')).toBe('The exact command.');
  });
});

describe('owner-surface', () => {
  const BANNED_JARGON = new RegExp([
    /\b(worktrees?|reprobe[sd]?|reprobing|baselines?|cut|saved models|committed work|subsystem owners?|relay-docker|human gate|escalations?)\b/.source,
    /\b(lease|leases|dispatch|dispatched|engine)\b/.source,
    /\b(ENOENT|EACCES)\b|\bRELAY_[A-Z0-9_]+|\$\./.source,
    /[a-z]+_[a-z]+|[a-z]\.[a-z]+\(/.source,
    /(?:^|[\s"'`(])\/(?:Users|home|var|tmp|etc|opt|srv|root|usr|bin|proc|dev)(?:\/|$)/.source,
    /(?:^|[\s"'`(])\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+|[A-Za-z]:\\/.source,
    /\b[0-9a-f]{40,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|[0-9a-f]{8}-/.source,
    /\bundefined\b|\bnull\b|\[object|[\r\n]/.source,
  ].join('|'), 'i');

  const SAMPLE_PARAMS = {
    step: 'Build',
    branch: 'main',
    version: 'v1.4.0',
    playbook: 'Release check',
    trigger: 'Nightly audit',
    model: 'Gemini 2.5 Pro',
    fallback: 'Sonnet 4.5',
    time: '3:00 PM',
    checked: 3,
    total: 8,
    attempts: 3,
    workflow: 'Default',
    file: 'notes.md',
    folder: 'docs',
    tool: 'Codex',
    waited: '5 minutes',
    host: 'remote-box',
    service: 'web',
    port: 3000,
    cause: 'Connection refused',
    image: 'app:latest',
    code: 1,
    registry: 'ghcr.io',
    images: 'app, worker',
    stepType: 'review',
    title: 'Fix login',
    cheaper: '$0.05',
    current: '$0.40',
    stopped: 2,
    used: 8,
    allowed: 4,
  };

  /** Each state whose wording and buttons depend on its cause, with the tone and buttons the signed-off table gives it. */
  const VARIANTS: readonly { readonly ref: SurfaceRef; readonly tone: SurfaceTone; readonly kinds: readonly SurfaceActionKind[] }[] = [
    { ref: { code: 'hold.owner_requested' }, tone: 'info', kinds: ['approve', 'run_again'] },
    { ref: { code: 'hold.owner_requested', params: { failed: 0 } }, tone: 'info', kinds: ['approve', 'run_again'] },
    { ref: { code: 'hold.owner_requested', params: { failed: 2 } }, tone: 'info', kinds: ['approve', 'run_again', 'ask_lead'] },
    { ref: { code: 'playbook.failed' }, tone: 'destructive', kinds: ['ask_lead', 'run_again'] },
    { ref: { code: 'playbook.failed', params: { cause: 'auth' } }, tone: 'destructive', kinds: ['open_subscriptions', 'run_again'] },
    { ref: { code: 'playbook.failed', params: { cause: 'routing' } }, tone: 'destructive', kinds: ['open_subscriptions', 'edit_workflow', 'run_again'] },
    { ref: { code: 'chat.turn_failed' }, tone: 'destructive', kinds: ['retry'] },
    { ref: { code: 'chat.turn_failed', params: { cause: 'auth' } }, tone: 'destructive', kinds: ['open_subscriptions'] },
  ];

  function surfaceCopyFields(ref: SurfaceRef): string[] {
    const rendered: RenderedSurface = renderSurface(ref);
    return [
      rendered.badge,
      rendered.title,
      rendered.body,
      ...(rendered.nextStep === undefined ? [] : [rendered.nextStep]),
      ...rendered.actions.map((action) => action.label),
    ];
  }

  test('every surface code renders a valid closed shape with plain copy and no banned jargon', () => {
    expect(SURFACE_CODES.length).toBeGreaterThanOrEqual(HOLD_CODES.length + PROBLEM_REASONS.length);

    for (const code of SURFACE_CODES) {
      const bare = renderSurface({ code });
      const filled = renderSurface({ code, params: SAMPLE_PARAMS, highlights: ['FAIL a.test.ts'], detail: 'ENOENT /Users/dev/app' });

      expect(renderedSurfaceSchema.safeParse(bare).ok, code).toBe(true);
      expect(renderedSurfaceSchema.safeParse(filled).ok, code).toBe(true);
      expect(surfaceRefSchema.safeParse({ code, params: SAMPLE_PARAMS }).ok, code).toBe(true);
      expect(SURFACE_TONES).toContain(bare.tone);
      expect(bare.highlights).toEqual([]);
      expect(bare.details).toBeNull();
      expect(filled.highlights).toEqual(['FAIL a.test.ts']);
      expect(filled.details).toBe('ENOENT /Users/dev/app');

      for (const action of filled.actions) {
        expect(SURFACE_ACTION_KINDS).toContain(action.kind);
        expect(action.label.trim().length).toBeGreaterThan(0);
      }

      for (const text of [...surfaceCopyFields({ code }), ...surfaceCopyFields({ code, params: SAMPLE_PARAMS })]) {
        expect(text, `${code}: ${text}`).not.toMatch(BANNED_JARGON);
      }
    }
  });

  test('states that depend on a cause offer the matching recovery in plain copy', () => {
    for (const { ref, tone, kinds } of VARIANTS) {
      const name = JSON.stringify(ref);
      const rendered = renderSurface(ref);
      const primary: readonly SurfaceAction[] = rendered.actions.filter((action) => action.primary);
      expect(surfaceRefSchema.safeParse(ref).ok, name).toBe(true);
      expect(renderedSurfaceSchema.safeParse(rendered).ok, name).toBe(true);
      expect(rendered.tone, name).toBe(tone);
      expect(rendered.actions.map((action) => action.kind), name).toEqual(kinds);
      expect(primary.map((action) => action.kind), name).toEqual([kinds[0]]);
      expect(rendered.nextStep?.includes('Lead') ?? false, name).toBe(kinds.includes('ask_lead'));
      for (const text of surfaceCopyFields(ref)) expect(text, `${name}: ${text}`).not.toMatch(BANNED_JARGON);
    }
  });

  test('the wording guard rejects every banned internal term, slug, path, hash, UUID, and multiline wall', () => {
    const badSamples = [
      'Delete the worktree',
      'Please reprobe images',
      'Checks failed on baseline',
      'Ready to cut a release',
      'Pick from saved models',
      'Keep committed work safe',
      'Ask the subsystem owner',
      'Check relay-docker logs',
      'Stopped at human gate',
      'Escalation limit reached',
      'step_failed_repeatedly',
      'See /Users/alice/repo/file.ts',
      'See /home/alice/repo',
      'See C:\\repo\\file.ts',
      `Commit ${'a'.repeat(40)}`,
      'ID 0b0f9d5e-2c1a-4f6e-9a7b-1c2d3e4f5a6b',
      'Line one\nLine two',
    ];
    for (const sample of badSamples) {
      expect(sample, sample).toMatch(BANNED_JARGON);
    }
  });

  test('all hold codes, problem reasons, and audit reasons map canonically into the closed registry', () => {
    for (const hold of HOLD_CODES) {
      expect(Object.hasOwn(SURFACES, `hold.${hold}`), `hold.${hold}`).toBe(true);
    }
    for (const reason of PROBLEM_REASONS) {
      const code: SurfaceCode = problemToSurfaceCode(reason);
      expect(Object.hasOwn(SURFACES, code), `${reason} -> ${code}`).toBe(true);
      if (AUDIT_REASONS.includes(reason as (typeof AUDIT_REASONS)[number])) {
        expect(code).toBe(`audit.${reason}`);
      }
    }
  });

  test('audit isolation pause names the failing model, explains Claude support, and offers model change', () => {
    const rendered = renderSurface({ code: 'audit.isolation_unavailable', params: { model: 'Gemini 2.5 Pro' } });
    expect(rendered.tone).toBe('warning');
    expect(rendered.badge).toBe('Model not supported');
    expect(rendered.title).toBe('Gemini 2.5 Pro can’t run isolated reviews');
    expect(rendered.nextStep).toContain('Claude');
    expect(rendered.actions).toEqual([
      { kind: 'change_audit_model', label: 'Change model', primary: true },
      { kind: 'resume', label: 'Resume' },
    ]);
  });

  test('special action policies hold across holds, approvals, previews, and A/B tests', () => {
    expect(renderSurface({ code: 'hold.stopped' }).actions).toEqual([]);
    expect(renderSurface({ code: 'abtest.failed' }).actions.map((a) => a.label)).toEqual(['Dismiss']);
    expect(renderSurface({ code: 'release.probe_failed' }).actions).toEqual([
      { kind: 'retry', label: 'Check images again', primary: true },
      { kind: 'open_project_settings', label: 'Open Connections', target: 'connections' },
    ]);
    expect(renderSurface({ code: 'preview.config_error' }).actions.map((a) => a.kind)).toEqual([
      'configure_preview',
      'ask_lead',
      'open_logs',
    ]);
    expect(renderSurface({ code: 'audit.budget', params: { checked: 2, total: 5 } }).title).toBe('Checked 2 of 5 areas');
    expect(renderSurface({ code: 'audit.schedule_retired' }).actions).toEqual([
      { kind: 'dismiss', label: 'Dismiss', primary: true },
    ]);
  });

  test('encodeSurfaceDetails and parseSurfaceDetails preserve backward compatibility and highlights', () => {
    expect(encodeSurfaceDetails('Checks failed')).toBe('Checks failed');
    expect(parseSurfaceDetails('Checks failed')).toEqual({ sentence: 'Checks failed', highlights: [], details: null });

    const legacy = encodeSurfaceDetails('It failed', 'exit 1\nboom');
    expect(legacy).toBe('It failed\n\nTechnical details:\nexit 1\nboom');
    expect(parseSurfaceDetails(legacy)).toEqual({ sentence: 'It failed', highlights: [], details: 'exit 1\nboom' });

    const encoded = encodeSurfaceDetails(
      'Checks failed',
      'raw\n\nHighlights:\nnot a highlight',
      ['  FAIL src/a.test.ts  ', '', 'Expected 1\nto be 2'],
    );
    expect(parseSurfaceDetails(encoded)).toEqual({
      sentence: 'Checks failed',
      highlights: ['FAIL src/a.test.ts', 'Expected 1 to be 2'],
      details: 'raw\n\nHighlights:\nnot a highlight',
    });
  });

  test('surfaceRefSchema rejects unknown codes and unexpected keys', () => {
    expect(surfaceRefSchema.safeParse({ code: 'hold.not_real' }).ok).toBe(false);
    expect(surfaceRefSchema.safeParse({ code: 'hold.stopped', extra: true }).ok).toBe(false);
  });
});

describe('mcp', () => {
  const server = (over: Partial<McpServer> = {}): McpServer => ({
    id: 'm1', name: 'Docs', slug: 'docs', transport: 'http', url: 'https://x.test/mcp', httpKind: 'http', authMode: 'none', command: null, args: [], entries: [],
    oauth: null, defaultScope: MCP_ROLE_SCOPES[0], status: 'untested', toolCount: null, toolNames: [], lastTestedAt: null, lastError: null,
    usedByProjects: 0, createdAt: 1, updatedAt: 1, ...over,
  });
  const oauth = (status: 'connected' | 'auth_required' | 'error'): NonNullable<McpServer['oauth']> =>
    ({ status, clientId: null, clientRegistration: null, hasClientSecret: false, scope: null, expiresAt: null, lastError: null });

  test('slugs are lower-case dashes, and relay names are refused', () => {
    expect(mcpSlugOf('Context7 Docs')).toBe('context7-docs');
    expect(mcpSlugOf('Sentry (local)')).toBe('sentry-local');
    expect(mcpSlugOf(` ${'a'.repeat(31)}  b `)).toBe('a'.repeat(31));
    expect(mcpNameProblem('Context7 Docs')).toBeNull();
    for (const bad of ['', '  ', '!!!', 'relay', 'Relay-Tools', 'relay worker', 'x'.repeat(MCP_LIMITS.name + 1)]) expect(mcpNameProblem(bad), bad).not.toBeNull();
    expect(mcpNameProblem('relayer')).toBeNull();
  });

  test('MCP URLs: refused and accepted hosts', () => {
    const refused = [
      'file:///etc/passwd', 'ftp://example.com/x', 'https://user:pw@example.com/', 'https://example.com/#x', 'http://example.com/mcp', 'not a url',
      'http://169.254.169.254/latest', 'https://169.254.169.254/', 'https://[fe80::1]/', 'https://[::ffff:169.254.169.254]/', 'http://8.8.8.8/',
      'http://0.0.0.0/', 'http://[::]/', 'https://[fd00:ec2::254]/', 'http://[fd00:ec2:0:0:0:0:0:254]/', 'http://metadata.google.internal/', 'https://metadata.google.internal./', `https://x.test/${'a'.repeat(MCP_LIMITS.url)}`,
    ];
    for (const url of refused) expect(mcpUrlProblem(url), url).not.toBeNull();
    const accepted = [
      'https://mcp.linear.app/sse', 'http://localhost:3000/mcp', 'http://10.0.0.5/mcp', 'http://127.0.0.1/', 'http://[::1]:8/', 'http://172.20.1.1/', 'http://192.168.1.2/',
      'http://[fd00::1]/', 'http://mcp/', 'http://box.local/', 'http://svc.internal/',
    ];
    for (const url of accepted) expect(mcpUrlProblem(url), url).toBeNull();
    expect(mcpUrlProblem('http://172.32.0.1/')).not.toBeNull();
  });

  test('OAuth URLs are https, or http on loopback only for a loopback MCP server, without userinfo, fragment or metadata hosts', () => {
    expect(oauthUrlProblem('https://auth.example.com/token')).toBeNull();
    for (const url of ['http://example.com/x', 'http://10.0.0.5/x', 'https://u:p@example.com/', 'file:///x', 'nope']) expect(oauthUrlProblem(url), url).not.toBeNull();
    for (const url of ['http://localhost:9/x', 'http://127.0.0.1/x', 'http://[::1]/x', 'https://127.0.0.2/x', 'https://app.localhost/x']) {
      expect(oauthUrlProblem(url), url).not.toBeNull();
      expect(oauthUrlProblem(url, { allowLoopback: true }), url).toBeNull();
    }
    const refused = [
      'https://169.254.169.254/x', 'https://[fe80::1]/x', 'https://0.0.0.0/x', 'https://[::]/x', 'https://[fd00:ec2::254]/x', 'https://metadata.google.internal/x',
      'https://auth.example.com/x#frag', `https://auth.example.com/${'a'.repeat(MCP_LIMITS.url)}`,
    ];
    for (const url of refused) expect(oauthUrlProblem(url, { allowLoopback: true }), url).not.toBeNull();
  });

  test('mcpIpProblem blocks link-local, unspecified and metadata addresses in every spelling and loopback unless allowed', () => {
    for (const ip of ['169.254.169.254', 'FE80::1', 'febf::1', '0.0.0.0', '::', '0:0:0:0:0:0:0:0', 'fd00:ec2::254', 'fd00:ec2:0:0:0:0:0:254', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:0.0.0.0', 'not-an-ip', '1::2::3']) {
      expect(mcpIpProblem(ip, { allowLoopback: true }), ip).not.toBeNull();
    }
    for (const ip of ['127.0.0.1', '127.9.9.9', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) {
      expect(mcpIpProblem(ip, { allowLoopback: false }), ip).not.toBeNull();
      expect(mcpIpProblem(ip, { allowLoopback: true }), ip).toBeNull();
    }
    for (const ip of ['93.184.216.34', '10.0.0.5', '192.168.1.2', 'fd00::1', '2606:4700::1111', 'fec0::1']) expect(mcpIpProblem(ip, { allowLoopback: false }), ip).toBeNull();
  });

  test('isLoopbackUrl recognises loopback hosts only', () => {
    expect(['http://127.0.0.1:3/x', 'http://[::1]/', 'https://localhost/'].every(isLoopbackUrl)).toBe(true);
    expect(['https://example.com/', 'http://10.0.0.5/', 'nope'].some(isLoopbackUrl)).toBe(false);
  });

  test('mcpAttachesTo covers every scope and session kind', () => {
    const kinds: readonly McpSessionKind[] = ['lead', 'chat', 'playbook', 'delivery'];
    const table: Record<McpRoleScope, readonly boolean[]> = { lead_and_playbooks: [true, false, true, false], all_agents: [true, true, true, true] };
    for (const scope of MCP_ROLE_SCOPES) expect(kinds.map((kind) => mcpAttachesTo(scope, kind))).toEqual(table[scope]);
  });

  test('card status, size and attachability derive from auth and test state', () => {
    const cases: readonly [Partial<McpServer>, ReturnType<typeof mcpCardStatus>, boolean][] = [
      [{ authMode: 'oauth', oauth: null }, 'auth_required', false],
      [{ authMode: 'oauth', oauth: oauth('auth_required'), status: 'connected' }, 'auth_required', false],
      [{ authMode: 'oauth', oauth: oauth('error') }, 'error', false],
      [{ authMode: 'oauth', oauth: oauth('connected'), status: 'connected' }, 'connected', true],
      [{ authMode: 'headers', status: 'error' }, 'error', false],
      [{ authMode: 'none', status: 'untested' }, 'untested', true],
    ];
    for (const [over, status, attachable] of cases) {
      expect(mcpCardStatus(server(over)), JSON.stringify(over)).toBe(status);
      expect(mcpAttachable(server(over))).toBe(attachable);
    }
    expect(MCP_AUTH_MODES).toContain('oauth');
    expect(mcpIsLarge(server({ toolCount: MCP_TOOL_WARN_THRESHOLD - 1 }))).toBe(false);
    expect(mcpIsLarge(server({ toolCount: MCP_TOOL_WARN_THRESHOLD }))).toBe(true);
    expect(mcpIsLarge(server())).toBe(false);
  });

  test('schemas accept the public and resolved shapes and refuse others', () => {
    expect(mcpServerSchema.safeParse(server()).ok).toBe(true);
    expect(mcpServerSchema.safeParse({ ...server(), authMode: 'basic' }).ok).toBe(false);
    const sse: ResolvedMcpServer = { transport: 'sse', id: 'm1', slug: 'docs', url: 'https://x.test/sse', headers: [{ name: 'A', value: 'b' }] };
    expect(resolvedMcpServer.safeParse(sse).ok).toBe(true);
    expect(resolvedMcpServer.safeParse({ transport: 'stdio', id: 'm1', slug: 'docs', command: '', args: [], env: [] }).ok).toBe(false);
  });
});

describe('adapters', () => {
  const SRC = join(import.meta.dirname, '..', 'src');

  /** A runner that reports every count, Anthropic-style, and has a non-standard speed option. */
  const fullDialect = {
    providerKey: 'claude',
    telemetryQuality: 'full',
    preservesCache: true,
    extraConfig: ({ speed }) => (speed === undefined ? [] : [{ configId: 'fast_mode', value: speed === 'fast' ? 'on' : 'off' }]),
    normalizeUsage: (raw) => {
      const usage = raw as Record<string, number>;
      return {
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
        quality: 'full',
      };
    },
  } satisfies RunnerDialect;

  const stopped = { state: 'stopped', services: [] } as const;
  const running = { state: 'running', services: [{ name: 'web', state: 'running' }] } as const;

  const mockPreview = {
    kind: 'web-process',
    surface: ADAPTER_CAPABILITIES['web-process'].surface,
    capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities,
    start: async () => running,
    stop: async () => stopped,
    status: async () => running,
    logs: async (_projectId, { lines = 2 }) => ({ lines: ['ready', 'GET /'].slice(0, lines) }),
    refresh: async () => running,
    snapshot: async (projectId, { path = '/' }) => ({ url: path, snapshot: projectId }),
    exec: async (projectId, { command }) => ({ exitCode: 0, output: `${projectId}: ${command}` }),
  } satisfies PreviewAdapter;

  test('the RunnerDialect and PreviewAdapter contracts are complete: a missing member is a compile error', () => {
    // the contracts are complete: an adapter without one of their members is a compile error
    // @ts-expect-error a dialect must say whether it preserves the cache
    const noCacheFlag: RunnerDialect = { providerKey: 'agy', telemetryQuality: 'full', normalizeUsage: fullDialect.normalizeUsage };
    // @ts-expect-error a dialect must normalize usage
    const noUsage: RunnerDialect = { providerKey: 'acp', telemetryQuality: 'full', preservesCache: false };
    // @ts-expect-error a preview adapter must exec
    const noExec: PreviewAdapter = { ...mockPreview, exec: undefined };
    // @ts-expect-error a preview adapter registers only under a known kind
    const unknownKind: PreviewAdapter = { ...mockPreview, kind: 'android' };
    void [noCacheFlag, noUsage, noExec, unknownKind]; // referenced so the @ts-expect-error lines above are the assertions
  });

  test('the contract package declares no runtime dependencies and imports only its own modules', () => {
    const manifest = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as Record<string, unknown>;
    expect(['dependencies', 'peerDependencies', 'optionalDependencies'].filter((field) => field in manifest)).toEqual([]);

    const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
    // every module specifier: `from '…'` (across lines), side-effect `import '…'` and dynamic `import('…')`, either quote
    // (a keyword inside a path or string, as in `'/api/handover/import'`, is not one)
    const specifier = /(?<![\w$./'"])(?:from|import)\s*\(?\s*(['"])([^'"\s]+)\1/g;
    const foreign = sources.flatMap((file) => [...readFileSync(join(SRC, file), 'utf8').matchAll(specifier)]
      .map((match) => match[2] ?? '')
      .filter((module) => !/^\.{1,2}\//.test(module))
      .map((module) => `${file}: ${module}`));
    expect(sources).toEqual(expect.arrayContaining(['dialect.ts', 'preview.ts', 'subscriptions.ts', 'acp-options.ts']));
    expect(foreign).toEqual([]);
  });

  // `agentCapabilities.mcpCapabilities` as claude-agent-acp 0.117.1, codex-acp 0.16.0 and agy 1.5.30 answered `initialize`.
  const MCP_INIT = {
    claude: { agentCapabilities: { mcpCapabilities: { http: true, sse: true, acp: true } } },
    codex: { agentCapabilities: { mcpCapabilities: { http: true, sse: false, acp: false } } },
    agy: { agentCapabilities: { mcpCapabilities: { http: true }, mcp_capabilities: { http: true } } },
  } as const;

  test('MCP transports are read from what each runner said, defaulting to off', () => {
    expect(parseAcpMcpCapabilities(MCP_INIT.claude)).toEqual({ http: true, sse: true });
    expect(parseAcpMcpCapabilities(MCP_INIT.codex)).toEqual({ http: true, sse: false });
    expect(parseAcpMcpCapabilities(MCP_INIT.agy)).toEqual({ http: true, sse: false });
    expect(parseAcpMcpCapabilities({ agentCapabilities: { mcp_capabilities: { http: true, sse: true } } })).toEqual({ http: true, sse: true });
    expect(parseAcpMcpCapabilities({ agentCapabilities: { mcpCapabilities: { http: 'yes' } } })).toEqual({ http: false, sse: false });
    expect(parseAcpMcpCapabilities({ agentCapabilities: {} })).toEqual({ http: false, sse: false });
    expect(parseAcpMcpCapabilities('garbage')).toEqual({ http: false, sse: false });
  });

  test('acpMcpEntries builds the ACP wire shapes and skips what the runner cannot take', () => {
    const headers = [{ name: 'X-Key', value: 'k' }];
    const stdio = { transport: 'stdio', id: '1', slug: 'files', command: 'npx', args: ['-y', 'srv'], env: [{ name: 'T', value: 'v' }] } as const;
    const http = { transport: 'http', id: '2', slug: 'docs', url: 'https://x/mcp', headers } as const;
    const sse = { transport: 'sse', id: '3', slug: 'legacy', url: 'https://x/sse', headers } as const;
    const reserved = { ...stdio, id: '4', slug: 'relay-x' } as const;
    const all = [stdio, http, sse, reserved];

    expect(acpMcpEntries(all, parseAcpMcpCapabilities(MCP_INIT.claude))).toEqual({
      entries: [
        { name: 'files', command: 'npx', args: ['-y', 'srv'], env: [{ name: 'T', value: 'v' }] },
        { type: 'http', name: 'docs', url: 'https://x/mcp', headers },
        { type: 'sse', name: 'legacy', url: 'https://x/sse', headers },
      ],
      skipped: [{ slug: 'relay-x', reason: "the name 'relay' is reserved" }],
    });
    const codex = acpMcpEntries(all, parseAcpMcpCapabilities(MCP_INIT.codex));
    expect(codex.entries.map((entry) => (entry as { name: string }).name)).toEqual(['files', 'docs']);
    expect(codex.skipped.map((entry) => entry.slug)).toEqual(['legacy', 'relay-x']);
    expect(acpMcpEntries(all, parseAcpMcpCapabilities({})).entries).toEqual([expect.objectContaining({ name: 'files' })]);
    expect(acpMcpEntries([], { http: true, sse: true })).toEqual({ entries: [], skipped: [] });
    // a skip reason never carries a header or env value
    expect(JSON.stringify(codex.skipped)).not.toContain('"k"');
  });
});
