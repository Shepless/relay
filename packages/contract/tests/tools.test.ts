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
  serverToClient,
  HOLD_CODES,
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
import * as ownerLabels from '../src/owner-labels';
import { modelLabel, ownerLabel, plainLabel, projectDisplayName } from '../src/owner-labels';
import { describeProblem, problem, ProblemError, splitDetails, withDetails } from '../src/owner-problems';
import { actionSchema, actionsOf } from '../src/tool-schemas';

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

  test('look-only tools take no changing action, roles are denied by default, and removals need the owner\'s click', () => {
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
    {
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
    }
  });

  test('action tools use every field, and a chat or worker is held to its own actions', () => {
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
    {
      const actions = (name: string, role: 'lead' | 'chat' | 'worker') => roleSchema(name, { role }).properties?.action?.enum;
      expect(actions('workflow', 'chat')).toEqual(['run', 'stop', 'settle_gate']);
      expect(actions('workflow', 'lead')).toEqual(actionsOf('workflow'));
      expect(actions('files', 'worker')).toEqual(['save_doc']);
      expect(actions('files_read', 'chat')).not.toContain('cleanup_preview');
      expect(actions('preview', 'worker')).toEqual(['exec']);
      for (const name of ['workflow', 'ai_tools', 'worker_read', 'reminder']) {
        expect([authorizeTool(name, { role: 'chat' }).ok, authorizeTool(name, { role: 'worker' }).ok], name).toEqual([true, false]);
      }
      for (const name of ['chat', 'architecture']) expect([authorizeTool(name, { role: 'chat' }).ok, authorizeTool(name, { role: 'worker' }).ok], name).toEqual([false, false]);
      expect(validateToolArgs('chat_history', { query: 'x', previousSessionId: '00000000-0000-4000-8000-000000000001' }, roleSchema('chat_history', { role: 'chat' }))).toContain('previousSessionId: unknown field');
    }
  });

  test('a refused call lists unknown fields, near misses, bounds and the exactly-one-of rule, at any depth', () => {
    const refused = validateToolArgs('slice_run', { action: 'put_back', sliceid: 's-1' }) ?? '';
    expect(refused).toContain('- sliceid: unknown field (did you mean "sliceId"?)');
    expect(refused).toContain('\nGive exactly one of: action "build" | action "quick" with intent');
    expect(issues('slice_run', { action: 'put_back', sliceId: 's-1', reason: 'Plan changed' })).toBeNull();
    expect(issues('slice_run', { action: 'stop', sliceId: '' })).toEqual(['sliceId: expected at least 1 characters, got 0']);
    expect(issues('slice_run', { action: 'stop', sliceId: 's-1', whenReady: true })).toEqual(['whenReady: not a field of action "stop"']);
    expect(issues('ask_user', { questions: [{ question: 'Go?' }], question: 'Go?' })).toEqual(['arguments: expected exactly one of questions | question, got 2']);
    expect(issues('files', { action: 'delete', paths: Array.from({ length: 201 }, (_, i) => `qa/${i}.png`) })).toEqual(['paths: expected at most 200 items, got 201']);
    expect(issues('project', { action: 'checks', checks: [{ command: '' }] })).toEqual(['checks[0].command: expected at least 1 characters, got 0']);
    const step = { step_name: 'build', step_type: 'agent', enabled: true, max_retries: 1, models: [{ runner: 'claude', model: 'opus', effort: 'ultra' }] };
    const workflow = { slug: 'quick', title: 'Quick', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', steps: [step] };
    expect(issues('workflow', { action: 'save', workflow })).toEqual(['workflow.steps[0].models[0].effort: expected one of default, low, medium, high, xhigh, max, got "ultra"']);
    {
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
    }
  });

  /** Every field of `schema`, nested ones included, by its path. */
  const fieldsOf = (schema: JsonSchema, path = ''): [string, JsonSchema][] =>
    Object.entries(schema.properties ?? {}).flatMap(([key, field]) => {
      const at = `${path}${key}`;
      return [[at, field], ...fieldsOf(field, `${at}.`), ...(field.items ? fieldsOf(field.items, `${at}[].`) : [])] as [string, JsonSchema][];
    });

  test('every tool has an audience, a title, MCP hints and described fields, and only outward-reaching ones are open-world', () => {
    for (const [name, tool] of tools) {
      expect(tool.audiences.length, name).toBeGreaterThan(0);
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
    expect(ALWAYS_LOAD_META).toEqual({ 'antigravity/alwaysLoad': true, 'anthropic/alwaysLoad': true });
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

  test('every hold, problem and audit reason has a valid surface in plain copy, and unknown codes are refused', () => {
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
    {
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
    }
    {
      for (const hold of HOLD_CODES) expect(Object.hasOwn(SURFACES, `hold.${hold}`), hold).toBe(true);
      for (const reason of PROBLEM_REASONS) {
        const code: SurfaceCode = problemToSurfaceCode(reason);
        expect(Object.hasOwn(SURFACES, code), `${reason} -> ${code}`).toBe(true);
        if (AUDIT_REASONS.includes(reason as (typeof AUDIT_REASONS)[number])) expect(code).toBe(`audit.${reason}`);
      }
      expect(surfaceRefSchema.safeParse({ code: 'hold.not_real' }).ok).toBe(false);
      expect(surfaceRefSchema.safeParse({ code: 'hold.stopped', extra: true }).ok).toBe(false);
    }
  });

  test('states that depend on a cause offer the matching recovery, and stopped work offers none', () => {
    for (const { ref, tone, kinds } of VARIANTS) {
      const name = JSON.stringify(ref);
      const rendered = renderSurface(ref);
      const primary: readonly SurfaceAction[] = rendered.actions.filter((action) => action.primary);
      expect(rendered.tone, name).toBe(tone);
      expect(rendered.actions.map((action) => action.kind), name).toEqual(kinds);
      expect(primary.map((action) => action.kind), name).toEqual([kinds[0]]);
      for (const text of surfaceCopyFields(ref)) expect(text, `${name}: ${text}`).not.toMatch(BANNED_JARGON);
    }
    expect(renderSurface({ code: 'hold.stopped' }).actions).toEqual([]);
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
});

describe('owner-wording', () => {
  test('stored keys are shown as plain names, and problems keep raw text in details only', () => {
    // every exported *_LABELS map, found by name so a new one is scanned without being listed here
    const labels = Object.entries(ownerLabels).filter(([name]) => name.endsWith('_LABELS')).flatMap(([, map]) => Object.values(map as Record<string, string>));
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) expect(label).not.toMatch(/[a-z]+_[a-z]+/);
    expect([plainLabel('tests_failed'), plainLabel(''), ownerLabel('aiTool', 'toString'), modelLabel('claude/claude-haiku-4-5@low')])
      .toEqual(['Tests failed', 'Unknown', 'To string', 'Haiku 4.5']);
    expect([projectDisplayName('', '/code/shop-api/'), projectDisplayName('', 'C:\\code\\shop')]).toEqual(['shop-api', 'shop']);
    for (const reason of PROBLEM_REASONS) expect(describeProblem(reason).details).toBeUndefined();
    const clash = describeProblem('step_failed_repeatedly', { step: 'Resolve conflict', attempts: 3 }, 'ENOENT /home/x');
    expect(clash.details).toBe('ENOENT /home/x');
    expect(`${clash.title}${clash.body}${clash.nextStep}`).not.toContain('ENOENT');
    expect(splitDetails(withDetails('It failed', 'exit 1\nboom'))).toEqual({ sentence: 'It failed', details: 'exit 1\nboom' });
    const thrown = problem('file_exists', { file: 'notes.md' }, 'raw');
    expect(thrown).toBeInstanceOf(ProblemError);
    const reply = (error: object) => serverToClient.safeParse({ type: 'rpc.error', callId: 1, error }).ok;
    expect([reply({ code: 'failed', message: 'x' }), reply({ code: 'failed', message: 'x', ...thrown.payload }), reply({ code: 'failed', message: 'x', reason: 'made_up' })]).toEqual([true, true, false]);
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

  test('MCP and OAuth addresses refuse metadata, link-local, unspecified and insecure hosts', () => {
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
    {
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
    }
    {
      for (const ip of ['169.254.169.254', 'FE80::1', 'febf::1', '0.0.0.0', '::', '0:0:0:0:0:0:0:0', 'fd00:ec2::254', 'fd00:ec2:0:0:0:0:0:254', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:0.0.0.0', 'not-an-ip', '1::2::3']) {
        expect(mcpIpProblem(ip, { allowLoopback: true }), ip).not.toBeNull();
      }
      for (const ip of ['127.0.0.1', '127.9.9.9', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) {
        expect(mcpIpProblem(ip, { allowLoopback: false }), ip).not.toBeNull();
        expect(mcpIpProblem(ip, { allowLoopback: true }), ip).toBeNull();
      }
      for (const ip of ['93.184.216.34', '10.0.0.5', '192.168.1.2', 'fd00::1', '2606:4700::1111', 'fec0::1']) expect(mcpIpProblem(ip, { allowLoopback: false }), ip).toBeNull();
    }
  });

  test('scope, auth and test state decide which sessions a server attaches to', () => {
    const kinds: readonly McpSessionKind[] = ['lead', 'chat', 'playbook', 'delivery'];
    const table: Record<McpRoleScope, readonly boolean[]> = { lead_and_playbooks: [true, false, true, false], all_agents: [true, true, true, true] };
    for (const scope of MCP_ROLE_SCOPES) expect(kinds.map((kind) => mcpAttachesTo(scope, kind))).toEqual(table[scope]);
    const cases: readonly [Partial<McpServer>, ReturnType<typeof mcpCardStatus>, boolean][] = [
      [{ authMode: 'oauth', oauth: null }, 'auth_required', false],
      [{ authMode: 'oauth', oauth: oauth('auth_required'), status: 'connected' }, 'auth_required', false],
      [{ authMode: 'oauth', oauth: oauth('connected'), status: 'connected' }, 'connected', true],
      [{ authMode: 'headers', status: 'error' }, 'error', false],
      [{ authMode: 'none', status: 'untested' }, 'untested', true],
    ];
    for (const [over, status, attachable] of cases) {
      expect(mcpCardStatus(server(over)), JSON.stringify(over)).toBe(status);
      expect(mcpAttachable(server(over))).toBe(attachable);
    }
    expect([MCP_TOOL_WARN_THRESHOLD - 1, MCP_TOOL_WARN_THRESHOLD].map((toolCount) => mcpIsLarge(server({ toolCount })))).toEqual([false, true]);
    expect(MCP_AUTH_MODES.map((authMode) => mcpServerSchema.safeParse(server({ authMode })).ok)).not.toContain(false);
    expect(mcpServerSchema.safeParse({ ...server(), authMode: 'basic' }).ok).toBe(false);
    expect(resolvedMcpServer.safeParse({ transport: 'stdio', id: 'm1', slug: 'docs', command: '', args: [], env: [] }).ok).toBe(false);
    {
      expect(mcpSlugOf('Sentry (local)')).toBe('sentry-local');
      expect(mcpNameProblem('relayer')).toBeNull();
      for (const bad of ['', '!!!', 'relay', 'Relay-Tools', 'relay worker', 'x'.repeat(MCP_LIMITS.name + 1)]) expect(mcpNameProblem(bad), bad).not.toBeNull();
    }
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

  test('the contract package has no runtime dependencies, and incomplete adapters do not compile', () => {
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
    {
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
    }
  });

  // `agentCapabilities.mcpCapabilities` as claude-agent-acp 0.117.1, codex-acp 0.16.0 and agy 1.5.30 answered `initialize`.
  const MCP_INIT = {
    claude: { agentCapabilities: { mcpCapabilities: { http: true, sse: true, acp: true } } },
    codex: { agentCapabilities: { mcpCapabilities: { http: true, sse: false, acp: false } } },
    agy: { agentCapabilities: { mcpCapabilities: { http: true }, mcp_capabilities: { http: true } } },
  } as const;

  test('ACP entries are built from what each runner said it takes, never a reserved name or a secret in a skip reason', () => {
    expect(parseAcpMcpCapabilities(MCP_INIT.claude)).toEqual({ http: true, sse: true });
    expect(parseAcpMcpCapabilities(MCP_INIT.agy)).toEqual({ http: true, sse: false });
    expect(parseAcpMcpCapabilities({ agentCapabilities: { mcp_capabilities: { http: true, sse: true } } })).toEqual({ http: true, sse: true });
    expect(parseAcpMcpCapabilities({ agentCapabilities: { mcpCapabilities: { http: 'yes' } } })).toEqual({ http: false, sse: false });
    const headers = [{ name: 'X-Key', value: 'secret-value' }];
    const stdio = { transport: 'stdio', id: '1', slug: 'files', command: 'npx', args: [], env: [] } as const;
    const http = { transport: 'http', id: '2', slug: 'docs', url: 'https://x/mcp', headers } as const;
    const sse = { transport: 'sse', id: '3', slug: 'legacy', url: 'https://x/sse', headers } as const;
    const codex = acpMcpEntries([stdio, http, sse, { ...stdio, id: '4', slug: 'relay-x' }], parseAcpMcpCapabilities(MCP_INIT.codex));
    expect(codex.entries).toEqual([{ name: 'files', command: 'npx', args: [], env: [] }, { type: 'http', name: 'docs', url: 'https://x/mcp', headers }]);
    expect(codex.skipped.map((entry) => entry.slug)).toEqual(['legacy', 'relay-x']);
    expect(JSON.stringify(codex.skipped)).not.toContain('secret-value');
  });
});
