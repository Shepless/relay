import {
  ADAPTER_CAPABILITIES, DEFAULT_VERSION, EMPTY_CAPABILITIES, inboxDestination, type InboxItem, publishedSchema, RPC_CATALOG, TOOL_REGISTRY, validatePlan, validateToolArgs, viewPatch, viewSub, type EngineToServer, type JsonSchema, type RpcHandlerMap, type SessionId,
  type Subscription, type Workflow,
} from '@relay-v3/contract';
import { PARITY_DECISIONS, parityPage } from '@relay-v3/contract/testing';
import { BlobStore, openProjectDatabase, RoadmapStore, type SqlConnection, ItemPayloads } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { mockRunner, toolTokenOf } from '../_helpers/acp';
import { JsonRpcPeer } from '../../src/acp/rpc';
import type { SessionRecords } from '../../src/acp/records';
import type { RunnerProcess } from '../../src/execution/agent-launch';
import { TurnStream, type RoadmapChange } from '../../src/acp/stream';
import { ChatRunner, EngineSession, serveLoopback, ToolServer } from '../../src/index';
import { LandingWatch } from '../../src/pipeline/landing-watch';
import { ReminderEngine } from '../../src/pipeline/reminders';
import { LEAD_INSTRUCTIONS } from '../../src/pipeline/step-prompts';
import { addRevertSlice } from '../../src/pipeline/revert';
import { rpc, LEAD_CHAT, seedMigratedChat, testEngine } from '../_helpers/views';
import { assembleLeadTools } from '../../src/tools/lead-tools';
import { workingWorkspaceTitle, workspaceTools } from '../../src/tools/workspace-tools';
import type { ToolHandler } from '../../src/tools/server';
import type { BrowserDriver } from '../../src/visual-qa/types';
import type { RemoteCapture, RemoteJobs } from '../../src/pipeline/remote-jobs';
import { HostBridge } from '../../src/tools/preview';
import { HandoverRunner } from '../../src/acp/handover-runner';
import { waitUntil } from '../_helpers/assembled';
import { subscription } from '../_helpers/routing';

/** The built relay-mcp program (`dist/`, made by `npm run build` before the tests in `npm run check`). */
const RELAY_MCP = join(dirname(fileURLToPath(import.meta.url)), '../../../../dist/relay-mcp.mjs');

const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

/** The MCP server a runner is told to start in `session/new`, as ACP gives it. */
interface McpServer {
  readonly name: string;
  readonly command: string;
  readonly args: string[];
  readonly env: { name: string; value: string }[];
}

/** What a runner's turn can do: call relay-mcp's tools under its own token, start relay-mcp as told, and ask the engine as ACP does. */
interface Turn {
  readonly tools: ToolServer;
  readonly token: string;
  readonly relayMcp: McpServer;
  readonly peer: JsonRpcPeer;
}

/** The pipeline's procedures, as the coordinator's would answer them (a revert adds its slice to `conn` as it does); each call kept. */
function pipelineCalls(conn: SqlConnection): { handlers: Partial<RpcHandlerMap>; calls: string[] } {
  const calls: string[] = [];
  const ok = (name: string) => () => {
    calls.push(name);
    return Promise.resolve({ ok: true as const });
  };
  const names = ['pipeline.stop', 'pipeline.retry', 'pipeline.putBack', 'pipeline.resolve', 'release.decide'];
  const revert: RpcHandlerMap['pipeline.revert'] = ({ sliceId }) => (calls.push('pipeline.revert'), Promise.resolve({ sliceId: addRevertSlice(conn, () => 42, sliceId) }));
  return { calls, handlers: { ...Object.fromEntries(names.map((name) => [name, ok(name)])), 'pipeline.build': () => Promise.resolve({ queued: [] }), 'pipeline.revert': revert } };
}

/**
 * An engine wired as `main.ts` wires it: every Lead tool (`assembleLeadTools`) served on loopback, its host reached
 * over a `HostBridge` the session routes replies to, approved cards run as the owner's message is taken. Its chats run
 * in memory, its primary Lead chat open on `opus`. Each runner keeps the relay-mcp server it is given in `session/new`
 * (and its token), as the real one does, records each prompt it is sent and runs it through `onPrompt`.
 */
async function leadEngine(onPrompt: (turn: Turn) => Promise<void>, visualQaDriver?: BrowserDriver, remoteJobs?: Pick<RemoteJobs, 'captureFor'>) {
  const prompts: string[] = [];
  const opened: { method: string; relayMcp: McpServer; token: string }[] = [];
  const spawnRunner = (): RunnerProcess => {
    let relayMcp: McpServer = { name: '', command: '', args: [], env: [] };
    const live = mockRunner(6000, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'initialize') return { agentCapabilities: { loadSession: true } };
        if (method === 'session/new' || method === 'session/load') {
          relayMcp = (params as { mcpServers: McpServer[] }).mcpServers[0] ?? relayMcp;
          // the token is read while the session is open: its token file goes with it
          opened.push({ method, relayMcp, token: toolTokenOf(relayMcp.env) });
          return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
        }
        if (method !== 'session/prompt') return {};
        prompts.push((params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
        const token = toolTokenOf(relayMcp.env);
        await onPrompt({ tools, token, relayMcp, peer: live.peer });
        return { stopReason: 'end_turn' };
      },
    });
    return live.child;
  };
  const dir = mkdtempSync(join(tmpdir(), 'relay-lead-'));
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const sent: EngineToServer[] = [];
  let waiting: { type: EngineToServer['type']; resolve: (message: EngineToServer) => void }[] = [];
  const send = (message: EngineToServer): void => {
    sent.push(message);
    waiting = waiting.filter((each) => (each.type === message.type ? (each.resolve(message), false) : true));
  };
  /** The next message of `type` the engine sends to the server. */
  const next = (type: EngineToServer['type']): Promise<EngineToServer> => new Promise((resolve) => void waiting.push({ type, resolve }));
  const bridge = new HostBridge(send);
  const mcp = { get server(): ToolServer { return tools; }, url: '', mcpCommand: [process.execPath, RELAY_MCP] };
  const runner: ChatRunner = new ChatRunner({
    conn, blobs, spawn: spawnRunner, cwd: '/project', now: () => 42, subscriptions: () => null, tools: mcp,
    executeApproval: (sessionId, only) => assembled.executeApproval(sessionId, only),
  });
  const pipeline = pipelineCalls(conn);
  const assembled = assembleLeadTools({
    hostInbox: (input) => bridge.host('host.inbox', input),
    reminders: new ReminderEngine({ conn, blobs, now: () => 42 }),
    conn, blobs, repoDir: dir, recordsDir: join(dir, 'records'), post: (sessionId, update) => runner.post(sessionId, update), ...(visualQaDriver ? { visualQaDriver } : {}), ...(remoteJobs ? { remoteJobs } : {}),
    snapshots: () => session.snapshots, now: () => 42, bridge, projectId: 'p1', procedures: { answer: (name, input) => session.answer(name, input) },
    worktrees: { remove: () => Promise.resolve(), toolsEnv: () => Promise.resolve({}) },
  });
  const tools = new ToolServer(assembled.handlers);
  const session: EngineSession = new EngineSession({
    conn, blobs, repoDir: dir, recordsDir: join(dir, 'records'), send, runner, bridge, tools: assembled, handlers: pipeline.handlers, version: '3.0.0', onClosed: () => undefined, now: () => 42,
  });
  made.push({
    remove: async () => {
      await session.drain().catch(() => undefined); // a test may have drained or closed the database already
      if (conn.db.isOpen) conn.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  });
  const loopback = await serveLoopback(tools);
  mcp.url = loopback.url;
  made.push({ remove: () => loopback.close() });
  const engine = { session, sent };
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: 'opus' });
  const lead = sessionId as SessionId;
  const sendChat = async (input: Parameters<typeof rpc<'chat.send'>>[2]): Promise<void> => {
    await rpc(engine, 'chat.send', input);
    await runner.sent(lead);
  };
  return {
    session, sent, next, conn, bridge, lead, dir, send: sendChat, stop: () => runner.stopped(lead), idle: () => runner.sent(lead), prompts, opened,
    tools: () => tools, pipeline: pipeline.calls,
    approve: (only: ReadonlySet<number>) => assembled.executeApproval(lead, only),
  };
}

/** relay-mcp started as a runner starts the server `session/new` named, spoken to over its stdio; ended with the test. */
function startMcp(server: McpServer): JsonRpcPeer {
  const env = { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) };
  const child = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
  made.push({ remove: () => void child.kill() });
  return new JsonRpcPeer(child.stdout, child.stdin, { request: () => null, notification: () => undefined });
}

/** What an MCP `tools/call` answered, its text read back as the JSON relay-mcp wrote. */
const mcpCall = async (mcp: JsonRpcPeer, name: string, args: Readonly<Record<string, unknown>> = {}): Promise<unknown> => {
  const answer = (await mcp.request('tools/call', { name, arguments: args })) as { content: { text: string }[]; isError: boolean };
  return answer.isError ? { error: answer.content[0]?.text } : JSON.parse(answer.content[0]?.text ?? 'null');
};

const CLAUDE: Subscription = {
  id: 'claude', label: 'Claude', providerKey: 'claude', launch: { command: 'claude-code-acp', args: [], env: {} }, status: 'ready',
  lastError: null, lastProbedAt: null, auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
  capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [],
};
const DELIVERY: Workflow = {
  id: 'wf-delivery', builtIn: true, slug: 'delivery', title: 'Delivery', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', steps: [],
};

/** The tools that take no arguments; none does now, and one that did would publish an explicit empty, strict object. */
const NO_ARGUMENTS: string[] = [];

/** The tools retired in M6/16e, M6/16f, M46/07, M69 and the Living Docs release: merged into another tool or unused. */
const RETIRED_TOOLS = [
  'consult', 'gate_create', 'gate_resolve', 'check_start', 'status',
  'topic_merge', 'topic_split', 'topic_write', 'propose_knowledge', 'efficiency_suggestions', 'investigation_save',
  'workers', 'mail', 'inbox', 'ask', 'report_done', 'agent', 'knowledge', 'knowledge_read',
];

/** Every tool the registry gives a Lead: the set a Lead session's relay-mcp must list, no more and no fewer. */
const LEAD_SET = Object.entries(TOOL_REGISTRY).filter(([, tool]) => tool.audiences.includes('lead')).map(([name]) => name).sort();

test('a fresh Lead session\'s real relay-mcp lists its Relay tools and serves the host\'s AI tools', async () => {
  let listed: { name: string; description: string; inputSchema: JsonSchema }[] = [];
  let hostTools: unknown = null;
  let badKind: unknown = null;
  let single: unknown = null;
  let badQuestions: unknown = null;
  const engine = await leadEngine(async ({ tools, token, relayMcp }) => {
    const mcp = startMcp(relayMcp);
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'runner', version: '1' } });
    listed = ((await mcp.request('tools/list', {})) as { tools: typeof listed }).tools;
    hostTools = await mcpCall(mcp, 'ai_tools');
    badKind = await tools.call(token, 'slice', { action: 'save', title: 'A', plan: 'B', kind: 'hotfix', milestoneId: 'M1' });
    single = await tools.call(token, 'ask_user', { question: 'Go?', options: ['Yes', 'No'] });
    badQuestions = await mcpCall(mcp, 'ask_user', { questions: 'bad' });
  });
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [CLAUDE] } });
  await engine.session.receive({ type: 'snapshot.workflows', workflows: [DELIVERY], catalog: [] });

  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Plan the views' });

  const names = listed.map((tool) => tool.name);
  expect({ missing: LEAD_SET.filter((name) => !names.includes(name)), extra: names.filter((name) => !LEAD_SET.includes(name)) }).toEqual({ missing: [], extra: [] });
  expect(names.sort()).toEqual(LEAD_SET);
  expect(listed.filter(({ inputSchema }) => Object.keys(inputSchema.properties ?? {}).length === 0).map(({ name }) => name)).toEqual(NO_ARGUMENTS);
  // relay-mcp publishes each tool's registry schema verbatim, so the runner sees what its calls are checked against
  // (all but a top-level oneOf, which runners' model APIs refuse; the tool's description states that rule instead)
  for (const { name, description, inputSchema } of listed) {
    const tool = TOOL_REGISTRY[name];
    expect({ description, inputSchema }, name).toEqual({ description: tool?.description, inputSchema: tool && publishedSchema(tool.inputSchema) });
  }
  expect(badQuestions).toEqual({ error: expect.stringContaining('\n- questions: expected array, got string\n') });
  // ai_tools answers from the host's pushes alone: the add-from registry is read only when asked for
  expect(hostTools).toEqual({ subscriptions: [CLAUDE], workflows: [DELIVERY] });
  expect(badKind).toEqual({ ok: false, error: expect.stringContaining('\n- kind: expected one of feature, bugfix, docs, revert, got "hotfix"\n') });
  expect(single).toEqual({ ok: true, value: expect.objectContaining({ asked: 1 }) });
  // Default-deny still holds for everyone else: a worker gets no chat-only tools.
  const tools = engine.tools();
  const worker = tools.list(tools.grant({ role: 'worker', sessionId: 'w', dispatchId: null }))?.map((tool) => tool.name);
  const chatOnly = ['slice', 'slice_run', 'milestone', 'worker_read', 'chat', 'command_run', 'project'];
  expect(worker?.filter((name) => chatOnly.includes(name))).toEqual([]);
  const chat = tools.list(tools.grant({ role: 'chat', sessionId: 'c', dispatchId: null }))?.map((tool) => tool.name);
  expect(chat?.filter((name) => TOOL_REGISTRY[name]?.audiences.includes('chat') !== true)).toEqual([]);
  expect(chat).toEqual(expect.arrayContaining(['workflow', 'ai_tools', 'worker_read']));
  expect(chat?.filter((name) => ['command_run', 'chat', 'project'].includes(name))).toEqual([]);
  // The tools M6/16e, M6/16f and M68 retired are in no session's list (TOOL_SCHEMAS is keyed by the registry's names).
  for (const list of [names, chat, worker]) expect(list?.filter((name) => RETIRED_TOOLS.includes(name))).toEqual([]);
});

test('every Lead session, new or loaded, is given relay-mcp with its own token and logs its Relay tools without it; only the fresh thread is told Lead\'s role', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  try {
    const engine = await leadEngine(async () => undefined);

    await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Plan the views' });
    await engine.stop();
    await engine.send({ kind: 'message', sessionId: engine.lead, text: 'And the board' });

    const logged = info.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(engine.opened.map(({ method }) => method)).toEqual(['session/new', 'session/load']);
    const tokens = engine.opened.map(({ token }) => token);
    for (const { relayMcp } of engine.opened) expect(relayMcp).toMatchObject({ name: 'relay', env: expect.arrayContaining([{ name: 'RELAY_TOOL_URL', value: expect.any(String) }]) });
    expect(new Set(tokens).size).toBe(2);
    for (const token of tokens) {
      expect(token).not.toBe('');
      expect(logged).not.toContain(token);
    }
    const lines = [...logged.matchAll(/lead session \S+ started on \S+ with relay-mcp tools: (.*)/g)].map((match) => match[1]?.split(', ') ?? []);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toEqual(expect.arrayContaining(['ai_tools', 'roadmap', 'ask_user']));
    const [first, second] = engine.prompts;
    expect(first).toContain(`${LEAD_INSTRUCTIONS}\n\nPlan the views`);
    expect(second).toBe('And the board');
  } finally {
    info.mockRestore();
  }
});

test('ask_user puts a live question card in the chat, the chat needs the owner once the turn ends, and the owner\'s answers settle it', async () => {
  const outcomes: unknown[] = [];
  const states: unknown[] = [];
  let ask = true;
  const engine = await leadEngine(async ({ relayMcp }) => {
    if (!ask) return;
    ask = false;
    const mcp = startMcp(relayMcp);
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'runner', version: '1' } });
    outcomes.push(await mcpCall(mcp, 'ask_user', { questions: [
      { question: 'Which view?', options: ['Needs', 'Board'] },
      { question: 'Which parts?', options: ['Cards', 'Lanes'], multiSelect: true },
      { question: 'Anything else?' },
      { question: 'Any pictures?' },
    ] }));
    states.push(engine.conn.prepare('SELECT state FROM sessions WHERE id = ?').get(engine.lead));
  });
  const { conn, lead } = engine;
  const questions = () => conn.prepare(`SELECT json_extract(payload_json, '$.title') AS title, json_extract(payload_json, '$.questionKind') AS kind,
      json_extract(payload_json, '$.state') AS state, json_extract(payload_json, '$.answer') AS answer
    FROM items WHERE session_id = ? AND kind = 'question' ORDER BY ordinal`).all(lead);

  await engine.send({ kind: 'message', sessionId: lead, text: 'Plan the views' });

  expect(outcomes).toEqual([expect.objectContaining({ asked: 4 })]);
  expect(states).toEqual([{ state: 'running' }]); // while Lead is still replying it is not waiting on the owner
  expect(questions()).toEqual([
    { title: 'Which view?', kind: 'choice', state: 'open', answer: null },
    { title: 'Which parts?', kind: 'multi', state: 'open', answer: null },
    { title: 'Anything else?', kind: 'text', state: 'open', answer: null },
    { title: 'Any pictures?', kind: 'text', state: 'open', answer: null },
  ]);
  expect(engine.conn.prepare("SELECT id FROM sessions WHERE state = 'needs_user'").all()).toEqual([{ id: lead }]);

  await engine.send({ kind: 'answer', sessionId: lead, answers: {
    'Which view?': 'Needs', 'Which parts?': 'Cards, Lanes', 'Anything else?': 'See the sketch', 'Anything else?.files': 'uploads/sketch.png',
    'Any pictures?.files': 'uploads/a.png',
  } });

  expect(questions()).toEqual([
    { title: 'Which view?', kind: 'choice', state: 'answered', answer: 'Needs' },
    { title: 'Which parts?', kind: 'multi', state: 'answered', answer: 'Cards, Lanes' },
    { title: 'Anything else?', kind: 'text', state: 'answered', answer: 'See the sketch\n\nAttached files:\nuploads/sketch.png' },
    { title: 'Any pictures?', kind: 'text', state: 'answered', answer: 'Attached files:\nuploads/a.png' },
  ]);
  expect(engine.conn.prepare("SELECT id FROM sessions WHERE state = 'needs_user'").all()).toEqual([]);
});

const OLD = '00000000-0000-4000-8000-0000000000a1';
const SLICE = '00000000-0000-4000-8000-000000000001';
const NO_SLICE = '00000000-0000-4000-8000-000000000009';
/** A plan `slice` `save` takes: an outcome, proved checks, tasks and a `Simpler because:` line. */
const plan = (checks: string[], tasks: string[]): string => ['# A slice', '## Outcome', 'It works.', 'Simpler because: reuses the one path.', '## Acceptance',
  ...checks.map((id) => `- [ ] ${id} holds (proof: tests | id: ${id})`), '## Tasks', ...tasks.map((task) => `- [ ] ${task}`)].join('\n');
const PLAN = plan(['works'], ['Build it']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Calls tool `name` as Lead does through the ToolServer; answers its value, or throws its error. */
async function asLead(engine: Awaited<ReturnType<typeof leadEngine>>, name: string, args: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const tools = engine.tools();
  const outcome = await tools.call(tools.grant({ role: 'lead', sessionId: engine.lead, dispatchId: null }), name, args);
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.value as Record<string, unknown>;
}

/** A milestone as compact `roadmap status` shows it. */
type Shown = { counts: Record<string, number>; attachmentCount: number; slices?: Record<string, unknown>[] };
/** Field `key` of each slice a shown milestone lists, or null when it carries no slice array. */
const sliceField = (shown: Shown | undefined, key = 'sliceId'): unknown[] | null => shown?.slices?.map((slice) => slice[key]) ?? null;
const countsOf = (shown: Shown | undefined): Record<string, number> | undefined => shown?.counts;

test('the roadmap tools number new milestones M<n>, keep deps existing and acyclic, give a milestone in full, decisions UUIDs, and filter the plan', async () => {
  const engine = await leadEngine(async () => undefined);
  const save = (args: Record<string, unknown>) => asLead(engine, 'slice', { action: 'save', plan: PLAN, ...args });
  // A milestone kept as v2 numbered it, with one slice already released.
  new RoadmapStore(engine.conn, () => 1).addMilestone({ id: OLD, code: 'M7', title: 'Old', position: 1 });
  new RoadmapStore(engine.conn, () => 1).addSlice({ id: SLICE, milestoneId: OLD, title: 'Shipped', position: 1 });
  engine.conn.db.exec(`UPDATE slices SET state = 'released' WHERE id = '${SLICE}'`);

  const views = await asLead(engine, 'milestone', { action: 'save', title: 'Views', purpose: 'Show the plan' });
  const board = await asLead(engine, 'milestone', { action: 'save', title: 'Board' });
  expect([views.code, board.code]).toEqual(['M8', 'M9']);
  const edit = (args: Record<string, unknown>) => asLead(engine, 'milestone', { action: 'save', milestoneId: views.milestoneId, title: 'Views', ...args });
  const watch = new LandingWatch(engine.conn, () => 42);
  watch.finish(watch.open(OLD), { range: 'abc..def', warning: 'Push rejected.' });
  const work = RPC_CATALOG['roadmap.get'].output.parse(await rpc(engine, 'roadmap.get', {}));
  const result = work.milestones.find((m) => m.milestoneId === OLD)?.landingResult;
  expect(result).toEqual({ status: 'succeeded', message: 'Landed on the target branch (commits abc..def). Push rejected.', finishedAt: 42 });
  expect((await asLead(engine, 'roadmap', { action: 'milestone', milestoneId: OLD })).landingResult).toEqual(result);

  const read = await asLead(engine, 'roadmap', { action: 'milestone', milestoneId: views.milestoneId });
  await expect(edit({ purpose: 'Blind' })).rejects.toThrow('needs its revision');
  expect(await edit({ purpose: 'Show all of it', revision: read.revision })).toEqual({ milestoneId: views.milestoneId });
  await expect(edit({ purpose: 'Stale', revision: read.revision })).rejects.toThrow(/revision/i);

  const { sliceId: a } = await save({ title: 'A', milestoneId: views.milestoneId });
  const { sliceId: b } = await save({ title: 'B', milestoneId: views.milestoneId, deps: [a] });
  const { sliceId: c } = await save({ title: 'C', milestoneId: views.milestoneId, deps: [b] });
  await expect(save({ sliceId: a, revision: 1, title: 'A', deps: [c] })).rejects.toThrow(`deps would make slice ${String(a)} depend on itself`);
  await expect(save({ sliceId: a, revision: 1, title: 'A', deps: [a] })).rejects.toThrow('depend on itself');
  await expect(save({ title: 'D', milestoneId: views.milestoneId, deps: [NO_SLICE] })).rejects.toThrow(`deps name no slice of this project: ${NO_SLICE}`);
  await save({ sliceId: c, revision: 1, title: 'C', deps: [a] }); // replaces C's deps: B is dropped, A added
  const { revision } = await asLead(engine, 'roadmap', { action: 'slice', sliceId: c });
  await save({ sliceId: c, title: 'C', revision });
  await expect(save({ sliceId: c, title: 'Stale', revision })).rejects.toThrow(/revision/i);

  const first = await asLead(engine, 'milestone', { action: 'decision',  milestoneId: views.milestoneId, sentence: 'Cards, not rows', reason: 'Scans faster' });
  const second = await asLead(engine, 'milestone', { action: 'decision',  milestoneId: views.milestoneId, sentence: 'Dark only', reason: 'One theme' });
  expect([first.decisionId, second.decisionId]).toEqual([expect.stringMatching(UUID), expect.stringMatching(UUID)]);
  expect([first.n, second.n]).toEqual([1, 2]);

  expect(await asLead(engine, 'roadmap', { action: 'milestone', milestoneId: views.milestoneId })).toMatchObject({
    code: 'M8', title: 'Views', purpose: 'Show all of it', status: 'scoped',
    slices: [{ sliceId: a, state: 'planned', deps: [] }, { sliceId: b, state: 'planned', deps: [a] }, { sliceId: c, state: 'planned', deps: [a] }],
    decisions: [
      { decisionId: first.decisionId, n: 1, sentence: 'Cards, not rows', reason: 'Scans faster', investigationId: null },
      { decisionId: second.decisionId, n: 2, sentence: 'Dark only', reason: 'One theme', investigationId: null },
    ],
  });
  const codes = async (args: Record<string, unknown>) => ((await asLead(engine, 'roadmap', { action: 'status', ...args })).milestones as { code: string }[]).map((m) => m.code);
  expect(await codes({})).toEqual(['M8', 'M9']);
  expect(await codes({ includeShipped: true })).toEqual(['M7', 'M8', 'M9']);
  expect(await codes({ milestoneId: OLD })).toEqual(['M7']);
  expect(await codes({ state: 'released', includeShipped: true })).toEqual(['M7']);
  expect(await codes({ state: 'planned' })).toEqual(['M8']);
  // Archiving takes a milestone out of the plan unless asked for, after the rest; one with a queued slice is refused.
  // A shipped archived milestone still shows when includeArchived is set or when named by milestoneId / roadmap milestone.
  engine.conn.db.exec(`UPDATE slices SET state = 'queued' WHERE id = '${String(a)}'`);
  await expect(asLead(engine, 'milestone', { action: 'archive', milestoneId: views.milestoneId })).rejects.toThrow('1 queued or active slices');
  expect(await asLead(engine, 'milestone', { action: 'archive', milestoneId: board.milestoneId })).toEqual({ milestoneId: board.milestoneId, archived: true });
  expect(await asLead(engine, 'milestone', { action: 'archive', milestoneId: OLD })).toEqual({ milestoneId: OLD, archived: true });
  expect([await codes({}), await codes({ includeArchived: true })]).toEqual([['M8'], ['M8', 'M9', 'M7']]);
  expect(await codes({ milestoneId: OLD })).toEqual(['M7']);
  expect(await asLead(engine, 'roadmap', { action: 'milestone', milestoneId: OLD })).toMatchObject({ code: 'M7', status: 'shipped', archivedAt: 42 });
  await asLead(engine, 'milestone', { action: 'unarchive', milestoneId: board.milestoneId });
  await asLead(engine, 'milestone', { action: 'unarchive', milestoneId: OLD });
  expect(await codes({})).toEqual(['M8', 'M9']);
  // A batch archives each id (a bad id changes none); archive_shipped takes every released milestone off the roadmap.
  await expect(asLead(engine, 'milestone', { action: 'archive', milestoneIds: [OLD, 'nope'] })).rejects.toThrow();
  expect(await codes({ includeShipped: true })).toEqual(['M7', 'M8', 'M9']);
  expect(await asLead(engine, 'milestone', { action: 'archive_shipped' })).toEqual({ milestoneIds: [OLD], archived: true, count: 1 });
  expect(await asLead(engine, 'milestone', { action: 'unarchive', milestoneIds: [OLD] })).toEqual({ milestoneIds: [OLD], archived: false, count: 1 });
  engine.conn.db.exec(`UPDATE slices SET state = 'planned' WHERE id = '${String(a)}'`);
  // Compact by default: every milestone's counts over all 5 states, its unfinished slices without outcome or plan, and no slice array when none is unfinished.
  const shownOf = async (args: Record<string, unknown>) => (await asLead(engine, 'roadmap', { action: 'status', ...args })).milestones as Shown[];
  const none = { planned: 0, queued: 0, active: 0, completed: 0, released: 0 };
  const [compact, empty] = await shownOf({});
  expect(compact).toEqual({ milestoneId: views.milestoneId, code: 'M8', title: 'Views', status: 'scoped', counts: { ...none, planned: 3 }, attachmentCount: 0, parallelism: { waves: 2, maxParallel: 2, isSerialChain: false }, slices: [
    { sliceId: a, title: 'A', state: 'planned', currentStep: null, hold: null, deps: [] },
    { sliceId: b, title: 'B', state: 'planned', currentStep: null, hold: null, deps: [a] },
    { sliceId: c, title: 'C', state: 'planned', currentStep: null, hold: null, deps: [a] },
  ] });
  expect([sliceField(empty), sliceField((await shownOf({ milestoneId: board.milestoneId }))[0])]).toEqual([null, []]);
  // A shipped milestone's released slices show only when the read is narrowed to it or to their state.
  const [shipped] = await shownOf({ includeShipped: true });
  expect([countsOf(shipped), sliceField(shipped)]).toEqual([{ ...none, released: 1 }, null]);
  expect(sliceField((await shownOf({ milestoneId: OLD }))[0])).toEqual([SLICE]);
  expect(sliceField((await shownOf({ state: 'released', includeShipped: true }))[0])).toEqual([SLICE]);
  // The full plan with verbose: outcome lines, never the plan itself.
  const verbose = JSON.stringify(await shownOf({ verbose: true }));
  expect([verbose.includes('It works.'), verbose.includes('Show all of it'), verbose.includes('## Acceptance'), verbose.includes('Build it')]).toEqual([true, true, false, false]);
  expect(JSON.stringify(await shownOf({ state: 'planned' }))).not.toContain('It works.');
  // An active slice shows how long its step has run since its earliest open dispatch (a dual review has two); a planned one with an open dispatch shows none.
  engine.conn.db.exec(`UPDATE slices SET state = 'active' WHERE id = '${String(a)}';
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('run-a', '${String(a)}', 'x', '{}', 'running', 1, 1), ('run-b', '${String(b)}', 'x', '{}', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at) VALUES
      ('d-a1', 'run-a', 'review', 'agent', 1, 'running', 2, 2), ('d-a2', 'run-a', 'review-rival', 'agent', 1, 'running', 30, 30), ('d-b', 'run-b', 'build', 'agent', 1, 'running', 5, 5)`);
  expect(sliceField((await shownOf({}))[0], 'stepElapsedMs')).toEqual([40, undefined, undefined]);
  // A state filter narrows the slices, never the counts.
  const [planned] = await shownOf({ state: 'planned' });
  expect([countsOf(planned), sliceField(planned)]).toEqual([{ ...none, planned: 2, active: 1 }, [b, c]]);
  // A released slice drops out of the compact list but still counts; a held completed one stays in it.
  engine.conn.db.exec(`UPDATE slices SET state = 'released' WHERE id = '${String(c)}';
    UPDATE slices SET state = 'completed', hold_code = 'merge_failed', hold_message = 'Merge failed', hold_since = 5 WHERE id = '${String(b)}'`);
  const [settled] = await shownOf({});
  expect([countsOf(settled), sliceField(settled)]).toEqual([{ ...none, active: 1, completed: 1, released: 1 }, [a, b]]);
});

test('chat_history pages the chat newest last under a limit clamped to 200, back through more.before, and refuses a cursor on a search', async () => {
  const engine = await leadEngine(async () => undefined);
  const add = engine.conn.db.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'assistant_message', ?, 1, 1)`);
  engine.conn.transaction(() => { for (let n = 1; n <= 205; n += 1) add.run(engine.lead, `k${n}`, n, JSON.stringify({ text: `m${n}` })); });
  type Page = { items: { ordinal: number }[]; more: { before: number } | null };
  const page = async (args: Record<string, unknown>) => {
    const { items, more } = await asLead(engine, 'chat_history', args) as unknown as Page;
    return { ordinals: items.map((item) => item.ordinal), more };
  };

  const latest = await page({});
  expect([latest.ordinals.length, latest.ordinals.at(-1), latest.more]).toEqual([50, 205, { before: 156 }]);
  const capped = await page({ limit: 10_000 });
  expect([capped.ordinals.length, capped.more]).toEqual([200, { before: 6 }]);
  expect(await page({ limit: 3, before: 6 })).toEqual({ ordinals: [3, 4, 5], more: { before: 3 } });
  expect(await page({ before: 3 })).toEqual({ ordinals: [1, 2], more: null });
  await expect(asLead(engine, 'chat_history', { query: 'm1', before: 6 })).rejects.toThrow('not a search');
});

test('slice save keeps only a valid plan of a planned slice, syncing its checks (by key) and tasks with it in one write', async () => {
  const engine = await leadEngine(async () => undefined);
  new RoadmapStore(engine.conn, () => 1).addMilestone({ id: OLD, code: 'M7', title: 'Old', position: 1 });
  const save = (args: Record<string, unknown>) => asLead(engine, 'slice', { action: 'save', title: 'A', milestoneId: OLD, ...args });
  const parts = (sliceId: string) => ({
    checks: engine.conn.prepare('SELECT id, check_key AS key, position FROM acceptance_checks WHERE slice_id = ? ORDER BY position').all(sliceId) as { id: number; key: string }[],
    tasks: engine.conn.prepare('SELECT text, done FROM slice_checklist WHERE slice_id = ? ORDER BY position').all(sliceId),
  });

  await expect(save({ plan: '## Outcome\nIt works.' })).rejects.toThrow(/The plan is not saved: .*Acceptance.*Simpler because/);
  // A workflow is one the host has sent, or none is saved.
  await expect(save({ plan: PLAN, workflowSlug: 'docs' })).rejects.toThrow('the host has not sent its workflows yet');
  await engine.session.receive({ type: 'snapshot.workflows', workflows: [DELIVERY, { ...DELIVERY, id: 'wf-docs', slug: 'docs' }], catalog: [] });
  await expect(save({ plan: PLAN, workflowSlug: 'nope' })).rejects.toThrow('No workflow nope: give one of delivery, docs');
  expect(engine.conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 0 });

  const { sliceId, checks, tasks } = await save({ plan: plan(['a', 'b'], ['Read', 'Write']), workflowSlug: 'docs' }) as { sliceId: string; checks: number; tasks: number };
  expect([checks, tasks]).toEqual([2, 2]);
  const first = parts(sliceId);
  engine.conn.prepare("UPDATE slice_checklist SET done = 1 WHERE slice_id = ?").run(sliceId);

  const revision = (): number => (engine.conn.prepare('SELECT revision FROM slices WHERE id = ?').get(sliceId) as { revision: number }).revision;
  const edit = (args: Record<string, unknown>) => save({ sliceId, revision: revision(), ...args });
  const stored = () => ({ ...parts(sliceId), revision: revision() });
  const before = stored();
  const changed = { sliceId, plan: plan(['z'], ['Other']), deps: [] };
  await expect(save(changed)).rejects.toThrow(/needs its revision: read it with `roadmap` "slice" first/);
  await expect(save({ ...changed, revision: before.revision + 1 })).rejects.toThrow(/revision/i);
  expect(stored()).toEqual(before);

  // Check b moves first and keeps its row (its runs stay its own), a goes, c comes; the changed task starts undone.
  await edit({ plan: plan(['b', 'c'], ['Read', 'Rewrite', 'Ship']) });
  expect(revision()).toBe(before.revision + 1);
  expect(parts(sliceId)).toEqual({
    checks: [{ id: first.checks[1]?.id, key: 'b', position: 1 }, { id: expect.any(Number), key: 'c', position: 2 }],
    tasks: [{ text: 'Read', done: 1 }, { text: 'Rewrite', done: 0 }, { text: 'Ship', done: 0 }],
  });
  // The workflow it was given stands through an edit that names none, and '' puts it back to its kind's.
  const workflow = () => engine.conn.prepare('SELECT workflow_slug AS slug FROM slices WHERE id = ?').get(sliceId);
  expect(workflow()).toEqual({ slug: 'docs' });
  await edit({ plan: plan(['b', 'c'], ['Read', 'Rewrite', 'Ship']), workflowSlug: '' });
  expect(workflow()).toEqual({ slug: null });
  // null, through the tool's schema, clears it as '' does.
  await edit({ plan: plan(['b', 'c'], ['Read', 'Rewrite', 'Ship']), workflowSlug: 'docs' });
  await edit({ plan: plan(['b', 'c'], ['Read', 'Rewrite', 'Ship']), workflowSlug: null });
  expect(workflow()).toEqual({ slug: null });

  engine.conn.prepare("UPDATE slices SET state = 'queued' WHERE id = ?").run(sliceId);
  await expect(edit({ plan: plan(['d'], []) })).rejects.toThrow(/is queued: only a planned slice can be changed/);
  expect(parts(sliceId).checks.map((check) => check.key)).toEqual(['b', 'c']);
});

test('slice save_batch plans 1 to 25 slices atomically: keys name batch slices before or after, ids name existing ones, any fault writes nothing', async () => {
  const engine = await leadEngine(async () => undefined);
  new RoadmapStore(engine.conn, () => 1).addMilestone({ id: OLD, code: 'M7', title: 'Old', position: 1 });
  new RoadmapStore(engine.conn, () => 1).addSlice({ id: SLICE, milestoneId: OLD, title: 'Existing', position: 1 });
  await engine.session.receive({ type: 'snapshot.workflows', workflows: [DELIVERY], catalog: [] });
  const item = (key: string, deps?: string[], extra: Record<string, unknown> = {}) => ({ key, title: key, plan: PLAN, ...(deps === undefined ? {} : { deps }), ...extra });
  const batch = (slices: unknown[], extra: Record<string, unknown> = {}) => asLead(engine, 'slice', { action: 'save_batch', milestoneId: OLD, slices, ...extra });
  const count = (sql: string) => (engine.conn.prepare(sql).get() as { n: number }).n;
  const rows = () => [count('SELECT count(*) AS n FROM slices'), count('SELECT count(*) AS n FROM slice_dependencies'), count('SELECT count(*) AS n FROM acceptance_checks'), count('SELECT count(*) AS n FROM slice_checklist')];
  const refused: [string, unknown[], Record<string, unknown>?][] = [
    ['key a is used twice', [item('a'), item('a')]],
    ['deps make a cycle among a', [item('a', ['a'])]],
    ['deps make a cycle among a, b, c', [item('a', ['c']), item('b', ['a']), item('c', ['b']), item('d')]],
    ['no key of the batch and are no slice id: ghost', [item('a', ['ghost'])]],
    [`deps name no slice of this project: ${NO_SLICE}`, [item('a'), item('b', ['a', NO_SLICE])]],
    ['No milestone 00000000-0000-4000-8000-0000000000ff', [item('a')], { milestoneId: '00000000-0000-4000-8000-0000000000ff' }],
    ['slices[1]: The plan', [item('a'), item('b', undefined, { plan: '## Outcome\nIt works.' })]],
    ['No workflow nope', [item('a'), item('b', undefined, { workflowSlug: 'nope' })]],
  ];
  for (const [message, slices, extra] of refused) {
    await expect(batch(slices, extra), message).rejects.toThrow(message);
    expect(rows(), message).toEqual([1, 0, 0, 0]);
  }

  // b waits on a later slice (c) and on an existing one; c waits on a.
  const { slices } = await batch([item('b', ['c', SLICE]), item('a'), item('c', ['a'], { workflowSlug: 'delivery' })]) as { slices: { key: string; sliceId: string }[] };
  expect(slices.map((each) => each.key)).toEqual(['b', 'a', 'c']);
  const id = (key: string) => slices.find((each) => each.key === key)?.sliceId;
  const deps = engine.conn.prepare('SELECT slice_id AS s, depends_on_id AS d FROM slice_dependencies ORDER BY s, d').all();
  expect(deps).toEqual(expect.arrayContaining([{ s: id('b'), d: id('c') }, { s: id('b'), d: SLICE }, { s: id('c'), d: id('a') }]));
  expect(deps).toHaveLength(3);
  expect(rows()).toEqual([4, 3, 3, 3]);
  expect(engine.conn.prepare('SELECT title FROM slices WHERE milestone_id = ? ORDER BY position').all(OLD).map((row) => (row as { title: string }).title)).toEqual(['Existing', 'b', 'a', 'c']);
});

test('slice save_batch answers each wave and warns only on a serial chain of 5 or more; roadmap reads cover the milestone across batches', async () => {
  const engine = await leadEngine(async () => undefined);
  new RoadmapStore(engine.conn, () => 1).addMilestone({ id: OLD, code: 'M7', title: 'Old', position: 1 });
  type Saved = { slices: { sliceId: string; wave: number }[]; parallelism: Record<string, unknown> };
  const chain = async (length: number, after: string[] = []) => await asLead(engine, 'slice', { action: 'save_batch', milestoneId: OLD,
    slices: Array.from({ length }, (_, at) => ({ key: `k${at}`, title: `S${at}`, plan: PLAN, deps: at === 0 ? after : [`k${at - 1}`] })) }) as Saved;

  const four = await chain(4);
  expect(four.slices.map((slice) => slice.wave)).toEqual([1, 2, 3, 4]);
  expect(four.parallelism).toEqual({ scope: 'batch', sliceCount: 4, waves: 4, maxParallel: 1, isSerialChain: true });
  // A dep on an earlier batch's slice does not shift this batch's waves, but does extend the milestone's.
  const five = await chain(5, [four.slices[3]!.sliceId]);
  expect(five.slices.map((slice) => slice.wave)).toEqual([1, 2, 3, 4, 5]);
  expect(five.parallelism).toEqual({ scope: 'batch', sliceCount: 5, waves: 5, maxParallel: 1, isSerialChain: true, warning: expect.stringContaining('side by side') });

  const whole = { waves: 9, maxParallel: 1, isSerialChain: true };
  expect(await asLead(engine, 'roadmap', { action: 'milestone', milestoneId: OLD })).toMatchObject({ parallelism: whole });
  for (const verbose of [false, true]) {
    expect(await asLead(engine, 'roadmap', { action: 'status', verbose })).toMatchObject({ milestones: [{ parallelism: whole }] });
  }
});

test('slice save_batch in a Lead turn posts every created slice on the turn\'s roadmap card, and a refused batch posts none', async () => {
  const outcomes: { ok: boolean; value?: unknown }[] = [];
  const engine = await leadEngine(async ({ tools, token }) => {
    const batch = async (slices: unknown[]) => outcomes.push(await tools.call(token, 'slice', { action: 'save_batch', milestoneId: OLD, slices }));
    await batch([{ key: 'a', title: 'A', plan: PLAN }, { key: 'a', title: 'A again', plan: PLAN }]);
    await batch([{ key: 'b', title: 'B', plan: PLAN, deps: ['a'], workflowSlug: 'docs' }, { key: 'a', title: 'A', plan: PLAN }]);
  });
  new RoadmapStore(engine.conn, () => 1).addMilestone({ id: OLD, code: 'M7', title: 'Old', position: 1 });
  await engine.session.receive({ type: 'snapshot.workflows', workflows: [DELIVERY, { ...DELIVERY, id: 'wf-docs', slug: 'docs' }], catalog: [] });
  const cards = async () => RPC_CATALOG['chat.transcript'].output.parse(await rpc(engine, 'chat.transcript', { sessionId: engine.lead })).items
    ?.filter((item) => item.kind === 'roadmap_changes');

  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Plan the wave' });

  expect(outcomes.map(({ ok }) => ok)).toEqual([false, true]);
  const id = (key: string) => (outcomes[1]?.value as { slices: { key: string; sliceId: string }[] }).slices.find((each) => each.key === key)?.sliceId;
  expect(await cards()).toEqual([expect.objectContaining({
    milestones: [],
    slices: [
      { sliceId: id('b'), milestoneId: OLD, op: 'created', title: 'B', workflowSlug: 'docs' },
      { sliceId: id('a'), milestoneId: OLD, op: 'created', title: 'A', workflowSlug: 'feature' },
    ],
  })]);
});

test('milestone save and slice save post one roadmap_changes item per turn: created stays created, saving by id is an edit, outside a turn the write stands', async () => {
  const ids: Record<string, string> = {};
  const engine = await leadEngine(async ({ tools, token }) => {
    const call = async (name: string, args: Readonly<Record<string, unknown>>) => {
      const outcome = await tools.call(token, name, args);
      if (!outcome.ok) throw new Error(outcome.error);
      return outcome.value as { milestoneId?: string; sliceId?: string; revision?: number };
    };
    ids.views = (await call('milestone', { action: 'save', title: 'Views' })).milestoneId ?? '';
    await call('milestone', { action: 'save', milestoneId: ids.views, revision: 1, title: 'Views v2' });
    const { revision } = await call('roadmap', { action: 'milestone', milestoneId: OLD });
    await call('milestone', { action: 'save', milestoneId: OLD, revision, title: 'Old renamed' });
    ids.a = (await call('slice', { action: 'save', title: 'A', milestoneId: ids.views, plan: PLAN })).sliceId ?? '';
    await call('slice', { action: 'save', sliceId: ids.a, revision: 1, title: 'A2', kind: 'docs', plan: PLAN });
    await call('slice', { action: 'save', sliceId: SLICE, revision: 1, title: 'Board v2', plan: PLAN });
  });
  new RoadmapStore(engine.conn, () => 1).addMilestone({ id: OLD, code: 'M7', title: 'Old', position: 1 });
  new RoadmapStore(engine.conn, () => 1).addSlice({ id: SLICE, milestoneId: OLD, title: 'Board', position: 1 });
  const cards = async () => RPC_CATALOG['chat.transcript'].output.parse(await rpc(engine, 'chat.transcript', { sessionId: engine.lead })).items
    ?.filter((item) => item.kind === 'roadmap_changes');

  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Plan the views' });

  expect(await cards()).toEqual([expect.objectContaining({
    kind: 'roadmap_changes',
    milestones: [
      { milestoneId: ids.views, op: 'created', code: 'M8', title: 'Views v2' },
      { milestoneId: OLD, op: 'edited', code: 'M7', title: 'Old renamed' },
    ],
    slices: [
      { sliceId: ids.a, milestoneId: ids.views, op: 'created', title: 'A2', workflowSlug: 'docs' },
      { sliceId: SLICE, milestoneId: OLD, op: 'edited', title: 'Board v2', workflowSlug: 'feature' },
    ],
  })]);
  await expect(asLead(engine, 'slice', { action: 'save', sliceId: SLICE, revision: 2, title: 'Later', plan: PLAN })).resolves.toEqual({ sliceId: SLICE, checks: 1, tasks: 1 });
  expect(engine.conn.prepare('SELECT title FROM slices WHERE id = ?').get(SLICE)).toEqual({ title: 'Later' });
  expect(await cards()).toHaveLength(1);
  // A card's live view names exactly the ids its item lists.
  const sub = { type: 'view.sub', subId: 's1', view: { name: 'roadmapScope', projectId: 'p1', sliceIds: [SLICE], milestoneIds: [OLD] } };
  expect(viewSub.parse(sub)).toEqual(sub);
  expect(() => viewSub.parse({ ...sub, view: { ...sub.view, sliceIds: ['not-an-id'] } })).toThrow();
  const scope = {
    milestones: [{ milestoneId: OLD, code: 'M7', title: 'Old', position: 1, status: 'active',
      stateCounts: { total: 1, planned: 1, queued: 0, active: 0, waitingOwner: 0, stopped: 0, held: 0, completed: 0, released: 0 } }],
    slices: [{ sliceId: SLICE, milestoneId: OLD, position: 1, title: 'Board', state: 'planned', hold: null, nextRetryAt: null, workflowSlug: 'feature',
      currentStep: null, outcome: 'It works.', steps: [{ name: 'build', type: 'build', status: 'pending' }], checks: { met: 0, total: 2 },
      timing: { createdAt: 1, startedAt: null, endedAt: null, mergeMs: null, currentStepStartedAt: null } }],
  };
  const patch = { type: 'view.patch', subId: 's1', rev: 1, view: { name: 'roadmapScope', value: scope } };
  expect(viewPatch.parse(patch)).toEqual(patch);
  const broken = { ...scope, slices: [{ ...scope.slices[0], steps: [{ name: 'build', type: 'build', status: 'bogus' }] }] };
  expect(() => viewPatch.parse({ ...patch, view: { name: 'roadmapScope', value: broken } })).toThrow();
});

test('slice_run revert adds a valid plan with its checks and tasks, shown as a created slice on the turn\'s roadmap card', async () => {
  let revert = '';
  const engine = await leadEngine(async ({ tools, token }) => {
    const outcome = await tools.call(token, 'slice_run', { action: 'revert', sliceId: SLICE });
    revert = outcome.ok ? (outcome.value as { sliceId: string }).sliceId : String(outcome.error);
  });
  new RoadmapStore(engine.conn, () => 1).addMilestone({ id: OLD, code: 'M7', title: 'Old', position: 1 });
  new RoadmapStore(engine.conn, () => 1).addSlice({ id: SLICE, milestoneId: OLD, title: 'Board', position: 1 });
  engine.conn.db.exec(`UPDATE slices SET state = 'completed', landed_from = 'aaa111', landed_to = 'bbb222', landed_paths_json = '["web/board.ts"]' WHERE id = '${SLICE}'`);

  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Revert the board' });

  const added = engine.conn.prepare('SELECT spec_markdown AS plan, lanes_json AS lanes FROM slices WHERE id = ?').get(revert) as { plan: string; lanes: string };
  expect(validatePlan(added.plan)).toEqual({ ok: true, checks: 2, tasks: 2 });
  expect(added.plan).toContain('## Lanes\n\nIt landed on main as aaa111..bbb222, changing:\n- web/board.ts');
  expect(added.lanes).toBe('["web/board.ts"]');
  // What the owner reads is plain words: the slice's id stays with the technical tasks
  expect(added.plan.slice(0, added.plan.indexOf('## Lanes'))).not.toContain(SLICE);
  expect(added.plan).toContain('The changes made by "Board" are taken back out');
  expect(engine.conn.prepare('SELECT check_key AS key, proof FROM acceptance_checks WHERE slice_id = ? ORDER BY position').all(revert))
    .toEqual([{ key: 'reverted', proof: 'tests' }, { key: 'check-passes', proof: 'tests' }]);
  expect(engine.conn.prepare('SELECT text FROM slice_checklist WHERE slice_id = ? ORDER BY position').all(revert))
    .toEqual([{ text: `Revert aaa111..bbb222 (slice ${SLICE}), keeping the work merged since` }, { text: 'Run the project check' }]);
  const cards = RPC_CATALOG['chat.transcript'].output.parse(await rpc(engine, 'chat.transcript', { sessionId: engine.lead })).items?.filter((item) => item.kind === 'roadmap_changes');
  expect(cards).toEqual([expect.objectContaining({
    milestones: [], slices: [{ sliceId: revert, milestoneId: OLD, op: 'created', title: 'Revert: Board', workflowSlug: 'revert' }],
  })]);
});

test('slice move moves only a planned slice, and never into or out of a shipped milestone', async () => {
  const engine = await leadEngine(async () => undefined);
  const roadmap = new RoadmapStore(engine.conn, () => 1);
  const NEW = '00000000-0000-4000-8000-0000000000a2';
  roadmap.addMilestone({ id: OLD, code: 'M7', title: 'Old', position: 1 });
  roadmap.addMilestone({ id: NEW, code: 'M8', title: 'New', position: 2 });
  roadmap.addSlice({ id: SLICE, milestoneId: OLD, title: 'Shipped', position: 1 });
  roadmap.addSlice({ id: NO_SLICE, milestoneId: NEW, title: 'Next', position: 1 });
  const move = (sliceId: string, to: string) => asLead(engine, 'slice', { action: 'move', sliceId, milestoneId: to });
  const place = () => engine.conn.prepare('SELECT milestone_id AS m FROM slices ORDER BY id').all();

  engine.conn.db.exec(`UPDATE slices SET state = 'queued' WHERE id = '${NO_SLICE}'`);
  await expect(move(NO_SLICE, OLD)).rejects.toThrow(`Slice ${NO_SLICE} is queued: only a planned slice can be moved`);
  engine.conn.db.exec(`UPDATE slices SET state = 'released' WHERE id = '${SLICE}'; UPDATE slices SET state = 'planned' WHERE id = '${NO_SLICE}'`);
  await expect(move(NO_SLICE, OLD)).rejects.toThrow(`Milestone ${OLD} is shipped`);
  expect(place()).toEqual([{ m: OLD }, { m: NEW }]);
});

test('milestone and slice attach only a saved record inside records/ (symlinks followed), replace its note, and detach one whose file is gone', async () => {
  const engine = await leadEngine(async () => undefined);
  const roadmap = new RoadmapStore(engine.conn, () => 1);
  roadmap.addMilestone({ id: OLD, code: 'M7', title: 'Old', position: 1 });
  roadmap.addSlice({ id: SLICE, milestoneId: OLD, title: 'Board', position: 1 });
  const records = join(engine.dir, 'records');
  mkdirSync(join(records, 'designs'), { recursive: true });
  writeFileSync(join(records, 'designs', 'board.html'), '<main>board</main>');
  writeFileSync(join(engine.dir, 'secret.html'), 'outside');
  symlinkSync(join(engine.dir, 'secret.html'), join(records, 'designs', 'leak.html'));
  const attached = () => engine.conn.prepare('SELECT path, note, slice_id AS s, milestone_id AS m FROM record_attachments ORDER BY id').all();

  expect(await asLead(engine, 'milestone', { action: 'attach', milestoneId: OLD, path: 'designs/board.html' }))
    .toEqual({ milestoneId: OLD, path: 'designs/board.html', attached: true });
  await asLead(engine, 'slice', { action: 'attach', sliceId: SLICE, path: 'designs/board.html', note: 'Header only' });
  await asLead(engine, 'slice', { action: 'attach', sliceId: SLICE, path: 'designs/board.html', note: 'Header and rail' }); // the note is replaced, not added
  expect(attached()).toEqual([{ path: 'designs/board.html', note: '', s: null, m: OLD }, { path: 'designs/board.html', note: 'Header and rail', s: SLICE, m: null }]);

  // missing, climbing, linked out of records/, or not a record at all: refused before anything is written
  await expect(asLead(engine, 'slice', { action: 'attach', sliceId: SLICE, path: 'designs/nope.html' })).rejects.toThrow('no saved record at designs/nope.html');
  await expect(asLead(engine, 'slice', { action: 'attach', sliceId: SLICE, path: 'designs/leak.html' })).rejects.toThrow('no saved record at designs/leak.html');
  await expect(asLead(engine, 'slice', { action: 'attach', sliceId: SLICE, path: 'designs/../secret.html' })).rejects.toThrow('expected record path');
  await expect(asLead(engine, 'slice', { action: 'attach', sliceId: SLICE, path: 'designs/board.html', note: 'x'.repeat(281) })).rejects.toThrow('note of at most 280');
  expect(attached()).toHaveLength(2);

  rmSync(join(records, 'designs', 'board.html'));
  expect(await asLead(engine, 'slice', { action: 'detach', sliceId: SLICE, path: 'designs/board.html' })).toEqual({ sliceId: SLICE, path: 'designs/board.html', attached: false });
  await asLead(engine, 'milestone', { action: 'detach', milestoneId: OLD, path: 'designs/board.html' });
  await expect(asLead(engine, 'milestone', { action: 'detach', milestoneId: OLD, path: 'designs/board.html' })).rejects.toThrow('is not attached');
  expect(attached()).toEqual([]);
});

test('a turn nets each entity\'s roadmap changes: created then removed is dropped, edited then removed is removed, removed then created is edited', () => {
  const written: { key: string; payload: unknown }[] = [];
  const records = { item: (_turn: number, key: string, _kind: string, payload: unknown) => void written.push({ key, payload }) } as unknown as SessionRecords;
  const stream = new TurnStream(records, 7, () => 0);
  const slice = (sliceId: string, op: RoadmapChange['op'], title: string): RoadmapChange =>
    ({ sessionUpdate: 'roadmap_change', entity: 'slice', sliceId, milestoneId: OLD, op, title });
  for (const change of [slice('x', 'created', 'X'), slice('y', 'edited', 'Y'), slice('z', 'removed', 'Z'), slice('x', 'removed', 'X'),
    slice('y', 'removed', 'Y'), slice('z', 'created', 'Z2')]) stream.update(change);

  expect(new Set(written.map(({ key }) => key))).toEqual(new Set(['roadmap_changes:7']));
  expect(written.at(-1)?.payload).toEqual({
    sessionUpdate: 'roadmap_changes', milestones: [],
    slices: [expect.objectContaining({ sliceId: 'y', op: 'removed', title: 'Y' }), expect.objectContaining({ sliceId: 'z', op: 'edited', title: 'Z2' })],
  });
});

test('an approval card runs once, on the owner\'s click, never settled by another card or a plain message, and Lead\'s next turn is told how it went; the session settles host calls and its drain refuses those waiting', async () => {
  const OTHER = '00000000-0000-4000-8000-000000000002';
  let asked: unknown = null;
  const engine = await leadEngine(async ({ tools, token }) => {
    asked ??= [await tools.call(token, 'slice', { action: 'remove', sliceId: SLICE }), await tools.call(token, 'slice', { action: 'remove', sliceId: OTHER })];
  });
  new RoadmapStore(engine.conn, () => 1).addMilestone({ id: OLD, title: 'Views', position: 1 });
  new RoadmapStore(engine.conn, () => 1).addSlice({ id: SLICE, milestoneId: OLD, title: 'Board', position: 1 });
  new RoadmapStore(engine.conn, () => 1).addSlice({ id: OTHER, milestoneId: OLD, title: 'Inbox', position: 2 });
  const slices = () => engine.conn.prepare('SELECT id FROM slices').all();
  const cards = () => engine.conn.prepare(`SELECT json_extract(payload_json, '$.title') AS title, json_extract(payload_json, '$.state') AS state,
    json_extract(payload_json, '$.approval.settledAt') AS settledAt FROM items WHERE kind = 'question' ORDER BY ordinal`).all() as { title: string; state: string; settledAt: number | null }[];

  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Drop the board and the inbox' });
  expect(asked).toMatchObject([{ ok: true, value: { awaitingOwner: true } }, { ok: true, value: { awaitingOwner: true } }]);
  expect(slices()).toHaveLength(2);
  const [card = '', other = ''] = cards().map(({ title }) => title);

  await engine.send({ kind: 'answer', sessionId: engine.lead, answers: { [card]: 'Remove slice' } });
  expect(slices()).toEqual([{ id: OTHER }]);
  expect(engine.prompts[1]).toBe('The owner approved, and Relay ran:\n- slice remove: removed');
  expect(cards()[1]).toEqual({ title: other, state: 'open', settledAt: null });

  // A host-backed tool sends its call at once and waits for the server's reply, which the session hands to the bridge by callId.
  const reply = async (type: 'host.call' | 'preview.command', call: () => Promise<unknown>, answer: (callId: number) => unknown): Promise<unknown> => {
    const sent = engine.next(type);
    const outcome = call().catch((error: unknown) => ({ error: (error as Error).message }));
    const { callId } = (await sent) as { callId: number };
    await engine.session.receive(answer(callId));
    return outcome;
  };
  const failed = { code: 'failed', message: 'no' };
  const inbox = (after?: unknown) => asLead(engine, 'chat', { action: 'inbox', ...(after ? { after } : {}) });
  expect(await reply('host.call', inbox, (callId) => ({ type: 'host.error', callId, error: failed })))
    .toMatchObject({ incomplete: true, items: [{ sessionId: engine.lead }], counts: { high: 1, normal: 0, low: 0 } });

  engine.conn.db.exec(`
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at)
      WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<102)
      SELECT 'r'||n, 'Run', '{}', 'failed', 'thinking', 1, n, n FROM rows;
    INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until)
      SELECT 'playbook', id, 'Failed:'||ended_at, 1000+ended_at FROM runs WHERE ended_at>51`);
  const hostPage = parityPage();
  const readPage = async (after: unknown, input: unknown, output: unknown) => {
    const page = await reply('host.call', () => inbox(after), (callId) => ({
      type: 'host.answer', callId, answer: { name: 'host.inbox', output },
    }));
    expect(engine.sent.findLast((message) => message.type === 'host.call')?.call).toEqual({ name: 'host.inbox', input });
    return JSON.parse(JSON.stringify(page)) as { more: { source: string }[]; items: InboxItem[]; snoozed: { item: InboxItem; until: number }[] };
  };
  const first = await readPage(undefined, {}, hostPage);
  expect(first).toMatchObject({ incomplete: false, counts: { high: 56 }, hostCounts: hostPage.counts });
  expect(first.items).toHaveLength(52);
  expect(first.snoozed).toHaveLength(51);
  expect(first.items).toContainEqual(expect.objectContaining({ projectId: 'p1', sessionId: engine.lead }));
  const cursor = (source: string) => {
    const entry = first.more.find((entry) => entry.source === source);
    if (!entry) throw new Error('Missing Inbox cursor for ' + source);
    return entry;
  };
  expect(await inbox(cursor('failedPlaybook'))).toMatchObject({ items: [{ entityId: 'r1' }], snoozed: [], more: [] });
  expect(await inbox(cursor('snoozed'))).toMatchObject({ items: [], snoozed: [{ item: { entityId: 'r102' }, until: 1102 }], more: [] });
  const later = await readPage(cursor('hostSnoozed'), { snoozedAfter: hostPage.snoozedNext }, parityPage(0, 1));
  expect(later).toMatchObject({ items: [], more: [] });
  const snoozed = [first.snoozed.at(-1)!, ...later.snoozed];
  const items = [first.items[0]!];
  let page = first;
  for (let index = 1; index < hostPage.counts.open; index++) {
    const after = page.more.find((entry) => entry.source === 'host');
    expect(after).toBeDefined();
    page = await readPage(after, { after: parityPage(index - 1).next }, parityPage(index));
    expect(page.snoozed).toEqual([]);
    expect(page.more).toHaveLength(index + 1 < hostPage.counts.open ? 1 : 0);
    items.push(...page.items);
  }
  const destinations = [...items, ...snoozed.map(({ item }) => item)].map(inboxDestination);
  expect({ items, snoozed, destinations }).toEqual({
    ...PARITY_DECISIONS, items: PARITY_DECISIONS.items.map(item => item.prNumber ? { ...item, subtitle: '' } : item),
  });

  const review = parityPage(2);
  const entry = review.items[0]!;
  const trusted = { id: 'team', at: '1', g: 1, author: { login: 'ana', role: 'team' }, body: 'Please rename' };
  const evidence = {
    kind: 'github_review', focusId: 'outside', groups: [{ kind: 'thread', path: 'private-path' }, { kind: 'comment' }],
    items: [
      trusted, { id: 'unknown', at: '2', g: 1, author: { login: 'unknown' }, body: 'unverified' },
      { id: 'outside', at: '3', g: 0, author: { login: 'guest', role: 'outsider' }, body: 'outside text' },
    ],
  };
  const redacted = await readPage(cursor('host'), { after: hostPage.next }, {
    ...review, items: [{ ...entry, item: { ...entry.item, subtitle: 'guest: “outside text” · outside title' }, evidence }],
  });
  expect(redacted.items).toEqual([{
    ...items[2], evidence: { kind: 'github_review', partial: true, groups: [{ kind: 'comment' }], items: [{ ...trusted, g: 0 }] },
  }]);

  // A plain message, sent while that card is open, neither answers nor approves it: it stays open, runs nothing, and the owner's click still runs it.
  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'What next?' });
  expect(engine.prompts[2]).toBe('What next?');
  expect(cards()[1]).toEqual({ title: other, state: 'open', settledAt: null });
  expect(slices()).toEqual([{ id: OTHER }]);
  await engine.send({ kind: 'answer', sessionId: engine.lead, answers: { [other]: 'Remove slice' } });
  expect(slices()).toEqual([]);
  expect(cards()[1]).toEqual({ title: other, state: 'answered', settledAt: expect.any(Number) });
  expect(engine.prompts[3]).toBe('The owner approved, and Relay ran:\n- slice remove: removed');

  const status = {
  state: 'running', surface: 'web', capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities, config: null, url: null, pinned: false, services: [],
  adapter: 'web-process', target: null, targets: [],
};
  const setCores = () => asLead(engine, 'project', { action: 'set_setting', setting: 'governorReservedCores', value: '1' });
  expect(await reply('host.call', setCores,
    (callId) => ({ type: 'host.answer', callId, answer: { name: 'global.settings.set', output: { ok: true } } }))).toEqual({ set: 'governorReservedCores' });
  expect(await reply('host.call', setCores, (callId) => ({ type: 'host.error', callId, error: failed })))
    .toEqual({ error: expect.stringContaining('no') });
  expect(await reply('preview.command', () => asLead(engine, 'preview_read', { action: 'status' }),
    (callId) => ({ type: 'preview.answer', callId, answer: { tool: 'status', output: status } }))).toMatchObject({ state: 'running' });
  expect(await reply('preview.command', () => asLead(engine, 'preview_read', { action: 'status' }), (callId) => ({ type: 'preview.error', callId, error: failed })))
    .toEqual({ error: expect.stringContaining('no') });
  const waiting = asLead(engine, 'preview_read', { action: 'status' });
  const refused = expect(waiting).rejects.toThrow('The engine is draining');
  await engine.session.drain();
  await refused;
  // Once draining, Lead's tools reach no procedure: the database is closing.
  await expect(engine.session.answer('chat.inbox', { op: 'snoozeChecks' })).rejects.toThrow('The engine is draining');
});

test('a steer while an approved card runs is folded into the turn it approved, which then prompts Lead once with both', async () => {
  let asked = false;
  const engine = await leadEngine(async ({ tools, token }) => {
    if (!asked) asked = (await tools.call(token, 'project', { action: 'remove', work: 'later', data: 'keep' })).ok;
  });
  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Remove the project' });
  const card = engine.conn.prepare("SELECT json_extract(payload_json, '$.title') AS title FROM items WHERE kind = 'question'").get() as { title: string };

  // The owner's click runs the removal on the host; while it waits, the owner steers.
  const removing = engine.next('host.call');
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: engine.lead, answers: { [card.title]: 'Remove project' } });
  const { callId } = (await removing) as { callId: number };
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: engine.lead, text: 'Also tidy up' });
  const [steer] = (await rpc(engine, 'chat.queue', { op: 'list', sessionId: engine.lead })).queued;
  await rpc(engine, 'chat.queue', { op: 'steerNow', sessionId: engine.lead, turnId: steer?.turnId ?? 0 });
  await new Promise(setImmediate); // the steer is settled before the host answers
  await engine.session.receive({ type: 'host.answer', callId, answer: { name: 'global.projects.remove', output: { ok: true } } });
  await engine.idle();

  expect(engine.prompts).toHaveLength(2);
  expect(engine.prompts[1]).toMatch(/^The owner approved, and Relay ran:\n- project remove: removed\n\n[\s\S]*Also tidy up/);
  expect(engine.conn.prepare('SELECT state FROM turns WHERE session_id = ? ORDER BY ordinal').all(engine.lead)).toEqual([{ state: 'done' }, { state: 'done' }]);
});

test('a queued follow-up cannot skip a question asked after it was sent, even after the queue moves it to the transcript tail', async () => {
  const engine = await leadEngine(async ({ tools, token }) => {
    if (engine.prompts.length !== 1) return;
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: engine.lead, text: 'Also fix X' });
    await tools.call(token, 'ask_user', { questions: [{ question: 'A or B?' }] });
  });
  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Plan the views' });
  expect(engine.prompts).toHaveLength(2);
  expect(engine.conn.prepare("SELECT id FROM sessions WHERE state = 'needs_user'").all()).toEqual([{ id: engine.lead }]);
});

test('a plain owner message supersedes prior open non-approval ask_user cards as skipped while approval cards stay open through plain and dequeued messages, and answered mid-turn settle on the card and reach Lead once its turn ends', async () => {
  const OTHER = '00000000-0000-4000-8000-000000000002';
  let prompted = 0;
  let release = (): void => undefined;
  const engine = await leadEngine(async ({ tools, token }) => {
    prompted += 1;
    // An ask_user wizard is one card, the approvals of the next turn another.
    if (prompted === 1) await tools.call(token, 'ask_user', { questions: [{ question: 'Which view?', options: ['Needs', 'Board'] }, { question: 'Anything else?' }] });
    if (prompted === 2) {
      await tools.call(token, 'slice', { action: 'remove', sliceId: SLICE });
      await tools.call(token, 'slice_run', { action: 'settle', decision: 'switch', milestoneId: OLD });
    }
    // The third turn is held: what the owner does meanwhile is done while Lead is still replying.
    if (prompted === 3) await new Promise<void>((resolve) => (release = resolve));
  });
  const roadmap = new RoadmapStore(engine.conn, () => 1);
  roadmap.addMilestone({ id: OLD, title: 'Views', position: 1 });
  roadmap.addSlice({ id: SLICE, milestoneId: OLD, title: 'Board', position: 1 });
  roadmap.addSlice({ id: OTHER, milestoneId: OLD, title: 'Inbox', position: 2 });
  const { conn, lead } = engine;
  const cards = () => (conn.prepare(`SELECT json_extract(payload_json, '$.title') AS title, json_extract(payload_json, '$.state') AS state,
    json_extract(payload_json, '$.answer') AS answer, json_extract(payload_json, '$.approval.settledAt') AS settledAt FROM items WHERE kind = 'question' ORDER BY ordinal`)
    .all() as { title: string; state: string; answer: string | null; settledAt: number | null }[]);
  const slices = () => conn.prepare('SELECT id FROM slices ORDER BY id').all();
  const queued = async () => (await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued.map((message) => message.text);
  const bubbles = async () => ((await rpc(engine, 'chat.transcript', { sessionId: lead })).items ?? [])
    .flatMap((item) => (item.kind === 'user_message' ? [item.text] : []));

  await engine.send({ kind: 'message', sessionId: lead, text: 'Tidy the views' });
  // A plain message supersedes prior open non-approval ask_user cards as skipped; it creates the two approval cards in its reply.
  await engine.send({ kind: 'message', sessionId: lead, text: 'Before that, what is left?' });
  const [, , removeCard = '', retryCard = ''] = cards().map(({ title }) => title);
  expect(cards().map(({ state, settledAt }) => ({ state, settledAt }))).toEqual([
    { state: 'skipped', settledAt: null },
    { state: 'skipped', settledAt: null },
    { state: 'open', settledAt: null },
    { state: 'open', settledAt: null },
  ]);
  expect(slices()).toHaveLength(2);
  expect(engine.pipeline).toEqual([]);

  const holding = rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Keep going' }).then(() => engine.idle());
  await vi.waitFor(() => expect(prompted).toBe(3));
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Never mind this' });
  const [dequeued] = (await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued;
  await rpc(engine, 'chat.queue', { op: 'remove', sessionId: lead, turnId: dequeued?.turnId ?? 0 });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'And then this' });
  // Approval cards stay open through plain and queued-then-removed messages.
  expect(cards().map(({ state }) => state)).toEqual(['skipped', 'skipped', 'open', 'open']);

  // Answered while Lead's turn still runs: open approval cards settle on themselves at once, and their answers stay out of the editable queue.
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers: { [removeCard]: 'Remove slice' } });
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers: { [retryCard]: 'Cancel' } });
  // Already-skipped ask_user cards stay skipped when an old answer arrives.
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers: { 'Which view?': 'Needs' } });
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers: { 'decision-7': 'Ship the board first' } });
  expect(cards()).toEqual([
    { title: 'Which view?', state: 'skipped', answer: null, settledAt: null },
    { title: 'Anything else?', state: 'skipped', answer: null, settledAt: null },
    { title: removeCard, state: 'answered', answer: 'Remove slice', settledAt: null },
    { title: retryCard, state: 'answered', answer: 'Cancel', settledAt: null },
  ]);
  expect(await queued()).toEqual(['And then this']); // mid-turn-panel-answer-not-queued-prose
  for (const turnId of (conn.prepare("SELECT id FROM turns WHERE source = 'answer'").all() as { id: number }[]).map(({ id }) => id)) {
    await expect(rpc(engine, 'chat.queue', { op: 'edit', sessionId: lead, turnId, text: 'x', attachments: [] })).rejects.toThrow('already been sent');
    await expect(rpc(engine, 'chat.queue', { op: 'steerNow', sessionId: lead, turnId })).rejects.toThrow('already been sent');
    await expect(rpc(engine, 'chat.queue', { op: 'remove', sessionId: lead, turnId })).rejects.toThrow('already been sent');
  }
  expect(slices()).toHaveLength(2);

  // Once the turn ends: the plain message runs nothing approved; the answers then go to Lead together, the approved card run once (input-panels-remain-actionable).
  release();
  await holding;
  await engine.idle();
  expect(engine.prompts.slice(3)).toHaveLength(2);
  expect(engine.prompts[3]).toBe('And then this');
  const answered = engine.prompts[4] ?? '';
  expect(answered).toMatch(/^The owner approved, and Relay ran:\n- slice remove: removed\n\n/);
  expect(answered).toContain(`${retryCard}\nAnswer: Cancel`);
  expect(answered).toContain('Which view?\nAnswer: Needs');
  expect(answered).not.toContain('Anything else?');
  expect(answered).toContain('decision-7\nAnswer: Ship the board first');
  expect(answered).not.toContain(`${removeCard}\nAnswer`);
  expect(slices()).toEqual([{ id: OTHER }]);
  expect(engine.pipeline).toEqual([]); // the cancelled retry ran nothing
  expect(cards().map(({ state, answer }) => ({ state, answer }))).toEqual([
    { state: 'skipped', answer: null },
    { state: 'skipped', answer: null },
    { state: 'answered', answer: 'Remove slice — removed' },
    { state: 'answered', answer: 'Cancel' },
  ]);
  expect(await bubbles()).toEqual([
    'Tidy the views', 'Before that, what is left?', 'Keep going', 'And then this',
    `${removeCard}\nAnswer: Remove slice`,
    `${retryCard}\nAnswer: Cancel`,
    'Which view?\nAnswer: Needs',
    'decision-7\nAnswer: Ship the board first',
  ]);
  expect(await queued()).toEqual([]);

  // Only the latest ordinary message can be retried or edited, even after visible answers.
  const turnOf = (where: string): number => (conn.prepare(`SELECT max(id) AS id FROM turns WHERE ${where}`).get() as { id: number }).id;
  const answerTurn = turnOf("source = 'answer'");
  const lastMessage = turnOf("source = 'owner'");
  expect(answerTurn).toBeGreaterThan(lastMessage);
  await expect(rpc(engine, 'chat.retry', { sessionId: lead, turnId: answerTurn })).rejects.toThrow('Only the latest message can be retried or edited');
  await expect(rpc(engine, 'chat.edit', { sessionId: lead, turnId: answerTurn, text: 'x', attachments: [] })).rejects.toThrow('Only the latest message can be retried or edited');
  await rpc(engine, 'chat.edit', { sessionId: lead, turnId: lastMessage, text: 'And then that', attachments: [] });
  await engine.idle();
  // The edit starts a fresh runner thread, so its prompt carries the conversation over and ends with the edited text.
  expect(engine.prompts.at(-1)).toMatch(/\n\nAnd then that$/);
});

test('one click on duplicate same-title approval cards runs only the newest, once; the older one settles as its target is gone', async () => {
  let prompted = 0;
  const engine = await leadEngine(async ({ tools, token }) => {
    prompted += 1;
    if (prompted > 1) return;
    await tools.call(token, 'slice', { action: 'remove', sliceId: SLICE });
    await tools.call(token, 'slice', { action: 'remove', sliceId: SLICE });
  });
  const roadmap = new RoadmapStore(engine.conn, () => 1);
  roadmap.addMilestone({ id: OLD, title: 'Views', position: 1 });
  roadmap.addSlice({ id: SLICE, milestoneId: OLD, title: 'Board', position: 1 });
  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Tidy the views' });
  const cards = () => engine.conn.prepare(`SELECT json_extract(payload_json, '$.title') AS title, json_extract(payload_json, '$.state') AS state,
    json_extract(payload_json, '$.answer') AS answer, json_extract(payload_json, '$.approval.settledAt') IS NOT NULL AS claimed FROM items WHERE kind = 'question' ORDER BY ordinal`).all() as { title: string; state: string; answer: string | null; claimed: number }[];
  const [title, ...rest] = [...new Set(cards().map((card) => card.title))];
  expect({ cards: cards().length, rest }).toEqual({ cards: 2, rest: [] });

  // chat.send settles the newest card; the answer turn settles again (settleQuestions) and runs approvals (executeApproval).
  await engine.send({ kind: 'answer', sessionId: engine.lead, answers: { [title ?? '']: 'Remove slice' } });
  // The older card is claimed as settled (never run) once the slice it would remove is gone.
  expect(cards().map(({ state, answer, claimed }) => ({ state, answer, claimed }))).toEqual([
    { state: 'settled', answer: 'Already removed', claimed: 1 }, { state: 'answered', answer: 'Remove slice — removed', claimed: 1 },
  ]);
  expect(engine.prompts.at(-1)).toMatch(/^The owner approved, and Relay ran:\n- slice remove: removed/);
  expect(engine.prompts.join('\n').match(/slice remove: /g)).toHaveLength(1);
  // An answer message that settled no card runs none.
  await expect(engine.approve(new Set([903]))).resolves.toEqual({ note: '', ran: [] });
});

/** A value of a type other than `schema`'s, to see the check name the field and what it got. */
const wrongFor = (schema: JsonSchema): unknown => ([schema.type].flat().includes('string') ? 7 : 'text');

/** The issues a refused call lists, one per line, or null when the call fits. */
const issues = (name: string, args: unknown): string[] | null =>
  validateToolArgs(name, args)?.split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2)) ?? null;

test('every registered tool publishes a strict object schema with its fields, and validateToolArgs holds calls to exactly that schema', () => {
  const tools = Object.entries(TOOL_REGISTRY);
  expect(tools.filter(([, tool]) => Object.keys(tool.inputSchema.properties ?? {}).length === 0).map(([name]) => name).sort()).toEqual(NO_ARGUMENTS);
  for (const [name, { description, inputSchema }] of tools) {
    expect(description.trim(), name).not.toBe('');
    expect(inputSchema, name).toMatchObject({ type: 'object', additionalProperties: false });
    const required = inputSchema.required ?? [];
    const fields = Object.entries(inputSchema.properties ?? {});
    expect(required.filter((key) => !fields.some(([field]) => field === key)), name).toEqual([]);
    const missing = required.map((key) => `${key}: missing`);
    expect(issues(name, {}), name).toEqual(required.length === 0 && !inputSchema.oneOf ? null : expect.arrayContaining(missing));
    expect(issues(name, []), name).toEqual(['arguments: expected object, got array']);
    expect(validateToolArgs(name, { nope: 1 }), name).toContain('nope: unknown field');
    for (const [field, schema] of fields) {
      expect(validateToolArgs(name, { [field]: wrongFor(schema) }), `${name}.${field}`).toContain(`${field}: expected ${[schema.type].flat().join(' or ')}, got `);
    }
  }
  expect(issues('ask_user', { questions: [{ question: 'Go?', options: 'Yes' }] })).toEqual(['questions[0].options: expected array, got string']);
});

test('artifact show_file, write_report and save_design put canonical turn_artifact notices in the turn', async () => {
  let turn = true;
  const engine = await leadEngine(async ({ tools, token }) => {
    if (!turn) return;
    turn = false;
    const call = async (name: string, args: Readonly<Record<string, unknown>>) => {
      const outcome = await tools.call(token, name, args);
      if (!outcome.ok) throw new Error(outcome.error);
    };
    await call('artifact', { action: 'show_file', path: 'docs/guide.txt:7' });
    await call('artifact', { action: 'show_file', path: 'README.md' });
    await call('artifact', { action: 'write_report', title: 'Audit', markdown: '# Audit' });
    await call('artifact', { action: 'save_design', title: 'Home page', html: '<h1>Home</h1>' });
    await call('artifact', { action: 'show_file', path: 'designs/home-page.html' });
    await call('artifact', { action: 'show_file', path: 'reports/audit.md', title: 'The audit' });
  });
  const notices = () => engine.conn.prepare(`SELECT json_extract(payload_json, '$.text') AS text, json_extract(payload_json, '$.state') AS state
    FROM items WHERE session_id = ? AND kind = 'notice' AND json_extract(payload_json, '$.noticeKind') = 'turn_artifact' ORDER BY ordinal`).all(engine.lead)
    .map((row) => ({ ...(JSON.parse(String(row.text)) as object), state: row.state }));

  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Show and keep what you found' });

  expect(notices()).toEqual([
    { type: 'file', path: 'docs/guide.txt', line: 7, state: null },
    { type: 'file', path: 'README.md', state: null },
    { type: 'report', title: 'Audit', path: 'reports/audit.md', state: null },
    { type: 'design', title: 'Home page', path: 'designs/home-page.html', state: null },
    { type: 'design', title: 'Home page', path: 'designs/home-page.html', state: null },
    { type: 'report', title: 'The audit', path: 'reports/audit.md', state: null },
  ]);

  // with no turn under way, nothing can be shown, but reports and designs are still kept
  await expect(asLead(engine, 'artifact', { action: 'show_file', path: 'README.md' })).rejects.toThrow('show_file is only for a chat turn under way');
  // a record that is missing, or named through `.`/`..` segments (even ones staying inside), is refused before any card
  await expect(asLead(engine, 'artifact', { action: 'show_file', path: 'designs/nope.html' })).rejects.toThrow('no saved record at designs/nope.html');
  await expect(asLead(engine, 'artifact', { action: 'show_file', path: 'reports/../../secret.md' })).rejects.toThrow('no saved record');
  await expect(asLead(engine, 'artifact', { action: 'show_file', path: 'designs/../designs/home-page.html' })).rejects.toThrow('no saved record');
  // a folder paired with the other record's extension is a repo file, not a record
  await expect(asLead(engine, 'artifact', { action: 'show_file', path: 'reports/page.html' })).rejects.toThrow('show_file is only for a chat turn under way');
  await expect(asLead(engine, 'artifact', { action: 'write_report', title: 'Later', markdown: 'x' })).resolves.toEqual({ path: 'reports/later.md' });
  await expect(asLead(engine, 'artifact', { action: 'save_design', title: 'Later', html: 'x' })).resolves.toEqual({ path: 'designs/later.html' });
  expect(notices()).toHaveLength(6);
});

test('files_read and files list the project\'s files and write Living Docs through the owner\'s procedures, an edit by path keeping what it leaves out, and show_file opens a saved doc or upload', async () => {
  const engine = await leadEngine(async ({ tools, token }) => {
    for (const path of ['docs/rules.md', 'uploads/photo.png']) {
      const outcome = await tools.call(token, 'artifact', { action: 'show_file', path });
      if (!outcome.ok) throw new Error(outcome.error);
    }
  });
  await asLead(engine, 'files', { action: 'save_doc', title: 'Rules', body: 'Be plain', summary: 'House rules', alwaysInclude: true });
  await asLead(engine, 'files', { action: 'save_doc', path: 'docs/rules.md', title: 'Rules', body: 'Changed' });
  expect(await asLead(engine, 'files_read', { action: 'read_doc', path: 'docs/rules.md' })).toMatchObject({ summary: 'House rules', alwaysInclude: true, body: 'Changed' });
  // a path with no doc yet starts it with no summary, on demand
  expect(await asLead(engine, 'files', { action: 'save_doc', path: 'docs/fresh.md', title: 'Fresh', body: 'x' })).toMatchObject({ path: 'docs/fresh.md', summary: '', alwaysInclude: false });
  mkdirSync(join(engine.dir, 'uploads'), { recursive: true });
  writeFileSync(join(engine.dir, 'uploads', 'photo.png'), 'png');
  const listed = async (args: Record<string, unknown>) => ((await asLead(engine, 'files_read', { action: 'list', ...args })).files as { path: string }[]).map((file) => file.path).sort();
  expect([await listed({}), await listed({ kind: 'upload' })]).toEqual([['docs/fresh.md', 'docs/rules.md', 'uploads/photo.png'], ['uploads/photo.png']]);
  await expect(asLead(engine, 'files', { action: 'save_doc', path: 'reports/x.md', title: 'X', body: 'y' })).rejects.toThrow('not a Living Doc');
  await expect(asLead(engine, 'artifact', { action: 'show_file', path: 'docs/nope.md' })).rejects.toThrow('no saved record at docs/nope.md');

  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Show the rules' });
  const shown = engine.conn.prepare(`SELECT json_extract(payload_json, '$.text') AS text FROM items WHERE session_id = ? AND kind = 'notice'
    AND json_extract(payload_json, '$.noticeKind') = 'turn_artifact' ORDER BY ordinal`).all(engine.lead).map((row) => JSON.parse(String(row.text)) as object);
  expect(shown).toEqual([{ type: 'doc', title: 'Rules', path: 'docs/rules.md' }, { type: 'upload', title: 'Photo', path: 'uploads/photo.png' }]);
});

test('artifact visual_qa keeps each capture under records/qa and shows it on the turn\'s card, opens qa/*.png with show_file (never through ".."), and works outside a turn', async () => {
  const png = Buffer.from('png');
  const closed = vi.fn();
  const driver: BrowserDriver = {
    open: () => Promise.resolve({
      setViewport: () => Promise.resolve(), load: () => Promise.resolve(), evaluate: () => Promise.resolve([]), screenshot: () => Promise.resolve(png),
      drainErrors: () => [{ kind: 'console_error', detail: 'boom' }], close: () => Promise.resolve(void closed()),
    }),
  };
  let turn = true;
  let shot: Record<string, unknown> = {};
  const engine = await leadEngine(async ({ tools, token }) => {
    if (!turn) return;
    turn = false;
    const call = async (args: Readonly<Record<string, unknown>>) => {
      const outcome = await tools.call(token, 'artifact', args);
      if (!outcome.ok) throw new Error(outcome.error);
      return outcome.value as Record<string, unknown>;
    };
    shot = await call({ action: 'visual_qa', target: 'page.html', title: 'Home', viewports: ['mobile'], tints: ['dark'] });
    await call({ action: 'show_file', path: 'qa/home-mobile-dark.png' });
    await call({ action: 'show_file', path: 'qa/annotated.jpg' });
  }, driver);
  writeFileSync(join(engine.dir, 'page.html'), '<main>hi</main>');
  mkdirSync(join(engine.dir, 'records', 'qa'), { recursive: true });
  writeFileSync(join(engine.dir, 'records', 'qa', 'annotated.jpg'), 'jpg');
  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Check the page' });

  expect(shot).toEqual({
    ok: true, captures: [{ viewport: 'mobile', tint: 'dark', path: 'qa/home-mobile-dark.png' }],
    issues: [{ kind: 'console_error', viewport: null, tint: null, selector: '', detail: 'boom' }],
  });
  expect(existsSync(join(engine.dir, 'records', 'qa', 'home-mobile-dark.png'))).toBe(true);
  const cards = engine.conn.prepare(`SELECT json_extract(payload_json, '$.text') AS text FROM items
    WHERE session_id = ? AND kind = 'notice' AND json_extract(payload_json, '$.noticeKind') = 'turn_artifact' ORDER BY ordinal`).all(engine.lead).map((row) => JSON.parse(String(row.text)));
  expect(cards).toEqual([
    ...Array(2).fill({ type: 'screenshot', title: 'Home mobile dark', path: 'qa/home-mobile-dark.png' }),
    { type: 'screenshot', title: 'Annotated', path: 'qa/annotated.jpg' },
  ]);

  // outside a chat turn nothing is shown, and the run still stands
  await expect(asLead(engine, 'artifact', { action: 'visual_qa', target: 'page.html', title: 'Home', viewports: ['mobile'] })).resolves.toMatchObject({ ok: true });
  await expect(asLead(engine, 'artifact', { action: 'show_file', path: 'qa/home-mobile-dark.png' })).rejects.toThrow('show_file is only for a chat turn under way');
  await expect(asLead(engine, 'artifact', { action: 'show_file', path: 'qa/../escape.png' })).rejects.toThrow('no saved record at qa/../escape.png');
  await expect(asLead(engine, 'artifact', { action: 'show_file', path: 'qa/missing.png' })).rejects.toThrow('no saved record');
  await expect(asLead(engine, 'artifact', { action: 'visual_qa', target: 'nope.html' })).resolves.toMatchObject({ ok: false, error: 'invalid_request' });

  // a saved design is checked where save_design kept it: the records, not the repo
  const { path } = await asLead(engine, 'artifact', { action: 'save_design', title: 'Board', html: '<main>board</main>' });
  expect(existsSync(join(engine.dir, String(path)))).toBe(false);
  await expect(asLead(engine, 'artifact', { action: 'visual_qa', target: path, viewports: ['desktop'] }))
    .resolves.toMatchObject({ ok: true, captures: [{ viewport: 'desktop', path: 'qa/board-desktop.png' }] });
  await expect(asLead(engine, 'artifact', { action: 'visual_qa', target: 'designs/../../page.html' })).resolves.toMatchObject({ ok: false, error: 'invalid_request' });
});

test('artifact visual_qa answers browser_unavailable as a result when no browser can start', async () => {
  const engine = await leadEngine(async () => undefined, { open: () => Promise.resolve({ unavailable: 'No Chromium is installed' }) });
  writeFileSync(join(engine.dir, 'page.html'), '<main>hi</main>');
  await expect(asLead(engine, 'artifact', { action: 'visual_qa', target: 'page.html' })).resolves.toEqual({ ok: false, error: 'browser_unavailable', detail: 'No Chromium is installed' });
});

test('a worker\'s visual_qa captures attach to the slice its dispatch builds (once, however often it runs); a chat\'s attach to none', async () => {
  const driver: BrowserDriver = {
    open: () => Promise.resolve({
      setViewport: () => Promise.resolve(), load: () => Promise.resolve(), evaluate: () => Promise.resolve([]), screenshot: () => Promise.resolve(Buffer.from('png')),
      drainErrors: () => [], close: () => Promise.resolve(),
    }),
  };
  let onWorker: RemoteCapture | undefined = (request) => Promise.resolve({ ok: true, captures: [{ viewport: 'desktop', tint: null, file: join(request.outDir, 'far-desktop.png') }], issues: [] });
  const engine = await leadEngine(async () => undefined, driver, { captureFor: () => onWorker });
  const roadmap = new RoadmapStore(engine.conn, () => 1);
  roadmap.addMilestone({ id: OLD, code: 'M7', title: 'Old', position: 1 });
  roadmap.addSlice({ id: SLICE, milestoneId: OLD, title: 'Board', position: 1 });
  engine.conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r1', '${SLICE}', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('d1', 'r1', 'build', 'agent', 'running', 1, 1)`);
  writeFileSync(join(engine.dir, 'page.html'), '<main>hi</main>');
  const tools = engine.tools();
  const shoot = (caller: Parameters<typeof tools.grant>[0]) =>
    tools.call(tools.grant(caller), 'artifact', { action: 'visual_qa', target: 'page.html', title: 'Home', viewports: ['mobile'], tints: ['dark'] });
  const attached = () => engine.conn.prepare('SELECT path, note FROM record_attachments WHERE slice_id = ?').all(SLICE);

  await shoot({ role: 'lead', sessionId: engine.lead, dispatchId: null });
  expect(attached()).toEqual([]);
  await shoot({ role: 'worker', sessionId: 'w', dispatchId: 'd1' as never });
  await shoot({ role: 'worker', sessionId: 'w', dispatchId: 'd1' as never });
  expect(attached()).toEqual([{ path: 'qa/home-mobile-dark.png', note: 'Visual QA' }]);

  // a step on a worker is captured there, and is refused rather than captured here once its turn is over
  engine.conn.db.exec("UPDATE step_dispatches SET worker_id = 'box' WHERE id = 'd1'");
  await expect(shoot({ role: 'worker', sessionId: 'w', dispatchId: 'd1' as never })).resolves.toMatchObject({ ok: true, value: { captures: [{ path: 'qa/far-desktop.png' }] } });
  onWorker = undefined;
  await expect(shoot({ role: 'worker', sessionId: 'w', dispatchId: 'd1' as never })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('The step has ended') });
  expect(attached()).toHaveLength(2);
});

test('architecture_read delegates straight to architecture.get with summary as default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-arch-read-'));
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  made.push({ remove: () => { conn.db.close(); rmSync(dir, { recursive: true, force: true }); } });
  const blobs = new BlobStore(join(dir, 'blobs'));
  const seen: { name: string; input: unknown }[] = [];
  const answer = { op: 'summary', head: { rev: 0 }, data: { moduleCount: 0 } };
  const assembled = assembleLeadTools({
    reminders: new ReminderEngine({ conn, blobs, now: () => 1 }),
    conn, blobs, repoDir: dir, recordsDir: join(dir, 'records'), post: () => true,
    snapshots: () => ({ workflows: null, quota: null, config: null }), now: () => 1,
    bridge: new HostBridge(() => undefined), projectId: 'p1',
    procedures: { answer: (name, input) => (seen.push({ name, input }), Promise.resolve(answer as never)) },
    worktrees: { remove: () => Promise.resolve(), toolsEnv: () => Promise.resolve({}) },
  });
  const tools = new ToolServer(assembled.handlers);
  const result = await tools.call(tools.grant({ role: 'lead', sessionId: 'lead', dispatchId: null }), 'architecture_read', {});
  expect(result).toEqual({ ok: true, value: answer });
  expect(seen).toEqual([{ name: 'architecture.get', input: { op: 'summary' } }]);
});

test('workspace start shows a card only for a new prototype, and a prototype handed to Lead can still be handed off or discarded', async () => {
  const sessionId = 'a0000000-0000-4000-8000-000000000001' as SessionId;
  let state: 'handed_to_lead' | 'handed_off' = 'handed_to_lead';
  const procedures: Pick<RpcHandlerMap, 'git.workspace'> = {
    'git.workspace': (input) => Promise.resolve(input.op === 'list'
      ? { op: 'list', workspaces: [{ sessionId, title: 'Map view', state, branch: 'pair/map-view', milestoneId: null, sliceId: null, createdAt: 1, handedOffAt: null, lockedForLeadAt: 2, discardedAt: null }] }
      : { op: 'start', sessionId, path: '/pair', branch: 'pair/map-view' }),
  };
  const shown: object[] = [];
  const { start } = workspaceTools(procedures, (_caller, made) => void shown.push(made))['workspace'] as Record<string, ToolHandler>;
  const caller = { sessionId: 'lead' } as Parameters<ToolHandler>[1];
  await start?.({ sessionId }, caller);
  expect(shown).toEqual([]);
  await start?.({ title: 'Map view', prompt: 'Draw it' }, caller);
  expect(shown).toEqual([{ sessionId, title: 'Map view', branch: 'pair/map-view' }]);

  await expect(workingWorkspaceTitle(procedures, { sessionId })).resolves.toBe('Map view');
  state = 'handed_off';
  await expect(workingWorkspaceTitle(procedures, { sessionId })).rejects.toThrow(/already handed off/);
});

describe('Lead chat handover tools', () => {
  const made: { remove: () => Promise<void> }[] = [];
  afterEach(async () => {
    for (const entry of made.splice(0).reverse()) await entry.remove();
  });

  const [OTHER, OLDER] = ['00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000c2'];
  const [FIRST, SECOND] = ['00000000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000f2'];
  const BRIEF = JSON.stringify({ focus: 'Ship it', decisions: 'SQLite', deferredRejected: 'None known', preferences: 'Terse', openQuestions: 'None known' });

  /** The Lead tools on a real engine session and `HandoverRunner`; only the brief writer's model is scripted. */
  function setup() {
    let runner: HandoverRunner | undefined;
    const engine = testEngine({}, undefined, undefined, undefined, undefined, undefined, (conn, blobs, recordsDir) => (runner = new HandoverRunner({
      conn, blobs, recordsDir,
      fork: {
        cwd: recordsDir, subscriptions: () => [subscription('claude', 0)],
        spawn: () => {
          const agent = mockRunner(0, {
            notification: () => undefined,
            request: (method) => {
              if (method === 'initialize') return Promise.resolve({ agentCapabilities: { loadSession: true } });
              if (method === 'session/new') return Promise.resolve({ sessionId: 'brief', configOptions: [{ id: 'model', category: 'model' }] });
              if (method !== 'session/prompt') return Promise.resolve({});
              agent.peer.notify('session/update', { sessionId: 'brief', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: BRIEF } } });
              return Promise.resolve({ stopReason: 'end_turn' });
            },
          });
          return agent.child;
        },
      },
      chat: { busy: () => false, dispose: () => Promise.resolve() },
      wakes: { isDelivering: () => false, notify: () => undefined },
      tools: { fence: () => () => undefined, revokeSession: () => undefined },
    })));
    made.push(engine);
    const { conn, blobs, dir, session } = engine;
    seedMigratedChat(conn, blobs, '');
    new ItemPayloads(conn, blobs).write(3, JSON.stringify({ text: `The zebra plan. ${'x'.repeat(5000)}` }));
    conn.db.exec(`UPDATE sessions SET model_id = 'opus';
    INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES
      ('${OTHER}', 'Researcher', 'claude', 'idle', 1, 1), ('${OLDER}', 'Lead history', 'claude', 'closed', 1, 1)`);
    const lead = assembleLeadTools({
      conn, blobs, repoDir: dir, recordsDir: `${dir}/records`, post: () => true, snapshots: () => ({ workflows: null, quota: null, config: null }),
      bridge: new HostBridge(() => undefined), projectId: 'p1', worktrees: { remove: () => Promise.resolve(), toolsEnv: () => Promise.resolve({}) },
      procedures: { answer: (name, input) => session.answer(name, input) },
      reminders: {} as never, handovers: runner as HandoverRunner,
    });
    const tools = new ToolServer(lead.handlers);
    const call = async (sessionId: string, tool: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const outcome = await tools.call(tools.grant({ role: 'lead', sessionId, dispatchId: null }), tool, args);
      if (!outcome.ok) throw new Error(outcome.error);
      return outcome.value;
    };
    /** A turn of `source` in flight on the Lead chat; answers its end. */
    const turn = (id: number, source: string): (() => void) => {
      conn.prepare("INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (?, ?, ?, ?, 'running', 30)").run(id, LEAD_CHAT, id, source);
      return () => void conn.prepare("UPDATE turns SET state = 'done' WHERE id = ?").run(id);
    };
    return { conn, call, turn, idle: () => (runner as HandoverRunner).idle(LEAD_CHAT) };
  }

  interface Status { readonly handover: { phase: string; requestId: string | null; successorId: string | null; health?: { freshAfter?: number } }; readonly draftRevision: number }

  test('Lead hands its own chat over once its reply ends, and the successor reads the brief and only its predecessor', async () => {
    const { conn, call, turn, idle } = setup();
    const status = async () => (await call(LEAD_CHAT, 'chat', { action: 'handover_status', chatId: LEAD_CHAT })) as Status;
    const start = (requestId: string, previousRequestId: string | null) =>
      call(LEAD_CHAT, 'chat', { action: 'handover_start', chatId: LEAD_CHAT, requestId, previousRequestId, draftRevision: 0 });

    await call(LEAD_CHAT, 'chat', { action: 'handover_suggestion', chatId: LEAD_CHAT, choice: 'not_now' });
    expect((await status()).handover.health?.freshAfter).toBe(42 + 24 * 60 * 60 * 1000);

    const wakeDone = turn(2, 'system');
    await expect(start(FIRST, null)).rejects.toThrow('a turn the owner asked for');
    wakeDone();
    const done = turn(3, 'owner');
    await start(FIRST, null);
    expect(await status()).toMatchObject({ draftRevision: 0, handover: { phase: 'preparing', requestId: FIRST } });
    await call(LEAD_CHAT, 'chat', { action: 'handover_cancel', chatId: LEAD_CHAT, requestId: FIRST });
    expect((await status()).handover.phase).toBe('cancelled');
    await start(SECOND, FIRST);
    done();
    idle();
    await waitUntil(() => conn.db.prepare("SELECT 1 FROM lead_handover WHERE phase = 'committed'").get() !== undefined);
    const successor = (await status()).handover.successorId as string;

    expect(await call(successor, 'chat', { action: 'handover_read', chatId: successor }))
      .toMatchObject({ from: LEAD_CHAT, sourceMode: 'transcript', text: expect.stringContaining('Ship it') as unknown });
    // The predecessor's long answer is held in blobs/: both the page and the search read it.
    expect(JSON.stringify(await call(successor, 'chat_history', { previousSessionId: LEAD_CHAT }))).toContain('The zebra plan.');
    expect(await call(successor, 'chat_history', { previousSessionId: LEAD_CHAT, query: 'zebra' })).toMatchObject({ total: 1 });

    // Not an older hop, an unrelated chat, one this project does not hold, nor from any chat but the successor.
    conn.prepare("INSERT INTO lead_handover (source, request, phase, started_at, finished_at, target, brief_id, source_mode) VALUES (?, 'r', 'committed', 1, 2, ?, 1, 'fork')").run(OLDER, LEAD_CHAT);
    for (const [caller, previousSessionId] of [[successor, OLDER], [successor, OTHER], [successor, FIRST], [LEAD_CHAT, successor], [OTHER, LEAD_CHAT]] as const) {
      await expect(call(caller, 'chat_history', { previousSessionId, query: 'zebra' })).rejects.toThrow('the chat this one took over from');
    }
  });
});
