// K7 Lead-to-UI parity, proved by calling: every Lead tool the registry maps to RPCs is run through the ToolServer as
// Lead runs it (an owner's card approved and run through `executeApproval`), and each mapped RPC must be seen reached on
// a real boundary: the host bridge (host calls and preview commands), the pipeline and chat procedures, or the
// project, knowledge and settings handlers. A mapping no call reaches is either named below, with its reason, or fails;
// one named below that a call does reach fails too, so both lists only ever shrink.
import { DEFAULT_WORKFLOW_TEMPLATES, RPC_CATALOG, TOOL_REGISTRY, type EngineToServer, type Workflow } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { sh, tempRepo } from '../git/fixture';
import type { Snapshots } from '../views/session';
import { assembleLeadTools } from './lead-tools';
import { HostBridge } from './preview';
import { ToolServer } from './server';

/** Every RPC reached on a boundary, in order, with what it was asked: a tool's are those added while it runs. */
const reached = vi.hoisted(() => [] as { name: string; input?: unknown }[]);
/** `handlers` with each procedure recording its name and input as it is called. */
const recorded = vi.hoisted(() => <T extends object>(handlers: T): T =>
  new Proxy(handlers, {
    get: (target, name, receiver) => {
      const handler: unknown = Reflect.get(target, name, receiver);
      if (typeof handler !== 'function') return handler;
      return (...args: unknown[]) => (reached.push({ name: String(name), input: args[0] }), (handler as (...a: unknown[]) => unknown)(...args));
    },
  }));
vi.mock('../views/project-handlers', async (original) => {
  const real = await original<typeof import('../views/project-handlers')>();
  return {
    ...real,
    projectHandlers: (...args: Parameters<typeof real.projectHandlers>) => recorded(real.projectHandlers(...args)),
    knowledgeHandlers: (...args: Parameters<typeof real.knowledgeHandlers>) => recorded(real.knowledgeHandlers(...args)),
  };
});
vi.mock('../views/settings-handlers', async (original) => {
  const real = await original<typeof import('../views/settings-handlers')>();
  return { ...real, settingsHandlers: (...args: Parameters<typeof real.settingsHandlers>) => recorded(real.settingsHandlers(...args)) };
});

/**
 * Mapped RPCs a tool does on purpose without calling: it reads what the host pushed, or works the engine's own
 * SQLite, files or git directly. Each such tool still proves below what it really answers or changes.
 */
const DIRECT_BY_DESIGN: Readonly<Record<string, readonly string[]>> = {
  ai_tools: ['global.subscriptions.list', 'global.workflows.list'], // the host's pushed snapshots
  agent_read: ['global.agents.list', 'global.agents.read'], // the host's pushed agents
  roadmap_status: ['roadmap.get'], // the plan read straight from project.db
  slice_save: ['roadmap.sliceFollowUp'], // RoadmapStore writes the slice itself
  chat_history: ['chat.transcript', 'chat.search'], // ChatReads and searchChat over project.db
  knowledge_status: ['knowledge.list', 'knowledge.proposals', 'knowledge.upkeep'], // the knowledge folder and proposals table
  topic_save: ['knowledge.save'], // writes the topic's pack.md
  topic_write: ['knowledge.save'], // writes one topic file
  topic_remove: ['knowledge.remove'], // removes the topic folder
  git_status: ['git.view', 'git.graph', 'git.show', 'git.preview', 'git.job', 'git.changes', 'git.fileHistory', 'release.pullRequests'], // git itself
  git_tidy: ['git.commit', 'git.remove'], // git and the project's copies
  tests_run: ['pipeline.baseline', 'pipeline.tests'], // runs the check and records it
  worker_read: ['pipeline.runs'], // the worker's own session transcript
  gate_resolve: ['pipeline.resolve'], // the coordinator's run plan in project.db
  project_setup: ['roadmap.setup'], // the set-up items over the settings procedures
};

/** Mapped RPCs no Lead tool call reaches yet, nor does on purpose: real parity gaps, each to be closed and removed. */
const KNOWN_PARITY_GAPS: Readonly<Record<string, readonly string[]>> = {
  roadmap_status: ['release.list'],
  roadmap_item: ['pipeline.runs'],
  chat_manage: ['chat.item', 'chat.changes', 'chat.queue', 'chat.compact', 'chat.retry', 'chat.edit'],
  project_setting_set: ['global.settings.get'],
  efficiency_report: ['efficiency.runMeasures'],
  relay_health: ['health.get', 'health.act', 'health.logs'],
  product_backup: ['preview.backup'], // calls global.projects.backups instead
  backup_restore: ['preview.backup'], // calls global.projects.backups instead
};

const M1 = '00000000-0000-4000-8000-0000000000a1';
const M2 = '00000000-0000-4000-8000-0000000000a2';
const [S1, S2] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
const LEAD = '00000000-0000-4000-8000-00000000000f';
const WORKER = '00000000-0000-4000-8000-00000000000e';
const DISPATCH = '00000000-0000-4000-8000-0000000000d1';
const CODER = { name: 'Coder', role: 'coder', instructions: 'Code.', readOnly: false, tools: [], knowledgePacks: [] };
const SLOT = { runner: 'claude', model: 'opus' } as const;
/** The project's effective Feature workflow as the host pushes it, its knowledge step given the model a refresh runs on. */
const FEATURE: Workflow = {
  id: 'feature', ...DEFAULT_WORKFLOW_TEMPLATES.feature,
  steps: DEFAULT_WORKFLOW_TEMPLATES.feature.steps.map((step) => (step.step_name === 'knowledge' ? { ...step, models: [SLOT] } : step)),
};
/** A whole workflow as Lead writes it: a step's role, adapter and idle limit left out when none, which `workflow_save` sends as null. */
const CUSTOM = {
  slug: 'custom', title: 'Custom', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only',
  steps: DEFAULT_WORKFLOW_TEMPLATES.docs.steps.map(({ step_name, step_type, role, adapter, enabled, models, max_retries, timeout_ms }) =>
    ({ step_name, step_type, ...(role === null ? {} : { role }), ...(adapter === null ? {} : { adapter }), enabled, models, max_retries, timeout_ms })),
};
const STATUS = { state: 'running', url: 'http://localhost:5173', pinned: false, adapter: 'web-compose', target: null, services: [{ name: 'web', state: 'running' }], targets: [] };

/** What the server answers a host call: just what the tools read of it. */
const HOST_OUTPUT: Readonly<Record<string, unknown>> = {
  'global.projects.backups': { backups: [{ id: 'b1', at: 0 }] },
  'global.workflows.list': { workflows: [{ workflow: { slug: 'custom', title: 'Custom', builtIn: false }, scope: 'global', overridden: false }] },
  'global.subscriptions.registry': { presets: [], registry: [], fetchedAt: null },
  'global.server.status': { version: '3.0.0', uptimeMs: 5, updateAvailable: null, diskFreeBytes: 1 },
};
/** What the pipeline and chat procedures answer, as the engine session would. */
const PROCEDURE_OUTPUT: Readonly<Record<string, unknown>> = {
  'pipeline.build': { queued: [] }, 'chat.list': { chats: [] }, 'chat.inbox': { needs: [{ id: `chat:${LEAD}`, sessionId: LEAD, sliceId: null, title: 'Lead', at: 1 }] },
};
/** A read of an RPC that also writes: it never counts as parity for a tool that changes something. */
const READS = new Set(['get', 'list']);

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((cleanup) => cleanup()));

/**
 * Every Lead tool assembled as `main.ts` assembles them, on a real project.db, repository and knowledge folder. The
 * server across the IPC hop answers each host call and preview command; the owner approves each card the moment it is
 * posted, as their click on its approve label would.
 */
function leadParity() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = openProjectDatabase(join(root, 'project.db'), () => 1);
  cleanups.push(() => conn.db.close());
  conn.db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('${M1}', 'M1', 'Engine', 1, 1, 1), ('${M2}', 'M2', 'Empty', 2, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, slice_kind, workflow_slug, hold_kind, created_at, updated_at) VALUES
      ('${S1}', '${M1}', 'One', 1, 'docs', 'docs', 'failure', 1, 1), ('${S2}', '${M1}', 'Two', 2, 'docs', 'docs', NULL, 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1);
    UPDATE project_settings SET check_command = 'true' WHERE id = 1;`);
  const bridge: HostBridge = new HostBridge((message: EngineToServer) => {
    if (message.type === 'host.call') {
      reached.push({ name: message.call.name, input: message.call.input });
      const output = HOST_OUTPUT[message.call.name] ?? { ok: true };
      queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output } as never }));
    } else if (message.type === 'preview.command') {
      reached.push({ name: `preview.${message.command.tool}` }); // a preview tool's command, not an RPC's input
      const output = message.command.tool === 'status' ? STATUS : message.command.tool === 'logs' ? { lines: [] } : { ok: true };
      queueMicrotask(() => bridge.receive({ type: 'preview.answer', callId: message.callId, answer: { tool: message.command.tool, output } as never }));
    }
  });
  let ordinal = 0;
  const approve = (sessionId: string, update: Readonly<Record<string, unknown>>): boolean => {
    if (update.sessionUpdate !== 'question') return true;
    const [approveLabel] = update.options as { label: string }[];
    const card = JSON.stringify({ ...update, state: 'answered', answer: approveLabel?.label });
    ordinal += 1; // a key apart; the item is numbered next in the chat, as the turn's records number it
    conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES (?1, ?2, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'question', ?3, 42, 42)`)
      .run(sessionId, `question:${ordinal}`, card);
    return true;
  };
  const snapshots: Snapshots = { workflows: { workflows: [FEATURE], catalog: [] }, agents: [CODER], quota: { subscriptions: [] }, config: null };
  const knowledge = { dir: join(root, 'knowledge'), repoDir: repo };
  const assembled = assembleLeadTools({
    conn, blobs: new BlobStore(join(root, 'blobs')), knowledge, recordsDir: join(root, 'records'), post: approve, snapshots: () => snapshots,
    now: () => 42, bridge, projectId: 'p1',
    procedures: { answer: (name, input) => (reached.push({ name, input }), Promise.resolve((PROCEDURE_OUTPUT[name] ?? { ok: true }) as never)) },
    worktrees: { createBuild: () => Promise.reject(new Error('no copies here')), remove: () => Promise.resolve() },
    spawn: () => {
      throw new Error('no runners here');
    },
    tools: { get server(): ToolServer { return server; }, url: '', mcpCommand: [] }, onMail: () => undefined,
  });
  const server = new ToolServer(assembled.handlers);
  const token = server.grant({ role: 'lead', readOnly: false, sessionId: LEAD, dispatchId: null });
  const call = async (tool: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const outcome = await server.call(token, tool, args);
    if (!outcome.ok) throw new Error(`${tool} ${JSON.stringify(args)}: ${outcome.error}`);
    return outcome.value;
  };
  return { conn, repo, knowledgeDir: knowledge.dir, call, executeApproval: () => assembled.executeApproval(LEAD) };
}

type Parity = ReturnType<typeof leadParity>;
/** What a gate and a worker of Lead's are known by, made before the tools run. */
interface Made { readonly gateId: string }
interface Plan {
  /** The calls that reach each mapped RPC, run in turn. */
  readonly calls: (made: Made) => readonly Readonly<Record<string, unknown>>[];
  /** For a tool working directly: what it really answered or changed, given each call's answer. */
  readonly proves?: (answers: readonly unknown[], parity: Parity, made: Made) => void | Promise<void>;
}

const one = (args: Readonly<Record<string, unknown>> = {}) => () => [args];
const count = (parity: Parity, sql: string, ...params: string[]): number => (parity.conn.prepare(sql).get(...params) as { n: number }).n;

/** Every mapped Lead tool, run in this order (topics are made before they are read and removed last). */
const PLAN: Readonly<Record<string, Plan>> = {
  topic_save: { calls: one({ title: 'Parity' }), proves: (_, p) => expect(existsSync(join(p.knowledgeDir, 'parity', 'pack.md'))).toBe(true) },
  topic_write: {
    calls: one({ topic: 'parity', file: 'rules.md', text: '# Rules' }),
    proves: (_, p) => expect(readFileSync(join(p.knowledgeDir, 'parity', 'rules.md'), 'utf8')).toBe('# Rules'),
  },
  knowledge_get: { calls: one({ pack: 'parity' }) },
  knowledge_status: {
    calls: () => [{}, { refresh: 'all' }],
    proves: ([status, refresh]) => expect([(status as { topics: { topic: string; standing: string }[] }).topics.map((t) => [t.topic, t.standing]), (refresh as { refresh: unknown }).refresh])
      .toEqual([[['parity', 'unverified']], { packs: ['parity'], models: [SLOT] }]),
  },
  topic_remove: { calls: one({ topics: ['parity'] }), proves: (_, p) => expect(existsSync(join(p.knowledgeDir, 'parity'))).toBe(false) },
  milestone_remove: { calls: one({ milestoneId: M2 }), proves: (_, p) => expect(count(p, 'SELECT count(*) AS n FROM milestones WHERE id = ?', M2)).toBe(0) },
  chat_history: { calls: () => [{}, { query: 'milestone' }], proves: ([transcript]) => expect(JSON.stringify(transcript)).toContain('Remove milestone') },
  roadmap_status: { calls: one(), proves: ([plan]) => expect((plan as { milestones: { code: string }[] }).milestones.map((m) => m.code)).toEqual(['M1']) },
  roadmap_item: { calls: one({ target: 'slice', sliceId: S1 }) },
  slice_save: {
    calls: one({ title: 'Follow-up', plan: 'Do it.', milestoneId: M1 }),
    proves: (_, p) => expect(count(p, "SELECT count(*) AS n FROM slices WHERE title = 'Follow-up' AND milestone_id = ?", M1)).toBe(1),
  },
  slice_remove: { calls: one({ sliceId: S2 }) },
  slice_build: { calls: one({ sliceId: S1 }) },
  try_again: { calls: one({ sliceId: S1 }) },
  slice_mark: { calls: one({ sliceId: S1, as: 'not_done', reason: 'Wrong plan' }) },
  slice_stop: { calls: one({ sliceId: S1 }) },
  slice_revert: { calls: one({ sliceId: S1 }) },
  failure_settle: { calls: one({ action: 'switch', sliceId: S1 }) },
  release_go: { calls: one({ milestoneId: M1 }) },
  tests_run: { calls: one(), proves: ([run]) => expect((run as { results: { passed: boolean }[] }).results.map((r) => r.passed)).toEqual([true]) },
  project_setup: {
    calls: () => [{ do: 'list' }, { do: 'fix', id: 'rules', value: '- Be plain' }, { do: 'hide', id: 'release' }],
    proves: (answers) => {
      const items = (answers.at(-1) as { items: { id: string; done: boolean; state: string | null }[] }).items;
      expect(['check', 'rules', 'release'].map((id) => items.find((item) => item.id === id))).toMatchObject([{ done: true }, { done: true }, { state: 'hidden' }]);
    },
  },
  house_rules: {
    calls: () => [{ scope: 'project' }, { scope: 'project', note: 'Keep it small' }],
    proves: (answers, p) => expect([answers, count(p, "SELECT count(*) AS n FROM project_settings WHERE house_rules = ?", '- Be plain\n- Keep it small\n')])
      .toEqual([[{ scope: 'project', content: '- Be plain' }, { scope: 'project', content: '- Be plain\n- Keep it small\n' }], 1]),
  },
  release_recipe_save: { calls: one({ how: 'tag' }) },
  project_setting_set: { calls: () => [{ setting: 'notify', value: 'on' }, { setting: 'release_by_itself', value: 'on' }] },
  product_run: { calls: () => [{ do: 'status' }, { do: 'stop' }] },
  product_services: { calls: () => [{ do: 'log', name: 'web' }, { do: 'restart', name: 'web' }] },
  preview_status: { calls: one() },
  preview_logs: { calls: one() },
  product_backup: { calls: one({ do: 'list' }) },
  backup_restore: { calls: one({ backup: 'b1' }) },
  run_recipe_save: { calls: one({ start: 'npm start' }) },
  ai_tools: { calls: () => [{}, { include: ['presets', 'registry'] }], proves: ([tools]) => expect((tools as { workflows: unknown }).workflows).toEqual([FEATURE]) },
  agent_read: {
    calls: () => [{}, { name: 'Coder' }],
    proves: ([all, coder]) => expect([(all as { agents: { name: string }[] }).agents.map((a) => a.name), coder]).toEqual([['Coder'], CODER]),
  },
  agent_save: { calls: one({ name: 'Coder', instructions: 'Code well.' }) },
  agent_remove: { calls: one({ agents: ['Coder'] }) },
  agent_reset: { calls: one({ name: 'Coder' }) },
  workflow_save: { calls: () => [{ workflow: CUSTOM }, { reset: 'feature' }] },
  workflow_remove: { calls: one({ slug: 'custom' }) },
  subscription_change: { calls: () => [{ do: 'remove', id: 'claude' }, { do: 'sign_in', id: 'claude' }] },
  subscription_probe: { calls: one() },
  project_remove: { calls: one({ work: 'later', data: 'keep' }) },
  git_status: { calls: one(), proves: ([git]) => expect(git).toMatchObject({ branch: 'main', hasCommit: true, stashes: [expect.stringMatching(/^stash@\{0\}/)] }) },
  git_tidy: { calls: one({ do: 'drop_stash', stash: 'stash@{0}' }), proves: (_, p) => expect(sh(p.repo, 'stash', 'list')).toBe('') },
  relay_health: { calls: one() },
  efficiency_report: { calls: one() },
  worker_read: { calls: one({ dispatchId: DISPATCH }), proves: ([worker]) => expect(worker).toMatchObject({ dispatchId: DISPATCH, state: 'running' }) },
  gate_resolve: {
    calls: ({ gateId }) => [{ gateId, resolution: 'Yes' }],
    // the resolution is kept in the run's plan: a second answer to the same gate is refused
    proves: async (_, p, { gateId }) => expect(p.call('gate_resolve', { gateId, resolution: 'No' })).rejects.toThrow('already resolved'),
  },
  chat_manage: {
    calls: () => [
      { do: 'list' }, { do: 'read', chats: [LEAD] }, { do: 'stop', chats: [LEAD] }, { do: 'tell', chats: [LEAD], text: 'Hi' },
      { do: 'resume', chats: [LEAD] }, { do: 'title', chats: [LEAD], text: 'Plan' },
    ],
  },
  needs_dismiss: { calls: one({ chat: LEAD }), proves: ([dismissed]) => expect(dismissed).toEqual({ dismissed: 1 }) },
};

/** A run of Lead's with a gate raised on its task, and a worker of Lead's still running in it. */
async function made(parity: Parity): Promise<Made> {
  const { runId } = (await parity.call('run_create', { objective: 'Parity' })) as { runId: string };
  const { taskId } = (await parity.call('task_create', { runId, title: 'Look', spec: 'Look around.' })) as { taskId: string };
  const { gateId } = (await parity.call('gate_create', { taskId, question: 'Go?', options: ['Yes', 'No'] })) as { gateId: string };
  parity.conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, created_at, updated_at, last_heartbeat_at)
      VALUES ('${DISPATCH}', '${runId}', 'task', 'agent', 'coder', 1, 'claude', 'opus', NULL, 'running', 1, 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, parent_session_id, state, created_at, updated_at)
      VALUES ('${WORKER}', 'Coder', 'claude', 'opus', '${DISPATCH}', '${LEAD}', 'open', 1, 1);`);
  // a stash for git_status to list and git_tidy to drop
  writeFileSync(join(parity.repo, 'shared.txt'), 'changed\n');
  execFileSync('git', ['stash', '--quiet'], { cwd: parity.repo });
  return { gateId };
}

const pairs = (map: Readonly<Record<string, readonly string[]>>): string[] => Object.entries(map).flatMap(([tool, rpcs]) => rpcs.map((rpc) => `${tool} → ${rpc}`));

/** Runs every planned call (approving each card) and its proof; answers the RPCs each tool was seen reaching. */
async function runPlan(parity: Parity, gate: Made): Promise<Map<string, Set<string>>> {
  const seen = new Map<string, Set<string>>();
  for (const [tool, plan] of Object.entries(PLAN)) {
    const answers: unknown[] = [];
    const from = reached.length;
    for (const args of plan.calls(gate)) {
      answers.push(await parity.call(tool, args));
      // an owner's card only asks: the owner's approval runs it, once
      if (TOOL_REGISTRY[tool]?.approval !== 'owner') continue;
      const ran = (await parity.executeApproval()).note;
      expect([ran.includes(`- ${tool}: `), ran.includes('failed')]).toEqual([true, false]);
    }
    const calls = reached.slice(from);
    // every RPC is asked what its catalog takes; a read of one that also writes does not count for a tool that changes
    for (const call of calls) if ('input' in call && Object.hasOwn(RPC_CATALOG, call.name)) RPC_CATALOG[call.name as keyof typeof RPC_CATALOG].input.parse(call.input);
    const changes = TOOL_REGISTRY[tool]?.annotations.readOnlyHint === false;
    seen.set(tool, new Set(calls.filter(({ input }) => !changes || !READS.has(String((input as { op?: unknown } | undefined)?.op))).map(({ name }) => name)));
    await plan.proves?.(answers, parity, gate);
  }
  return seen;
}

test('every mapped Lead tool, run as Lead runs it, reaches each RPC it maps on a real boundary, or is named direct by design or a known gap', async () => {
  const mapped = Object.entries(TOOL_REGISTRY).filter(([, tool]) => tool.audiences.includes('lead') && tool.rpc.length > 0).map(([name]) => name);
  expect(Object.keys(PLAN).sort()).toEqual([...mapped].sort());
  const parity = leadParity();
  const seen = await runPlan(parity, await made(parity));

  const listed = new Set([...pairs(DIRECT_BY_DESIGN), ...pairs(KNOWN_PARITY_GAPS)]);
  const mappedPairs = mapped.flatMap((tool) => (TOOL_REGISTRY[tool]?.rpc ?? []).map((rpc) => ({ pair: `${tool} → ${rpc}`, hit: seen.get(tool)?.has(rpc) === true })));
  expect({
    unreached: mappedPairs.filter(({ pair, hit }) => !hit && !listed.has(pair)).map(({ pair }) => pair),
    reachedButListed: mappedPairs.filter(({ pair, hit }) => hit && listed.has(pair)).map(({ pair }) => pair),
    namedButNotMapped: [...listed].filter((pair) => !mappedPairs.some((each) => each.pair === pair)),
    directWithoutProof: Object.keys(DIRECT_BY_DESIGN).filter((tool) => PLAN[tool]?.proves === undefined),
  }).toEqual({ unreached: [], reachedButListed: [], namedButNotMapped: [], directWithoutProof: [] });
});
