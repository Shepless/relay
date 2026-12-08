import {
  DEFAULT_VERSION, EMPTY_CAPABILITIES, TOOL_REGISTRY, validateToolArgs, type JsonSchema, type SessionId, type Subscription, type Workflow,
} from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { mockRunner } from '../acp/fixture';
import { JsonRpcPeer } from '../acp/rpc';
import type { RunnerProcess } from '../acp/session';
import { ChatRunner, serveLoopback, ToolServer } from '../index';
import { rpc, testEngine } from '../views/fixture';
import { leadTools } from './lead-tools';

/** The built relay-mcp program (`dist/`, made by `npm run build` before the tests in `npm run check`). */
const RELAY_MCP = join(dirname(fileURLToPath(import.meta.url)), '../../../../dist/relay-mcp.mjs');

const made: { remove: () => void }[] = [];
afterEach(() => made.splice(0).forEach((engine) => engine.remove()));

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

/**
 * An engine whose chats run in memory with the ToolServer `main.ts` builds (`leadTools`, served on loopback), its
 * primary Lead chat open on `opus`. Each runner keeps the relay-mcp server it is given in `session/new` (and its token),
 * as the real one does, records each prompt it is sent and runs it through `onPrompt`.
 */
async function leadEngine(onPrompt: (turn: Turn) => Promise<void>) {
  let runner: ChatRunner | null = null;
  const prompts: string[] = [];
  const opened: { method: string; relayMcp: McpServer }[] = [];
  const spawnRunner = (): RunnerProcess => {
    let relayMcp: McpServer = { name: '', command: '', args: [], env: [] };
    const live = mockRunner(6000, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'initialize') return { agentCapabilities: { loadSession: true } };
        if (method === 'session/new' || method === 'session/load') {
          relayMcp = (params as { mcpServers: McpServer[] }).mcpServers[0] ?? relayMcp;
          opened.push({ method, relayMcp });
          return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
        }
        if (method !== 'session/prompt') return {};
        prompts.push((params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
        const token = relayMcp.env.find((entry) => entry.name === 'RELAY_TOOL_TOKEN')?.value ?? '';
        await onPrompt({ tools: toolsAt.server as ToolServer, token, relayMcp, peer: live.peer });
        return { stopReason: 'end_turn' };
      },
    });
    return live.child;
  };
  const toolsAt: { server: ToolServer | null; url: string; mcpCommand: string[] } = { server: null, url: '', mcpCommand: [process.execPath, RELAY_MCP] };
  const engine = testEngine({}, undefined, (conn, blobs) => {
    const knowledge = { dir: '/no-knowledge', repoDir: '/no-repo' };
    const post = (sessionId: string, update: Readonly<Record<string, unknown>>): boolean => (runner as unknown as ChatRunner).post(sessionId, update);
    toolsAt.server = new ToolServer(leadTools({
      conn, blobs, knowledge, recordsDir: '/no-records', post, snapshots: () => engine.session.snapshots, now: () => 42,
    }));
    runner = new ChatRunner({
      conn, blobs, spawn: spawnRunner, cwd: '/project', now: () => 42, subscriptions: () => null,
      tools: toolsAt as { server: ToolServer; url: string; mcpCommand: string[] }, agents: () => engine.session.snapshots.agents,
    });
    return runner;
  });
  made.push(engine);
  const loopback = await serveLoopback(toolsAt.server as unknown as ToolServer);
  toolsAt.url = loopback.url;
  made.push({ remove: () => void loopback.close() });
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: 'opus' });
  const lead = sessionId as SessionId;
  const send = async (input: Parameters<typeof rpc<'chat.send'>>[2]): Promise<void> => {
    await rpc(engine, 'chat.send', input);
    await (runner as unknown as ChatRunner).sent(lead);
  };
  const stop = (): Promise<void> => (runner as unknown as ChatRunner).stopped(lead);
  return { ...engine, lead, send, stop, prompts, opened, tools: () => toolsAt.server as ToolServer };
}

/** relay-mcp started as a runner starts the server `session/new` named, spoken to over its stdio; ended with the test. */
function startMcp(server: McpServer): JsonRpcPeer {
  const env = { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) };
  const child = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
  made.push({ remove: () => child.kill() });
  return new JsonRpcPeer(child.stdout, child.stdin, { request: () => null, notification: () => undefined });
}

/** What an MCP `tools/call` answered, its text read back as the JSON relay-mcp wrote. */
const mcpCall = async (mcp: JsonRpcPeer, name: string, args: Readonly<Record<string, unknown>> = {}): Promise<unknown> => {
  const answer = (await mcp.request('tools/call', { name, arguments: args })) as { content: { text: string }[]; isError: boolean };
  return answer.isError ? { error: answer.content[0]?.text } : JSON.parse(answer.content[0]?.text ?? 'null');
};

const LEAD_AGENT = { name: 'Lead', role: 'lead', instructions: 'Plan in slices.', readOnly: false, tools: [], knowledgePacks: [] };
const CLAUDE: Subscription = {
  id: 'claude', label: 'Claude', providerKey: 'claude', launch: { command: 'claude-code-acp', args: [], env: {} }, status: 'ready',
  lastError: null, lastProbedAt: null, auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
  capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [],
};
const DELIVERY: Workflow = {
  id: 'wf-delivery', builtIn: true, slug: 'delivery', title: 'Delivery', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', steps: [],
};

/** The option the engine picks for a runner's ACP permission request about `toolCall`: 'yes' allowed, 'no' refused. */
const permission = async (peer: JsonRpcPeer, toolCall: Readonly<Record<string, unknown>>) => {
  const answer = await peer.request('session/request_permission', {
    toolCall, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
  });
  return (answer as { outcome: { optionId?: string } }).outcome.optionId;
};

/** How runners name a Relay tool in a permission request, as v2 measured them (`src/runtime/sessions/access.test.ts`). */
const RELAY_CALLS = [
  { kind: 'other', title: 'relay: ask_user' }, { title: 'mcp__relay__ask_user' }, { kind: 'other', title: 'Run mcp_relay_ask_user' },
  { title: 'relay.ask_user' }, { title: 'relay/ask_user' }, { kind: 'other', title: 'ask_user (relay MCP Server)' },
  { kind: 'other', title: 'Ask User', _meta: { claudeCode: { toolName: 'mcp__relay__ask_user' } } },
];
/** What a Lead's runner must never be let do: change or run anything, call a tool that is not Relay's, or pass one off as Relay's. */
const REFUSED_CALLS = [
  { kind: 'edit', title: 'Edit src/a.ts' }, { kind: 'execute', title: 'rm -rf /' }, { kind: 'other', title: 'mcp__github__create_pr' },
  {}, { kind: 'other', title: 'relay: rm_everything' }, { kind: 'execute', title: 'relay: roadmap_status' },
  { kind: 'edit', title: 'relay: slice_save' }, { kind: 'edit', title: 'Edit', _meta: { claudeCode: { toolName: 'mcp__relay__slice_save' } } },
  { kind: 'other', title: 'relay status' },
];

const LEAD_TOOLS = ['ai_tools', 'agent_read', 'ask_user', 'roadmap_status', 'roadmap_item', 'slice_save', 'milestone_save', 'decision_save', 'chat_history', 'show_file',
  'write_report', 'save_design', 'propose_note', 'propose_knowledge', 'knowledge_get', 'efficiency_report'];

test('a fresh Lead session\'s real relay-mcp lists its Relay tools and serves the host\'s AI tools, while its runner may still only look', async () => {
  let listed: { name: string; description: string; inputSchema: JsonSchema }[] = [];
  let hostTools: unknown = null;
  let agents: unknown = null;
  let allowed: unknown[] = [];
  let refused: unknown[] = [];
  let badKind: unknown = null;
  let single: unknown = null;
  let badQuestions: unknown = null;
  const engine = await leadEngine(async ({ tools, token, relayMcp, peer }) => {
    const mcp = startMcp(relayMcp);
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'runner', version: '1' } });
    listed = ((await mcp.request('tools/list', {})) as { tools: typeof listed }).tools;
    hostTools = await mcpCall(mcp, 'ai_tools');
    agents = await mcpCall(mcp, 'agent_read');
    allowed = await Promise.all([{ kind: 'read' }, ...RELAY_CALLS].map((call) => permission(peer, call)));
    refused = await Promise.all(REFUSED_CALLS.map((call) => permission(peer, call)));
    badKind = await tools.call(token, 'slice_save', { title: 'A', plan: 'B', kind: 'hotfix', milestoneId: 'M1' });
    single = await tools.call(token, 'ask_user', { question: 'Go?', options: ['Yes', 'No'] });
    badQuestions = await mcpCall(mcp, 'ask_user', { questions: 'bad' });
  });
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [CLAUDE] } });
  await engine.session.receive({ type: 'snapshot.workflows', workflows: [DELIVERY], catalog: [] });
  await engine.session.receive({ type: 'snapshot.agents', agents: [LEAD_AGENT] });

  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Plan the views' });

  expect(listed.map((tool) => tool.name).sort()).toEqual([...LEAD_TOOLS].sort());
  // relay-mcp publishes each tool's registry schema verbatim, so the runner sees what its calls are checked against
  for (const { name, description, inputSchema } of listed) expect({ description, inputSchema }, name).toEqual({ description: TOOL_REGISTRY[name]?.description, inputSchema: TOOL_REGISTRY[name]?.inputSchema });
  expect(badQuestions).toEqual({ error: 'questions: expected array, got string' });
  expect(hostTools).toEqual({ subscriptions: [CLAUDE], workflows: [DELIVERY] });
  expect(agents).toEqual({ agents: [{ name: 'Lead', role: 'lead', readOnly: false }] });
  expect(allowed).toEqual(allowed.map(() => 'yes'));
  expect(refused).toEqual(REFUSED_CALLS.map(() => 'no'));
  expect(badKind).toEqual({ ok: false, error: 'kind: expected one of feature, bugfix, docs, revert, spike, got "hotfix"' });
  expect(single).toEqual({ ok: true, value: expect.objectContaining({ asked: 1 }) });
  // Default-deny still holds for everyone else: a worker gets neither the chat-only tools nor, looking only, any change.
  const tools = engine.tools();
  const worker = (readOnly: boolean) => tools.list(tools.grant({ role: 'worker', readOnly, sessionId: 'w', dispatchId: null }))?.map((tool) => tool.name);
  expect(worker(false)).toEqual(expect.not.arrayContaining(['slice_save', 'milestone_save', 'decision_save', 'show_file']));
  expect(worker(true)?.sort()).toEqual(['chat_history', 'efficiency_report', 'knowledge_get', 'roadmap_item', 'roadmap_status']);
});

test('every Lead session, new or loaded, is given relay-mcp with its own token and logs its Relay tools without it; only the fresh thread is told Lead\'s role', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  try {
    const engine = await leadEngine(async () => undefined);
    await engine.session.receive({ type: 'snapshot.agents', agents: [LEAD_AGENT] });

    await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Plan the views' });
    await engine.stop();
    await engine.send({ kind: 'message', sessionId: engine.lead, text: 'And the board' });

    const logged = info.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(engine.opened.map(({ method }) => method)).toEqual(['session/new', 'session/load']);
    const tokens = engine.opened.map(({ relayMcp }) => relayMcp.env.find((entry) => entry.name === 'RELAY_TOOL_TOKEN')?.value ?? '');
    for (const { relayMcp } of engine.opened) expect(relayMcp).toMatchObject({ name: 'relay', env: expect.arrayContaining([{ name: 'RELAY_TOOL_URL', value: expect.any(String) }]) });
    expect(new Set(tokens).size).toBe(2);
    for (const token of tokens) {
      expect(token).not.toBe('');
      expect(logged).not.toContain(token);
    }
    const lines = [...logged.matchAll(/lead session \S+ started on \S+ with relay-mcp tools: (.*)/g)].map((match) => match[1]?.split(', ') ?? []);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toEqual(expect.arrayContaining(['ai_tools', 'agent_read', 'ask_user']));
    const [first, second] = engine.prompts;
    expect(first).toContain('.claude/workflows/');
    expect(first).toContain(`${LEAD_AGENT.instructions}\n\nPlan the views`);
    expect(second).toBe('And the board');
  } finally {
    info.mockRestore();
  }
});

test('ask_user puts a live question card in the chat, the chat needs the owner, and the owner\'s answers settle it', async () => {
  const outcomes: unknown[] = [];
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
  });
  const { conn, lead, sent } = engine;
  const questions = () => conn.prepare(`SELECT json_extract(payload_json, '$.title') AS title, json_extract(payload_json, '$.questionKind') AS kind,
      json_extract(payload_json, '$.state') AS state, json_extract(payload_json, '$.answer') AS answer
    FROM items WHERE session_id = ? AND kind = 'question' ORDER BY ordinal`).all(lead);

  await engine.send({ kind: 'message', sessionId: lead, text: 'Plan the views' });

  expect(outcomes).toEqual([expect.objectContaining({ asked: 4 })]);
  expect(questions()).toEqual([
    { title: 'Which view?', kind: 'choice', state: 'open', answer: null },
    { title: 'Which parts?', kind: 'multi', state: 'open', answer: null },
    { title: 'Anything else?', kind: 'text', state: 'open', answer: null },
    { title: 'Any pictures?', kind: 'text', state: 'open', answer: null },
  ]);
  expect((await rpc(engine, 'chat.inbox', { op: 'list' })).needs.map((need) => need.sessionId)).toEqual([lead]);
  expect(sent.filter((message) => message.type === 'notify.event').map((message) => message.type === 'notify.event' && message.event)).toEqual(['questions']);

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
  expect((await rpc(engine, 'chat.inbox', { op: 'list' })).needs).toEqual([]);
});

/** The tools that take no arguments: every other tool's schema names the fields it takes. */
const NO_ARGUMENTS = ['ai_tools', 'efficiency_suggestions', 'inbox', 'preview_status', 'roadmap_status'];

/** A value of a type other than `schema`'s, to see the check name the field and what it got. */
const wrongFor = (schema: JsonSchema): unknown => (schema.type === 'string' ? 7 : 'text');

test('every registered tool publishes a strict object schema with its fields, and validateToolArgs holds calls to exactly that schema', () => {
  const tools = Object.entries(TOOL_REGISTRY);
  expect(tools.filter(([, tool]) => Object.keys(tool.inputSchema.properties ?? {}).length === 0).map(([name]) => name).sort()).toEqual(NO_ARGUMENTS);
  for (const [name, { description, inputSchema }] of tools) {
    expect(description.trim(), name).not.toBe('');
    expect(inputSchema, name).toMatchObject({ type: 'object', additionalProperties: false });
    const required = inputSchema.required ?? [];
    const fields = Object.entries(inputSchema.properties ?? {});
    expect(required.filter((key) => !fields.some(([field]) => field === key)), name).toEqual([]);
    expect(validateToolArgs(name, {}), name).toBe(required.length === 0 ? null : required.map((key) => `${key}: missing`).join('; '));
    expect(validateToolArgs(name, []), name).toBe('arguments: expected object, got array');
    expect(validateToolArgs(name, { nope: 1 }), name).toContain('nope: unknown field');
    for (const [field, schema] of fields) {
      expect(validateToolArgs(name, { [field]: wrongFor(schema) }), `${name}.${field}`).toContain(`${field}: expected ${schema.type}, got `);
    }
  }
  expect(validateToolArgs('ask_user', { questions: [{ question: 'Go?', options: 'Yes' }] })).toBe('questions[0].options: expected array, got string');
});
