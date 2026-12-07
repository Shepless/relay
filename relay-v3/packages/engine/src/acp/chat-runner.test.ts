import { DEFAULT_VERSION, EMPTY_CAPABILITIES, type EngineToServer, type SessionId, type Subscription } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { ChatRunner, defaultLeadRoute, ToolServer } from '../index';
import { rpc, testEngine } from '../views/fixture';
import { mockRunner } from './fixture';
import type { AcpSessionOptions, RunnerProcess } from './session';

const made: { remove: () => void }[] = [];
afterEach(() => made.splice(0).forEach((engine) => engine.remove()));

/** Lets the in-memory pipes, the change bus and the chat stream run until `ready` holds (no timers). */
async function until(ready: () => boolean): Promise<void> {
  for (let round = 0; round < 200 && !ready(); round += 1) await new Promise(setImmediate);
  expect(ready()).toBe(true);
}

/**
 * Runners in memory, one per start: each records the methods it is asked, answers `session/new` with `thread-1`, and
 * runs every prompt through `onPrompt` with a way to stream updates and to wait for a `session/cancel`; `initialize`
 * answers once `initialized` does. `ended` holds the runners killed.
 */
function runners(
  onPrompt: (turn: { text: string; update: (body: Record<string, unknown>) => void; cancelled: Promise<void> }) => Promise<unknown>,
  initialized: () => Promise<unknown> = () => Promise.resolve(),
) {
  const calls: string[][] = [];
  const prompts: string[] = [];
  const ended = new Set<number>();
  const launched: unknown[][] = [];
  const spawn = (...launch: unknown[]): RunnerProcess => {
    launched.push(launch);
    const asked: string[] = [];
    calls.push(asked);
    let cancel = (): void => undefined;
    const runner = mockRunner(5000 + calls.length, {
      notification: (method) => (method === 'session/cancel' ? cancel() : undefined),
      request: (method, params) => {
        asked.push(method);
        if (method === 'initialize') return initialized().then(() => ({ agentCapabilities: { loadSession: true } }));
        const configOptions = [{ id: 'model', category: 'model' }];
        if (method === 'session/new') return { sessionId: 'thread-1', configOptions };
        if (method === 'session/load') return { configOptions };
        if (method !== 'session/prompt') return {};
        const text = (params as { prompt: { text: string }[] }).prompt[0]?.text ?? '';
        prompts.push(text);
        const update = (body: Record<string, unknown>): void => runner.peer.notify('session/update', { sessionId: 'thread-1', update: body });
        return onPrompt({ text, update, cancelled: new Promise((resolve) => (cancel = resolve)) });
      },
    });
    const kill = runner.child.kill;
    const which = calls.length;
    return { ...runner.child, kill: () => (ended.add(which), kill()) };
  };
  return { calls, prompts, spawn, ended, launched };
}

/** An engine whose chats run on `spawn`, with its primary Lead chat open on `model` (none: the host's default). */
async function liveEngine(spawn: AcpSessionOptions['spawn'], model: string | null = 'opus') {
  let runner: ChatRunner | null = null;
  const engine = testEngine({}, undefined, (conn, blobs) => (runner = new ChatRunner({
    conn, blobs, spawn, cwd: '/project', now: () => 42, subscriptions: () => engine.session.snapshots.quota?.subscriptions ?? null,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    defaultRoute: () => defaultLeadRoute(engine.session.snapshots),
  })));
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  if (model !== null) await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: model });
  const read = <T>(sql: string): T => engine.conn.prepare(sql).get(sessionId) as T;
  return { ...engine, lead: sessionId as SessionId, runner: runner as unknown as ChatRunner, read };
}

const streamed = (sent: EngineToServer[]) =>
  sent.flatMap((message) => (message.type === 'stream.delta' && message.stream.name === 'chat' ? message.stream.chunk.items ?? [] : []));

test('an owner message runs live in the chat\'s ACP session, streaming each item as it comes, and answers reuse it', async () => {
  let release = (): void => undefined;
  const live = runners(async ({ update }) => {
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: 'Read plan.ts', status: 'completed' });
    update({ sessionUpdate: 'question', title: 'Which view?', options: [{ id: 'a', label: 'Needs' }] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Here is ' } });
    await new Promise<void>((resolve) => (release = resolve));
    return { stopReason: 'end_turn' };
  });
  const engine = await liveEngine(live.spawn);
  const { session, sent, lead, read } = engine;
  await session.receive({ type: 'stream.sub', subId: 'c', stream: { name: 'chat', projectId: 'p1', sessionId: lead } });

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Plan the views' });
  await until(() => streamed(sent).some((item) => item.kind === 'assistant_message'));
  // Every item reached the browser while the turn was still running.
  expect(read('SELECT state FROM sessions WHERE id = ?')).toEqual({ state: 'running' });
  expect(new Set(streamed(sent).filter((item) => item.streaming).map((item) => item.kind)))
    .toEqual(new Set(['user_message', 'reasoning', 'tool_call', 'question', 'assistant_message']));
  expect(live.calls[0]).toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/prompt']);

  release();
  await engine.runner.sent(lead);
  expect(read('SELECT state, external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ state: 'idle', thread: 'thread-1' });
  expect(engine.conn.prepare('SELECT state FROM turns WHERE session_id = ?').all(lead)).toEqual([{ state: 'done' }]);

  const answered = rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers: { 'Which view?': 'Needs' } });
  await until(() => live.prompts.length === 2);
  release();
  await answered;
  await engine.runner.sent(lead);
  expect(live.prompts).toEqual(['Plan the views', 'Which view?\nNeeds']);
  expect(live.calls).toHaveLength(1); // the same runner answered both
});

test('Stop cancels the turn and ends its runner; the next message carries on the conversation; a drain ends the rest', async () => {
  const live = runners(async ({ text, update, cancelled }) => {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `On ${text}` } });
    if (text === 'Quick') return { stopReason: 'end_turn' };
    await cancelled;
    return { stopReason: 'cancelled' };
  });
  const engine = await liveEngine(live.spawn);
  const { lead, read, sent } = engine;

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Long' });
  await until(() => live.prompts.length === 1);
  expect(read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 1 });
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  expect(read('SELECT state, stopped_by_owner AS stopped FROM sessions WHERE id = ?')).toEqual({ state: 'idle', stopped: 1 });
  expect(read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 0 });
  expect(engine.conn.prepare('SELECT state FROM turns WHERE session_id = ?').all(lead)).toEqual([{ state: 'stopped' }]);

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Quick' });
  await engine.runner.sent(lead);
  expect(live.calls[1]).toEqual(['initialize', 'session/load', 'session/set_config_option', 'session/prompt']);
  expect(read('SELECT state, stopped_by_owner AS stopped FROM sessions WHERE id = ?')).toEqual({ state: 'idle', stopped: 0 });

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Slow' });
  await until(() => live.prompts.length === 3);
  await engine.session.drain();
  expect(engine.closed()).toBe(true);
  expect(sent.at(-1)).toEqual({ type: 'lifecycle.drained' });
});

test('a stop or a drain while the chat\'s runner is starting ends that runner at once, and nothing is sent', async () => {
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }), () => new Promise(() => undefined));
  const engine = await liveEngine(live.spawn);
  const { lead, read } = engine;

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
  await until(() => live.calls[0]?.includes('initialize') === true);
  expect(read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 1 });
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  await engine.runner.sent(lead);
  expect(read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 0 });
  expect(engine.conn.prepare('SELECT state FROM turns WHERE session_id = ?').all(lead)).toEqual([{ state: 'stopped' }]);

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Again' });
  await until(() => live.calls[1]?.includes('initialize') === true);
  await engine.session.drain();
  expect(engine.closed()).toBe(true);
  expect(live.ended.size).toBe(2);
  expect(live.prompts).toEqual([]);
});

test('a chat with no model runs on the host\'s default route and keeps it, the owner\'s default Lead route coming first', async () => {
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  const engine = await liveEngine(live.spawn, null);
  const { lead, read } = engine;
  const catalog = [{ runner: 'codex', model: 'gpt-5', available: false }, { runner: 'agy', model: 'gemini', available: true }] as const;
  await engine.session.receive({ type: 'snapshot.workflows', workflows: [], catalog });

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
  await engine.runner.sent(lead);
  expect(read('SELECT runner_kind AS runner, model_id AS model FROM sessions WHERE id = ?')).toEqual({ runner: 'agy', model: 'gemini' });
  expect(engine.conn.prepare('SELECT state FROM turns WHERE session_id = ?').all(lead)).toEqual([{ state: 'done' }]);

  const leadDefault = { runner: 'claude', model: 'opus', effort: 'high' } as const;
  expect(defaultLeadRoute({ config: { settings: { leadDefault } }, workflows: { catalog } })).toEqual(leadDefault);
});

test('a chat on any configured ACP tool starts it with its subscription\'s launch and env, as the host last pushed it', async () => {
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  const engine = await liveEngine(live.spawn, 'kimi-k2');
  const { lead, read } = engine;
  const launch = { command: 'opencode', args: ['acp', '--profile', 'work'], env: { OPENCODE_HOME: '/srv/oc' } };
  const opencode: Subscription = {
    id: 'opencode', label: 'OpenCode', providerKey: 'acp', launch, status: 'ready', lastError: null, lastProbedAt: null,
    auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
    capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [],
  };
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [opencode] } });
  await rpc(engine, 'chat.update', { set: 'move', sessionId: lead, runner: 'opencode', model: 'kimi-k2' });

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
  await engine.runner.sent(lead);
  expect(live.launched).toEqual([['opencode', ['acp', '--profile', 'work'], '/project', { OPENCODE_HOME: '/srv/oc' }]]);
  expect(read('SELECT state FROM sessions WHERE id = ?')).toEqual({ state: 'idle' });

  // the host changes the tool's launch: the live runner is ended and the chat carries on in one started anew
  const relaunched = { ...launch, env: { OPENCODE_HOME: '/srv/oc2' } };
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [{ ...opencode, launch: relaunched }] } });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Again' });
  await engine.runner.sent(lead);
  expect(live.launched[1]).toEqual(['opencode', ['acp', '--profile', 'work'], '/project', { OPENCODE_HOME: '/srv/oc2' }]);
  expect(live.calls[1]).toEqual(['initialize', 'session/load', 'session/set_config_option', 'session/prompt']);
  expect(live.ended).toEqual(new Set([1]));

  // the host no longer lists the tool: its live runner is ended and the chat says why
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [] } });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Once more' });
  await engine.runner.sent(lead);
  expect(live.ended).toEqual(new Set([1, 2]));
  expect(live.launched).toHaveLength(2);
  expect(engine.conn.prepare("SELECT payload_json AS payload FROM items WHERE session_id = ? AND kind = 'notice'").all(lead))
    .toEqual([{ payload: expect.stringContaining('The AI tool \\"opencode\\" is not set up') }]);
});
