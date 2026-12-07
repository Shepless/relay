import type { SessionId } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { mockRunner } from '../acp/fixture';
import type { JsonRpcPeer } from '../acp/rpc';
import type { RunnerProcess } from '../acp/session';
import { ChatRunner, ToolServer } from '../index';
import { rpc, testEngine } from '../views/fixture';
import { leadTools } from './lead-tools';

const made: { remove: () => void }[] = [];
afterEach(() => made.splice(0).forEach((engine) => engine.remove()));

/** What a runner's turn can do: call relay-mcp's tools under its own token, and ask the engine as ACP does. */
interface Turn {
  readonly tools: ToolServer;
  readonly token: string;
  readonly peer: JsonRpcPeer;
}

/**
 * An engine whose chats run in memory with the ToolServer `main.ts` builds (`leadTools`), its primary Lead chat open on
 * `opus`. Each runner takes the token relay-mcp is started with from `session/new`, as the real one reads its env, and
 * runs each prompt through `onPrompt`.
 */
async function leadEngine(onPrompt: (turn: Turn) => Promise<void>) {
  let runner: ChatRunner | null = null;
  let tools: ToolServer | null = null;
  const spawn = (): RunnerProcess => {
    let token = '';
    const live = mockRunner(6000, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'initialize') return { agentCapabilities: {} };
        if (method === 'session/new') {
          const { env } = (params as { mcpServers: { env: { name: string; value: string }[] }[] }).mcpServers[0] ?? { env: [] };
          token = env.find((entry) => entry.name === 'RELAY_TOOL_TOKEN')?.value ?? '';
          return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
        }
        if (method !== 'session/prompt') return {};
        await onPrompt({ tools: tools as unknown as ToolServer, token, peer: live.peer });
        return { stopReason: 'end_turn' };
      },
    });
    return live.child;
  };
  const engine = testEngine({}, undefined, (conn, blobs) => {
    const knowledge = { dir: '/no-knowledge', repoDir: '/no-repo' };
    const post = (sessionId: string, update: Readonly<Record<string, unknown>>): boolean => (runner as unknown as ChatRunner).post(sessionId, update);
    tools = new ToolServer(leadTools({ conn, blobs, knowledge, recordsDir: '/no-records', post, now: () => 42 }));
    runner = new ChatRunner({
      conn, blobs, spawn, cwd: '/project', now: () => 42, subscriptions: () => null,
      tools: { server: tools, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    });
    return runner;
  });
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: 'opus' });
  const lead = sessionId as SessionId;
  const send = async (input: Parameters<typeof rpc<'chat.send'>>[2]): Promise<void> => {
    await rpc(engine, 'chat.send', input);
    await (runner as unknown as ChatRunner).sent(lead);
  };
  return { ...engine, lead, send, tools: () => tools as unknown as ToolServer };
}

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

const LEAD_TOOLS = ['ask_user', 'roadmap_status', 'roadmap_item', 'slice_save', 'milestone_save', 'decision_save', 'chat_history', 'show_file',
  'write_report', 'save_design', 'propose_note', 'propose_knowledge', 'knowledge_get', 'efficiency_report'];

test('a fresh Lead session is given relay-mcp with its Relay tools, which its runner may call while it may still only look at the project', async () => {
  let listed: string[] | null = null;
  let allowed: unknown[] = [];
  let refused: unknown[] = [];
  let badKind: unknown = null;
  let single: unknown = null;
  const engine = await leadEngine(async ({ tools, token, peer }) => {
    listed = tools.list(token)?.map((tool) => tool.name) ?? null;
    allowed = await Promise.all([{ kind: 'read' }, ...RELAY_CALLS].map((call) => permission(peer, call)));
    refused = await Promise.all(REFUSED_CALLS.map((call) => permission(peer, call)));
    badKind = await tools.call(token, 'slice_save', { title: 'A', plan: 'B', kind: 'hotfix', milestoneId: 'M1' });
    single = await tools.call(token, 'ask_user', { question: 'Go?', options: ['Yes', 'No'] });
  });

  await engine.send({ kind: 'message', sessionId: engine.lead, text: 'Plan the views' });

  expect(listed).not.toBeNull();
  expect([...(listed ?? [])].sort()).toEqual([...LEAD_TOOLS].sort());
  expect(allowed).toEqual(allowed.map(() => 'yes'));
  expect(refused).toEqual(REFUSED_CALLS.map(() => 'no'));
  expect(badKind).toEqual({ ok: false, error: expect.stringContaining('kind must be one of') });
  expect(single).toEqual({ ok: true, value: expect.objectContaining({ asked: 1 }) });
  // Default-deny still holds for everyone else: a worker gets neither the chat-only tools nor, looking only, any change.
  const tools = engine.tools();
  const worker = (readOnly: boolean) => tools.list(tools.grant({ role: 'worker', readOnly, sessionId: 'w', dispatchId: null }))?.map((tool) => tool.name);
  expect(worker(false)).toEqual(expect.not.arrayContaining(['slice_save', 'milestone_save', 'decision_save', 'show_file']));
  expect(worker(true)?.sort()).toEqual(['chat_history', 'efficiency_report', 'knowledge_get', 'roadmap_item', 'roadmap_status']);
});

test('ask_user puts a live question card in the chat, the chat needs the owner, and the owner\'s answers settle it', async () => {
  const outcomes: unknown[] = [];
  let ask = true;
  const engine = await leadEngine(async ({ tools, token }) => {
    if (!ask) return;
    ask = false;
    outcomes.push(await tools.call(token, 'ask_user', { questions: [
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

  expect(outcomes).toEqual([{ ok: true, value: expect.objectContaining({ asked: 4 }) }]);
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
