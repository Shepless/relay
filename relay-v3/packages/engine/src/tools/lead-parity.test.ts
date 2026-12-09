// K7 Lead-to-UI parity, proved by calling: every Lead tool the registry maps to RPCs is run through the ToolServer as
// Lead runs it (an owner's card approved and run through `executeApproval`), and each mapped RPC must be seen reached on
// a real boundary: the host bridge (host calls and preview commands), the pipeline and chat procedures, or the
// project, knowledge and settings handlers. A mapping no call reaches is either named below, with its reason, or fails;
// one named below that a call does reach fails too, so both lists only ever shrink. The same run then holds each RPC
// reached to its catalog input: every op/action branch and key field of it is sent by some Lead call, or is named in the
// field exceptions (the owner's by design) or field gaps (to close), under the same shrink-only rule.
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
import { verdictTool } from './verdict';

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
  topic_remove: ['knowledge.remove'], // removes the topic folder
  git_status: ['git.view', 'git.graph', 'git.show', 'git.preview', 'git.job', 'git.changes', 'git.fileHistory', 'release.pullRequests'], // git itself
  git_tidy: ['git.commit', 'git.remove'], // git and the project's copies
  tests_run: ['pipeline.baseline', 'pipeline.tests'], // runs the check and records it
  worker_read: ['pipeline.runs'], // the worker's own session transcript
  project_setup: ['roadmap.setup'], // the set-up items over the settings procedures
};

/**
 * Branches and fields of RPCs Lead's tools reach (`rpc#op=branch.field`, as `surface` names them) that no Lead call
 * sends, each with why: what only the owner's window can do, what a Lead tool does another way, and what the plan
 * below does not call. Like the lists above, it only ever shrinks: a key some call does send fails here.
 */
const FIELD_EXCEPTIONS: Readonly<Record<string, string>> = {
  'pipeline.resolve#of=gate': 'An owner gate waits on the owner\'s own approval: Lead approving it would void the gate. Lead settles failures (failure_settle).',
  'pipeline.resolve#of=gate.sliceId': 'The owner\'s gate approval, above.',
  'pipeline.resolve#of=gate.approve': 'The owner\'s gate approval, above.',
  'pipeline.resolve#of=gate.note': 'The owner\'s gate approval, above.',
  'chat.send#kind=answer': 'Answers to a question card are the owner\'s: an agent never answers for them.',
  'chat.send#kind=answer.sessionId': 'The owner\'s answers, above.',
  'chat.send#kind=answer.answers': 'The owner\'s answers, above.',
  'chat.send#kind=message.attachments': 'Attachments are files uploaded from the owner\'s browser; agents name files by path.',
  'chat.send#kind=steer.attachments': 'Attachments are files uploaded from the owner\'s browser; agents name files by path.',
  'global.subscriptions.change#op=add.launch': 'A launch command, args and env run a program on the owner\'s host: only the owner sets one.',
  'global.subscriptions.change#op=edit.launch': 'A launch command, args and env run a program on the owner\'s host: only the owner sets one.',
  'global.workflows.change#op=reset.projectId': 'A project override is reset by removing it: workflow_remove with projectScoped, which the owner approves.',
  'chat.list#folder': 'The chat rail\'s own folder filter: chat_manage list answers every chat.',
  'chat.list#before': 'The chat rail\'s lazy paging: chat_manage list answers every chat.',
  'chat.list#limit': 'The chat rail\'s lazy paging: chat_manage list answers every chat.',
  'chat.transcript#before': 'The chat window\'s lazy scroll: chat_manage read answers the latest page, chat_history searches the rest.',
  'chat.transcript#after': 'The chat window\'s lazy scroll: chat_manage read answers the latest page, chat_history searches the rest.',
  'chat.transcript#around': 'The chat window\'s jump to a search hit: chat_history searches transcripts itself.',
  'chat.transcript#limit': 'The chat window\'s lazy scroll: chat_manage read answers the latest page, chat_history searches the rest.',
  'roadmap.item#target=milestone': 'roadmap_item reads a milestone straight from project.db, with its slices and decisions besides its plan.',
  'roadmap.item#target=milestone.milestoneId': 'roadmap_item reads a milestone straight from project.db, above.',
  'pipeline.slice#before': 'The slice panel\'s lazy scroll of its events: roadmap_item reads the newest window.',
  'pipeline.slice#limit': 'The slice panel\'s lazy scroll of its events: roadmap_item reads the newest window.',
};

/** Branches and fields the owner's window sends and no Lead tool can yet: real field-level parity gaps, each to be closed and removed. */
const FIELD_GAPS: Readonly<Record<string, string>> = {
  'pipeline.retry#target=land': 'Retrying a run\'s landing on main.',
  'pipeline.retry#target=land.runId': 'Retrying a run\'s landing on main.',
  'pipeline.stop#target=run': 'Stopping a whole run by its id (slice_stop stops a slice, worker_stop one worker).',
  'pipeline.stop#target=run.runId': 'Stopping a whole run by its id.',
  'pipeline.stop#target=run.actor': 'Stopping a whole run by its id.',
  'preview.control#action=start.adapter': 'product_run starts with the adapter last used; the window can pick another.',
  'preview.control#action=restart.adapter': 'product_run restarts with the adapter last used; the window can pick another.',
  'release.decide#note': 'release_go\'s card carries no note for the release.',
  'release.settings#op=get': 'Reading the project\'s release settings (release_by_itself, merge_pull_requests).',
  'global.subscriptions.registry#refresh': 'ai_tools reads the cached presets and registry; the window can refetch them.',
  'chat.list#includeDone': 'chat_manage list leaves out chats marked done.',
  'chat.end#how=close': 'Closing a chat.',
  'chat.end#how=close.sessionId': 'Closing a chat.',
  'chat.end#how=delete': 'Deleting chats.',
  'chat.end#how=delete.sessionIds': 'Deleting chats.',
};

/** Mapped RPCs no Lead tool call reaches yet, nor does on purpose: real parity gaps, each to be closed and removed. */
const KNOWN_PARITY_GAPS: Readonly<Record<string, readonly string[]>> = {
  roadmap_status: ['release.list'],
  roadmap_item: ['pipeline.runs'],
  efficiency_report: ['efficiency.runMeasures', 'efficiency.stepRankings'], // efficiency.report reads the rankings itself
  relay_health: ['health.get', 'health.act', 'health.logs'],
  product_backup: ['preview.backup'], // calls global.projects.backups instead
  backup_restore: ['preview.backup'], // calls global.projects.backups instead
};

/**
 * Mappings M6/16f retires: `topic_write`, merged into `topic_save`. It is not run here, so removing it from the registry
 * needs no change below; once removed, its entry here maps nothing and is deleted.
 */
const RETIRING: Readonly<Record<string, readonly string[]>> = {
  topic_write: ['knowledge.save'],
};
const retiring = (tool: string, rpc: string): boolean => RETIRING[tool]?.includes(rpc) === true;

const M1 = '00000000-0000-4000-8000-0000000000a1';
const M2 = '00000000-0000-4000-8000-0000000000a2';
const [S1, S2] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
const LEAD = '00000000-0000-4000-8000-00000000000f';
const WORKER = '00000000-0000-4000-8000-00000000000e';
const DISPATCH = '00000000-0000-4000-8000-0000000000d1';
const CODER = { name: 'Coder', role: 'coder', instructions: 'Code.', tools: [], knowledgePacks: [], custom: false };
const HELPER = { ...CODER, name: 'Helper', role: 'helper', custom: true };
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
const STATUS = {
  state: 'running', url: 'http://localhost:5173', pinned: false, adapter: 'web-compose', target: null, services: [{ name: 'web', state: 'running' }],
  targets: [{ branch: 'main', path: '/project' }],
};

/** What the server answers a host call: just what the tools read of it. */
const HOST_OUTPUT: Readonly<Record<string, unknown>> = {
  'global.projects.backups': { backups: [{ id: 'b1', at: 0 }] },
  'global.workflows.list': { workflows: ['global', 'project'].map((scope) => ({ workflow: { slug: 'custom', title: 'Custom', builtIn: false }, scope, overridden: false })) },
  'global.subscriptions.registry': { presets: [], registry: [], fetchedAt: null },
  'global.server.status': { version: '3.0.0', uptimeMs: 5, updateAvailable: null, diskFreeBytes: 1 },
  'global.settings.get': { settings: { theme: 'midnight', governorTestSlots: null } },
};
/** What the pipeline and chat procedures answer, as the engine session would. */
const PROCEDURE_OUTPUT: Readonly<Record<string, unknown>> = {
  'pipeline.build': { queued: [] }, 'pipeline.revert': { sliceId: S1 }, 'chat.list': { chats: [] }, 'chat.inbox': { needs: [{ id: `chat:${LEAD}`, sessionId: LEAD, sliceId: null, title: 'Lead', at: 1 }] },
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
    INSERT INTO slices (id, milestone_id, title, position, slice_kind, workflow_slug, hold_code, hold_message, hold_since, created_at, updated_at) VALUES
      ('${S1}', '${M1}', 'One', 1, 'docs', 'docs', 'escalation_exhausted', 'The build step failed', 1, 1, 1),
      ('${S2}', '${M1}', 'Two', 2, 'docs', 'docs', NULL, NULL, NULL, 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1);
    UPDATE project_settings SET check_command = 'true' WHERE id = 1;`);
  const bridge: HostBridge = new HostBridge((message: EngineToServer) => {
    if (message.type === 'host.call') {
      reached.push({ name: message.call.name, input: message.call.input });
      const output = HOST_OUTPUT[message.call.name] ?? { ok: true };
      queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output } as never }));
    } else if (message.type === 'preview.command') {
      reached.push({ name: `preview.${message.command.tool}`, input: message.command.input }); // status, logs and control take their RPC's input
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
  const snapshots: Snapshots = { workflows: { workflows: [FEATURE], catalog: [] }, agents: [CODER, HELPER], quota: { subscriptions: [] }, config: null };
  const knowledge = { dir: join(root, 'knowledge'), repoDir: repo };
  const blobs = new BlobStore(join(root, 'blobs'));
  const assembled = assembleLeadTools({
    conn, blobs, knowledge, recordsDir: join(root, 'records'), post: approve, snapshots: () => snapshots,
    now: () => 42, bridge, projectId: 'p1',
    procedures: { answer: (name, input) => (reached.push({ name, input }), Promise.resolve((PROCEDURE_OUTPUT[name] ?? { ok: true }) as never)) },
    worktrees: { createBuild: () => Promise.reject(new Error('no copies here')), remove: () => Promise.resolve(), removeForRun: (runId) => (removed.push(runId), Promise.resolve()) },
    spawn: () => {
      throw new Error('no runners here');
    },
    tools: { get server(): ToolServer { return server; }, url: '', mcpCommand: [] }, onMail: () => undefined,
  });
  const removed: string[] = [];
  // as main.ts serves them: every Lead tool, and the verdict
  const server = new ToolServer({ ...assembled.handlers, verdict: verdictTool(conn, () => 42) });
  const token = server.grant({ role: 'lead', sessionId: LEAD, dispatchId: null });
  const call = async (tool: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const outcome = await server.call(token, tool, args);
    if (!outcome.ok) throw new Error(`${tool} ${JSON.stringify(args)}: ${outcome.error}`);
    return outcome.value;
  };
  return { conn, blobs, repo, knowledgeDir: knowledge.dir, server, removed, call, executeApproval: () => assembled.executeApproval(LEAD) };
}

type Parity = ReturnType<typeof leadParity>;
interface Plan {
  /** The calls that reach each mapped RPC, run in turn, given the project as the tools before left it. */
  readonly calls: (parity: Parity) => readonly Readonly<Record<string, unknown>>[];
  /** For a tool working directly: what it really answered or changed, given each call's answer. */
  readonly proves?: (answers: readonly unknown[], parity: Parity) => void | Promise<void>;
}

const one = (args: Readonly<Record<string, unknown>> = {}) => () => [args];
const count = (parity: Parity, sql: string, ...params: string[]): number => (parity.conn.prepare(sql).get(...params) as { n: number }).n;

/** Every mapped Lead tool, run in this order (topics are made before they are read and removed last). */
const PLAN: Readonly<Record<string, Plan>> = {
  topic_save: {
    calls: () => [{ title: 'Parity' }, { topic: 'parity', file: 'rules.md', text: '# Rules' }],
    proves: (_, p) => expect([existsSync(join(p.knowledgeDir, 'parity', 'pack.md')), readFileSync(join(p.knowledgeDir, 'parity', 'rules.md'), 'utf8')]).toEqual([true, '# Rules']),
  },
  knowledge_get: { calls: () => [{ pack: 'parity' }, { pack: 'parity', file: 'rules.md' }] },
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
    calls: one({ title: 'Follow-up', plan: '## Outcome\nDone.\nSimpler because: reuses a path.\n## Acceptance\n- [ ] Done (proof: tests | id: done)', milestoneId: M1 }),
    proves: (_, p) => expect(count(p, "SELECT count(*) AS n FROM slices WHERE title = 'Follow-up' AND milestone_id = ?", M1)).toBe(1),
  },
  slice_remove: { calls: one({ sliceId: S2 }) },
  slice_build: { calls: () => [{ sliceId: S1 }, { sliceId: S1, whenReady: true }, { milestoneId: M1 }, { whenReady: true }] },
  try_again: { calls: () => [{ sliceId: S1 }, { milestoneId: M1 }] },
  slice_mark: { calls: one({ sliceId: S1, as: 'not_done', reason: 'Wrong plan' }) },
  // the pipeline procedures answer without changing anything here: S1 is queued as a build leaves it, so stopping it
  // takes it out of the queue, and is put back as that would
  slice_stop: {
    calls: (p) => (p.conn.prepare("UPDATE slices SET state = 'queued' WHERE id = ?").run(S1), [{ sliceId: S1 }]),
    proves: (_, p) => void p.conn.prepare("UPDATE slices SET state = 'planned' WHERE id = ?").run(S1),
  },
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
  project_setting_set: {
    calls: () => Object.entries({
      notify: 'on', release_by_itself: 'on', merge_pull_requests: 'off', theme: 'midnight', highlight: 'teal', 'notifyEvents.failures': 'off',
      leadDefault: JSON.stringify(SLOT), spillWatermarkPercent: '90', governorReservedCores: '1', governorTestSlots: 'auto', governorCoresPerTest: '2',
    }).map(([setting, value]) => ({ setting, value })),
  },
  product_run: {
    calls: () => [{ do: 'status' }, { do: 'start', target: 'main' }, { do: 'restart', target: 'main' }, { do: 'refresh' }, { do: 'stop' }, { do: 'pin' }],
  },
  product_services: { calls: () => [{ do: 'log', name: 'web' }, { do: 'restart', name: 'web' }] },
  preview_status: { calls: one() },
  preview_logs: { calls: one({ lines: 5 }) },
  product_backup: { calls: one({ do: 'list' }) },
  backup_restore: { calls: one({ backup: 'b1' }) },
  run_recipe_save: { calls: one({ start: 'npm start' }) },
  ai_tools: { calls: () => [{}, { include: ['presets', 'registry', 'settings'] }], proves: ([tools]) => expect((tools as { workflows: unknown }).workflows).toEqual([FEATURE]) },
  agent_read: {
    calls: () => [{}, { name: 'coder' }],
    proves: ([all, coder]) => expect([all, coder]).toEqual([{ agents: [{ name: 'Coder', role: 'coder', custom: false }, { name: 'Helper', role: 'helper', custom: true }] }, CODER]),
  },
  agent_save: { calls: one({ name: 'Coder', instructions: 'Code well.' }) },
  agent_remove: { calls: one({ agents: ['Helper'] }) },
  agent_reset: { calls: one({ name: 'Coder' }) },
  workflow_save: { calls: () => [{ workflow: CUSTOM }, { workflow: CUSTOM, projectScoped: true }, { reset: 'feature' }] },
  workflow_remove: { calls: () => [{ slug: 'custom' }, { slug: 'custom', projectScoped: true }] },
  subscription_change: {
    calls: () => [
      { do: 'add', id: 'work', label: 'Work', providerKey: 'claude' }, { do: 'edit', id: 'work', label: 'Job', providerKey: 'claude' },
      { do: 'refresh_usage', id: 'work', force: true }, { do: 'check_updates', id: 'work' }, { do: 'update', id: 'work', targetVersion: '2.0.0' },
      { do: 'carry_on', id: 'work' }, { do: 'remove', id: 'work' }, { do: 'sign_in', id: 'claude', methodId: 'oauth' },
    ],
  },
  subscription_probe: { calls: one({ id: 'claude', force: true }) },
  project_remove: { calls: one({ work: 'later', data: 'keep' }) },
  git_status: { calls: one(), proves: ([git]) => expect(git).toMatchObject({ branch: 'main', hasCommit: true, stashes: [expect.stringMatching(/^stash@\{0\}/)] }) },
  git_tidy: { calls: one({ do: 'drop_stash', stash: 'stash@{0}' }), proves: (_, p) => expect(sh(p.repo, 'stash', 'list')).toBe('') },
  relay_health: { calls: one() },
  efficiency_report: {
    calls: () => [{}, { workflowSlug: 'feature', workflowKind: 'delivery', stepName: 'build', sliceKind: 'docs', since: 0, until: 42, includeSuggestions: false }],
  },
  worker_read: { calls: one({ dispatchId: DISPATCH }), proves: ([worker]) => expect(worker).toMatchObject({ dispatchId: DISPATCH, state: 'running' }) },
  chat_manage: { calls: () => [{ do: 'list' }, { do: 'read', chats: [LEAD] }, { do: 'send', chats: [LEAD], text: 'Go on' }, { do: 'steer', chats: [LEAD], text: 'Hi' }, { do: 'stop', chats: [LEAD] }] },
  needs_dismiss: { calls: one({ chat: LEAD }), proves: ([dismissed]) => expect(dismissed).toEqual({ dismissed: 1 }) },
};

/** A run of Lead's with a worker of Lead's still running in it, and a stash in the repository. */
async function made(parity: Parity): Promise<void> {
  const { runId } = (await parity.call('run_create', { objective: 'Parity' })) as { runId: string };
  parity.conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, created_at, updated_at, last_heartbeat_at)
      VALUES ('${DISPATCH}', '${runId}', 'task', 'agent', 'coder', 1, 'claude', 'opus', NULL, 'running', 1, 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, parent_session_id, state, created_at, updated_at)
      VALUES ('${WORKER}', 'Coder', 'claude', 'opus', '${DISPATCH}', '${LEAD}', 'open', 1, 1);`);
  // a stash for git_status to list and git_tidy to drop
  writeFileSync(join(parity.repo, 'shared.txt'), 'changed\n');
  execFileSync('git', ['stash', '--quiet'], { cwd: parity.repo });
}

const pairs = (map: Readonly<Record<string, readonly string[]>>): string[] => Object.entries(map).flatMap(([tool, rpcs]) => rpcs.map((rpc) => `${tool} → ${rpc}`));

/** An RPC input's runtime shape: an object's fields (a field `optional` or not, an object field with its own), or a discriminated union's options. */
interface Field { readonly optional: boolean; readonly shape?: Shape }
type Shape = Readonly<Record<string, Field>>;
interface Input { readonly shape?: Shape; readonly key?: string; readonly options?: readonly { readonly shape: Shape }[] }
type Rpc = keyof typeof RPC_CATALOG;

const tagOf = (field: Field | undefined): string => String((field as { literal?: unknown } | undefined)?.literal);

/**
 * The parity keys of `shape`'s fields under `at`, or of those `value` gives when one is passed: a required object field
 * (`changes` of `global.settings.set`) counts by each of its own fields, every other field by its name.
 */
function fieldKeys(shape: Shape, at: string, skip: string | undefined, value?: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(shape).filter(([name]) => name !== skip && (value === undefined || value[name] !== undefined)).flatMap(([name, field]) => {
    const nested = value?.[name];
    if (field.optional || field.shape === undefined) return [`${at}${name}`];
    return fieldKeys(field.shape, `${at}${name}.`, undefined, value === undefined ? undefined : (nested as Readonly<Record<string, unknown>>));
  });
}

/**
 * What one call of `rpc` can do, as parity keys: `rpc#op=save` for each branch of a discriminated input (by its `op`,
 * `action`, `kind`, `how` or `target`), `rpc#op=save.name` for each field of a branch, `rpc#name` for a plain input's.
 * Given `value` (an input it was called with), the keys that call reached.
 */
function surface(rpc: Rpc, value?: Readonly<Record<string, unknown>>): string[] {
  const input = RPC_CATALOG[rpc].input as Input;
  if (input.key === undefined || input.options === undefined) return fieldKeys(input.shape ?? {}, `${rpc}#`, undefined, value);
  const { key, options } = input;
  return options.filter((option) => value === undefined || tagOf(option.shape[key]) === value[key]).flatMap((option) => {
    const branch = `${rpc}#${key}=${tagOf(option.shape[key])}`;
    return [branch, ...fieldKeys(option.shape, `${branch}.`, key, value)];
  });
}

/** Runs every planned call (approving each card) and its proof; answers the RPCs each tool was seen reaching. */
async function runPlan(parity: Parity): Promise<Map<string, Set<string>>> {
  const seen = new Map<string, Set<string>>();
  for (const [tool, plan] of Object.entries(PLAN)) {
    const answers: unknown[] = [];
    const from = reached.length;
    for (const args of plan.calls(parity)) {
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
    await plan.proves?.(answers, parity);
  }
  return seen;
}

test('every mapped Lead tool, run as Lead runs it, reaches each RPC it maps on a real boundary, and every op branch and key field of it, or names why not', async () => {
  const mapped = Object.entries(TOOL_REGISTRY)
    .filter(([name, tool]) => tool.audiences.includes('lead') && tool.rpc.some((rpc) => !retiring(name, rpc))).map(([name]) => name);
  expect(Object.keys(PLAN).sort()).toEqual([...mapped].sort());
  const parity = leadParity();
  const from = reached.length;
  await made(parity);
  const seen = await runPlan(parity);

  const listed = new Set([...pairs(DIRECT_BY_DESIGN), ...pairs(KNOWN_PARITY_GAPS)]);
  const mappedPairs = mapped.flatMap((tool) => (TOOL_REGISTRY[tool]?.rpc ?? []).filter((rpc) => !retiring(tool, rpc)).map((rpc) => ({ pair: `${tool} → ${rpc}`, hit: seen.get(tool)?.has(rpc) === true })));
  expect({
    unreached: mappedPairs.filter(({ pair, hit }) => !hit && !listed.has(pair)).map(({ pair }) => pair),
    reachedButListed: mappedPairs.filter(({ pair, hit }) => hit && listed.has(pair)).map(({ pair }) => pair),
    namedButNotMapped: [...listed].filter((pair) => !mappedPairs.some((each) => each.pair === pair)),
    directWithoutProof: Object.keys(DIRECT_BY_DESIGN).filter((tool) => PLAN[tool]?.proves === undefined),
  }).toEqual({ unreached: [], reachedButListed: [], namedButNotMapped: [], directWithoutProof: [] });

  // Field and op parity: of each RPC a Lead tool reaches on a boundary, every branch and key field the window can send,
  // taken together over every Lead tool that reaches it, is sent by some call, or is named an exception with its reason.
  const boundary = new Set(mappedPairs.filter(({ hit }) => hit).map(({ pair }) => pair.split(' → ')[1] as Rpc));
  const sent = new Set(reached.slice(from).filter((call) => boundary.has(call.name as Rpc) && 'input' in call)
    .flatMap((call) => surface(call.name as Rpc, call.input as Readonly<Record<string, unknown>>)));
  const offered = [...boundary].flatMap((rpc) => surface(rpc));
  const excepted = [...Object.keys(FIELD_EXCEPTIONS), ...Object.keys(FIELD_GAPS)];
  expect({
    unsent: offered.filter((key) => !sent.has(key) && !excepted.includes(key)),
    sentButExcepted: excepted.filter((key) => sent.has(key)),
    exceptedButNotOffered: excepted.filter((key) => !offered.includes(key)),
  }).toEqual({ unsent: [], sentButExcepted: [], exceptedButNotOffered: [] });
});

const WORKER_TOOLS = Object.entries(TOOL_REGISTRY).filter(([, tool]) => tool.audiences.includes('worker')).map(([name]) => name).sort();
const [BUILD, REVIEW] = ['00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2'];
const SLICE_RUN = '00000000-0000-4000-8000-0000000000c1';

/** Slice S1 being built in a run of its own: a build and a review step running, two plan tasks, a check the tests prove and one they do not. */
function sliceRun(parity: Parity): (dispatchId: string) => (tool: string, args: Readonly<Record<string, unknown>>) => ReturnType<ToolServer['call']> {
  parity.conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${SLICE_RUN}', '${S1}', 'One', '{}', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, created_at, updated_at)
      VALUES ('${BUILD}', '${SLICE_RUN}', 'build', 'agent', 'coder', 1, 'running', 1, 1), ('${REVIEW}', '${SLICE_RUN}', 'review', 'review', 'reviewer', 1, 'running', 1, 1);
    INSERT INTO slice_checklist (slice_id, position, text) VALUES ('${S1}', 1, 'Write it'), ('${S1}', 2, 'Test it');
    INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof) VALUES ('${S1}', 'proved', 1, 'Proved', 'tests'), ('${S1}', 'seen', 2, 'Seen', 'in the product');`);
  return (dispatchId) => {
    const token = parity.server.grant({ role: 'worker', sessionId: WORKER, dispatchId: dispatchId as never });
    return (tool, args) => parity.server.call(token, tool, args);
  };
}
const row = (parity: Parity, sql: string, ...params: string[]): unknown => parity.conn.prepare(sql).get(...params);

test('every worker tool is live in the assembled ToolServer, the verdict only on a review step', async () => {
  const parity = leadParity();
  await made(parity);
  sliceRun(parity);
  const listing = (dispatchId: string) =>
    parity.server.list(parity.server.grant({ role: 'worker', sessionId: WORKER, dispatchId: dispatchId as never })) ?? [];
  const listed = (dispatchId: string): string[] => listing(dispatchId).map((tool) => tool.name).sort();
  expect([listed(REVIEW), listed(BUILD)]).toEqual([WORKER_TOOLS, WORKER_TOOLS.filter((name) => name !== 'verdict')]);
  // report_done shows each worker only its own fields: never ids, a builder's files, a review's verdict
  const reports = (dispatchId: string): string[] =>
    Object.keys(listing(dispatchId).find(({ name }) => name === 'report_done')?.inputSchema.properties ?? {}).sort();
  expect({ builds: reports(BUILD), reviews: reports(REVIEW) }).toEqual({
    builds: ['changes', 'doesNow', 'files', 'outcome', 'summary'], reviews: ['findings', 'outcome', 'summary', 'verdict'],
  });
});

test('a verdict keeps its summary and findings and rules any check of the slice, a test-proved one included, with its reason, step and time, all or nothing', async () => {
  const parity = leadParity();
  await made(parity);
  const review = sliceRun(parity)(REVIEW);
  const checks = 'SELECT check_key AS key, met, ruled_reason AS reason, ruled_by AS by, ruled_at AS at FROM acceptance_checks WHERE slice_id = ? ORDER BY position';
  const all = (): unknown => parity.conn.prepare(checks).all(S1);
  const kept = `SELECT verdict, summary, findings_json AS findings FROM step_dispatches WHERE id = ?`;
  // a ruling on a check the slice does not have is refused, and nothing of the verdict is kept
  expect(await review('verdict', { verdict: 'approve', checks: [{ checkId: 'proved', met: true }, { checkId: 'missing', met: true }] })).toMatchObject({ ok: false });
  expect([row(parity, kept, REVIEW), all()]).toEqual([{ verdict: null, summary: null, findings: null }, [
    { key: 'proved', met: 0, reason: null, by: null, at: null }, { key: 'seen', met: 0, reason: null, by: null, at: null },
  ]]);
  expect(await review('verdict', {
    verdict: 'changes_needed', summary: 'Nearly', findings: [{ text: 'Name it', file: 'a.ts', line: 3, severity: 'small' }],
    checks: [{ checkId: 'proved', met: true, reason: 'Covered by its test' }, { checkId: 'seen', met: false, reason: 'No button' }],
  })).toEqual({ ok: true, value: { verdict: 'changes_needed' } });
  expect(row(parity, kept, REVIEW)).toEqual({ verdict: 'changes_needed', summary: 'Nearly', findings: JSON.stringify(['[small] a.ts:3 Name it', 'Acceptance check seen is not met: No button']) });
  expect(all()).toEqual([
    { key: 'proved', met: 1, reason: 'Covered by its test', by: 'review', at: 42 }, { key: 'seen', met: 0, reason: 'No button', by: 'review', at: 42 },
  ]);
});

test('a worker reports, asks and ticks its tasks, and a finished run\'s copies are removed', async () => {
  const parity = leadParity();
  await made(parity);
  const build = sliceRun(parity)(BUILD);
  const runId = (row(parity, 'SELECT run_id AS runId FROM step_dispatches WHERE id = ?', DISPATCH) as { runId: string }).runId;
  const { taskId } = (await parity.call('task_create', { runId, title: 'Code it', spec: 'Do.' })) as { taskId: string };
  parity.conn.prepare("UPDATE step_dispatches SET step_name = ? WHERE id = ?").run(taskId, DISPATCH);
  parity.conn.prepare("UPDATE runs SET pipeline_json = json_set(pipeline_json, '$.tasks[0].state', 'running', '$.tasks[0].dispatchId', ?) WHERE id = ?").run(DISPATCH, runId);
  const worker = parity.server.grant({ role: 'worker', sessionId: WORKER, dispatchId: DISPATCH as never });
  const call = (tool: string, args: Readonly<Record<string, unknown>>) => parity.server.call(worker, tool, args);
  const mail = 'SELECT group_concat(kind || \': \' || body, \' | \') AS mail FROM agent_mail WHERE recipient_session_id = ?';

  expect(await call('ask', { question: 'Which file?' })).toMatchObject({ ok: true });
  expect(await build('task_done', { task: 2 })).toMatchObject({ ok: true });
  expect(await build('task_done', { task: 3 })).toMatchObject({ ok: false });
  // ids are the session's own, never named; a review's fields are not this builder's
  expect(await call('report_done', { taskId, outcome: 'succeeded', summary: 'Coded.' })).toMatchObject({ ok: false, error: expect.stringContaining('\n- taskId: unknown field\n') });
  expect(await call('report_done', { outcome: 'succeeded', summary: 'Coded.', verdict: 'approved' })).toMatchObject({ ok: false, error: expect.stringContaining('\n- verdict: unknown field\n') });
  expect(await call('report_done', { outcome: 'succeeded', summary: 'Coded.', doesNow: 'It codes.' })).toMatchObject({ ok: true });
  // a second report is refused; the run then finishes with its copies removed
  expect(await call('report_done', { outcome: 'failed', summary: 'Again' })).toMatchObject({ ok: false });
  await parity.call('run_finish', { runId, outcome: 'completed' });

  expect({
    checklist: parity.conn.prepare('SELECT position, done FROM slice_checklist WHERE slice_id = ? ORDER BY position').all(S1),
    dispatch: row(parity, 'SELECT outcome, summary, ended_at IS NOT NULL AS ended FROM step_dispatches WHERE id = ?', DISPATCH),
    task: row(parity, "SELECT json_extract(pipeline_json, '$.tasks[0].state') AS state FROM runs WHERE id = ?", runId),
    mail: row(parity, mail, LEAD),
    removed: parity.removed,
  }).toEqual({
    checklist: [{ position: 1, done: 0 }, { position: 2, done: 1 }],
    dispatch: { outcome: 'succeeded', summary: 'Coded.', ended: 1 },
    task: { state: 'completed' },
    mail: { mail: `question: Which file? | report: Task ${taskId} completed. Dispatch ${DISPATCH}.\n\nCoded.\n\nDoes now: It codes.` },
    removed: [runId],
  });
});

test('large agent mail bodies (> 3 KB) are stored in BlobStore with body_hash and resolved in full by inbox', async () => {
  const parity = leadParity();
  await made(parity);
  const worker = parity.server.grant({ role: 'worker', sessionId: WORKER, dispatchId: DISPATCH as never });
  const largeBody = `Start\n${'a'.repeat(3500)}\nEnd`;
  const smallBody = 'Short status update';

  expect(await parity.server.call(worker, 'send', { to: 'coordinator', subject: 'Large report', body: largeBody })).toMatchObject({ ok: true });
  expect(await parity.server.call(worker, 'send', { to: 'coordinator', subject: 'Small note', body: smallBody })).toMatchObject({ ok: true });

  const rows = parity.conn.prepare('SELECT body, body_hash AS bodyHash FROM agent_mail WHERE recipient_session_id = ? ORDER BY id').all(LEAD) as { body: string; bodyHash: string | null }[];
  expect(rows).toHaveLength(2);
  expect(rows[0]!.bodyHash).toMatch(/^[0-9a-f]{64}$/);
  expect(Buffer.byteLength(rows[0]!.body)).toBeLessThan(1024);
  expect(parity.blobs.read(rows[0]!.bodyHash!)).toBe(`Large report\n\n${largeBody}`);
  expect(rows[1]).toEqual({ body: `Small note\n\n${smallBody}`, bodyHash: null });

  const { messages } = (await parity.call('inbox', {})) as { messages: { body: string; bodyHash?: unknown }[] };
  expect(messages.map((m) => m.body)).toEqual([`Large report\n\n${largeBody}`, `Small note\n\n${smallBody}`]);
  expect(messages.every((m) => !('bodyHash' in m))).toBe(true);
});
