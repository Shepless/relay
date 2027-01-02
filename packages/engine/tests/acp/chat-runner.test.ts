import { DEFAULT_VERSION, EMPTY_CAPABILITIES, type EngineToServer, type SessionId, type Subscription, OWNER_VOICE_RULE } from '@relay-v3/contract';
import { writeOnboarding, ItemPayloads, openProjectDatabase, OwnersStore, QUESTION_CARDS, readOnboarding, BlobStore, EngineeringStandardsStore, type SqlConnection } from '@relay-v3/storage';
import { mkdtempSync, rmSync, readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { ChatRunner, defaultLeadRoute, ToolServer, WakeScheduler } from '../../src/index';
import { promptAssembler } from '../../src/files/prompt';
import { LEAD_INSTRUCTIONS } from '../../src/pipeline/step-prompts';
import { PROTOTYPE_INSTRUCTIONS } from '../../src/acp/chat-runner';
import { executeApproval } from '../../src/tools/approval-tools';
import { hostTools } from '../../src/tools/host-tools';
import { HostBridge } from '../../src/tools/preview';
import type { ToolHandler } from '../../src/tools/server';
import { rpc, testEngine, LEAD_CHAT, seedMigratedChat, seedPrimaryLead } from '../_helpers/views';
import type { LeaseClient } from '../../src/views/session';
import { type ExternalMcp } from '../../src/acp/external-mcp';
import { mockRunner, dispatchProject } from '../_helpers/acp';
import { BTW_TIMEOUT_MS, BtwRunner } from '../../src/acp/btw-runner';
import { HANDOVER_TIMEOUT_MS, generateHandover, HandoverError, type HandoverForkOptions, type HandoverReply, type HandoverRequest } from '../../src/acp/handover-fork';
import { HandoverRunner } from '../../src/acp/handover-runner';
import type { RunnerProcess } from '../../src/execution/agent-launch';
import type { AcpSessionOptions } from '../../src/acp/session';
import { tempRepo } from '../_helpers/git';
import { testClock, testProject } from '../_helpers/pipeline';
import { buildHandoverPrompt, HandoverBriefError, requestHandoverBrief } from '../../src/acp/handover-brief';
import { SessionRecords } from '../../src/acp/records';
import { AcpSession, type SpawnRunner } from '../../src/acp/session';
import { TurnStream } from '../../src/acp/stream';
import { dialectFor } from '../../src/dialects/registry';
import { ownerInvitation } from '../../src/tools/lead-tools';
import { chatHandlers } from '../../src/views/chat-handlers';
import { ChatQueue } from '../../src/views/chat-queue';
import { ChatReads } from '../../src/views/chat-reads';
import { ChatWrites, wakeDelivery } from '../../src/views/chat-writes';
import { GUIDE_INDEX } from '../../src/guardrails/guides';
import { EventDispatcher } from '../../src/events/dispatcher';
import { listeners } from '../../src/events/listeners';
import { ReminderEngine } from '../../src/pipeline/reminders';
import { keepMail } from '../../src/pipeline/mail';
import { inboxSource } from '../../src/views/inbox';

const made: { remove: () => void | Promise<void> }[] = [];
/** Every `usage.turn` payload the chat runners told the host's ledger of, as `main.ts` would send them. */
const usageEvents: Parameters<NonNullable<AcpSessionOptions['onTurnUsage']>>[0][] = [];
afterEach(async () => {
  usageEvents.length = 0;
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

/** Lets the in-memory pipes, the change bus and the chat stream run until `ready` holds (no timers). */
async function until(ready: () => boolean): Promise<void> {
  for (let round = 0; round < 200 && !ready(); round += 1) await new Promise(setImmediate);
  expect(ready()).toBe(true);
}

interface PromptTurn {
  text: string;
  update: (body: Record<string, unknown>) => void;
  cancelled: Promise<void>;
  steered: Promise<string>;
  /** Sends the engine a request from the runner, as `session/request_permission` is asked mid-turn. */
  ask: (method: string, params: unknown) => Promise<unknown>;
}

/**
 * Runners in memory, one per start: each records the methods it is asked, answers `session/new` with `thread-1`, and
 * runs every prompt through `onPrompt` with a way to stream updates and to wait for a `session/cancel` (or, when it
 * offers `steering` as the steering extension advertises it, a `_session/steering` it takes in); `initialize` answers
 * once `initialized` does. `ended` holds the runners killed.
 */
function runners(
  onPrompt: (turn: PromptTurn) => Promise<unknown>,
  initialized: () => Promise<unknown> = () => Promise.resolve(),
  steering = false,
  commands: readonly unknown[] = [],
) {
  const calls: string[][] = [];
  const prompts: string[] = [];
  const framings: string[] = [];
  const ended = new Set<number>();
  const launched: unknown[][] = [];
  const mcpServers: unknown[] = [];
  const spawn = (...launch: unknown[]): RunnerProcess => {
    launched.push(launch);
    const asked: string[] = [];
    calls.push(asked);
    let cancel = (): void => undefined;
    let steer: (text: string) => void = () => undefined;
    const offered = steering ? { _meta: { steering: { supported: true } } } : {};
    const sentOf = (params: unknown): string => (params as { prompt: { text: string }[] }).prompt[0]?.text ?? '';
    // A fresh Lead thread's first prompt opens with Relay's own instructions (the framing test reads it whole in `framings`); every other test reads the task alone.
    const textOf = (params: unknown): string => sentOf(params).replace(`${LEAD_INSTRUCTIONS}\n\n`, '');
    const runner = mockRunner(5000 + calls.length, {
      notification: (method) => (method === 'session/cancel' ? (asked.push(method), cancel()) : undefined),
      request: (method, params) => {
        asked.push(method);
        if (method === 'session/new' || method === 'session/load') mcpServers.push((params as { mcpServers?: unknown }).mcpServers);
        if (method === 'initialize') return initialized().then(() => ({ agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, ...offered }));
        if (method === '_session/steering') return (steer(textOf(params)), { outcome: 'injected' });
        const configOptions = [{ id: 'model', category: 'model' }];
        const advertise = (): void => runner.peer.notify('session/update', { sessionId: 'thread-1', update: { sessionUpdate: 'available_commands_update', availableCommands: commands } });
        if (method === 'session/new') return (advertise(), { sessionId: 'thread-1', configOptions });
        if (method === 'session/load') return { configOptions };
        if (method !== 'session/prompt') return {};
        const text = textOf(params);
        prompts.push(text);
        framings.push(sentOf(params));
        const update = (body: Record<string, unknown>): void => runner.peer.notify('session/update', { sessionId: 'thread-1', update: body });
        const cancelled = new Promise<void>((resolve) => (cancel = resolve));
        const ask = (asked: string, body: unknown): Promise<unknown> => runner.peer.request(asked, body);
        return onPrompt({ text, update, cancelled, steered: new Promise((resolve) => (steer = resolve)), ask });
      },
    });
    const kill = runner.child.kill;
    const which = calls.length;
    return { ...runner.child, kill: () => (ended.add(which), kill()) };
  };
  return { calls, prompts, framings, spawn, ended, launched, mcpServers };
}

type Engine = ReturnType<typeof testEngine>;

function approvals({ conn, blobs, session }: Engine, repoDir: string) {
  return {
    conn, blobs, bridge: new HostBridge(() => undefined), projectId: 'p1', repoDir, recordsDir: join(repoDir, 'records'), pipeline: {} as never,
    post: () => false, snapshots: () => session.snapshots,
  };
}

/** Replaces the project's onboarding state: `invited` when Lead already offered to draft its modules, else still under way. */
function seedOnboarding(conn: Engine['conn'], invited: boolean): void {
  const state = { legacyChoice: null, startOnboarding: true, dismissedAt: null, completedAt: null, ...(invited ? { ownersInvitedItemId: 0 } : {}) };
  conn.transaction(() => writeOnboarding(conn, { state }));
}

/**
 * A chat runner on `spawn` over an engine's database, as `main.ts` starts one (running
 * approved cards' commands in `repoDir` when given); `engine` is read once it runs. Its project was already offered a
 * module draft, so no turn scans the repository for one; a test of that offer seeds its own onboarding.
 */
function chatRunner(conn: Engine['conn'], blobs: Engine['blobs'], engine: () => Engine, spawn: AcpSessionOptions['spawn'], repoDir?: string, leases?: LeaseClient, assemble?: Parameters<typeof promptAssembler>[1], externalMcp?: ExternalMcp, now: () => number = () => 42): ChatRunner {
  seedOnboarding(conn, true);
  return new ChatRunner({
    ...(repoDir ? { executeApproval: (sessionId: string, only?: ReadonlySet<number>) => executeApproval(approvals(engine(), repoDir), sessionId, only) } : {}),
    ...(leases ? { leases } : {}),
    ...(externalMcp ? { externalMcp } : {}),
    ...(assemble ? { assemble } : {}),
    conn, blobs, spawn, cwd: repoDir ?? '/project', now, subscriptions: () => engine().session.snapshots.quota?.subscriptions ?? null,
    secrets: () => engine().session.snapshots.secrets ?? {},
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    defaultRoute: () => defaultLeadRoute(engine().session.snapshots),
    onTurnUsage: (event) => usageEvents.push(event),
  });
}

/** An engine whose chats run on `spawn`, with its primary Lead chat open on `model` (none: the host's default), running approved commands in `repoDir`. */
async function liveEngine(spawn: AcpSessionOptions['spawn'], model: string | null = 'opus', repoDir?: string, leases?: LeaseClient, recordsDir?: string, externalMcp?: ExternalMcp, now?: () => number, project?: Parameters<typeof testEngine>[4]) {
  let runner: ChatRunner | null = null;
  const host = { rev: 1, rows: [{ do: 'Be plain.', dont: 'Use jargon.' }] };
  const assemble = recordsDir ? { recordsDir, readHost: async () => host } : undefined;
  const engine = testEngine({}, undefined, (conn, blobs) => (runner = chatRunner(conn, blobs, () => engine, spawn, repoDir, leases, assemble, externalMcp, now)), undefined, project);
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  if (model !== null) await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: model });
  const read = <T>(sql: string): T => engine.conn.prepare(sql).get(sessionId) as T;
  return { ...engine, host, lead: sessionId as SessionId, runner: runner as unknown as ChatRunner, read };
}

const streamed = (sent: EngineToServer[]) =>
  sent.flatMap((message) => (message.type === 'stream.delta' && message.stream.name === 'chat' ? message.stream.chunk.items ?? [] : []));

test('an owner message runs live in the chat\'s ACP session, streaming each item as it comes, and answers reuse it, each question once with its files', async () => {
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
  // The turn left its question open: the chat waits on the owner, and keeps its runner's thread now the turn is done.
  expect(read('SELECT state, external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ state: 'needs_user', thread: 'thread-1' });
  // The queued owner turn is stamped with what it ran on once it ran.
  expect(engine.conn.prepare('SELECT state, runner_kind AS runner, model_id AS model FROM turns WHERE session_id = ?').all(lead))
    .toEqual([{ state: 'done', runner: 'claude', model: 'opus' }]);
  // The finished turn went to the host's token ledger as Lead's own.
  expect(usageEvents).toMatchObject([{ minActiveTurnId: null, bucket: { subscriptionId: 'claude', runner: 'claude', model: 'opus', role: 'lead', turns: 1 } }]);

  // Answered by option only, by files only (its text left empty) and by both, several files to a question.
  const answers = {
    'Which view?': 'Needs',
    'Any pictures?': '', 'Any pictures?.files': 'uploads/a.png\nuploads/b.png',
    'Anything else?': 'See the sketch', 'Anything else?.files': 'uploads/sketch.png',
  };
  const answered = rpc(engine, 'chat.send', { kind: 'answer', sessionId: lead, answers });
  await until(() => live.prompts.length === 2);
  release();
  await answered;
  await engine.runner.sent(lead);
  expect(live.prompts).toEqual(['Plan the views', [
    'Which view?\nAnswer: Needs',
    'Any pictures?\nAnswer: (none, files only)\nFiles attached:\nuploads/a.png\nuploads/b.png',
    'Anything else?\nAnswer: See the sketch\nFiles attached:\nuploads/sketch.png',
  ].join('\n\n')]);
  expect(live.calls).toHaveLength(1); // the same runner answered both
});

test('a runner thread opened new is told the chat so far (a retry\'s own turn and the reply it replaces left out), and kept only once a turn on it is done', async () => {
  const live = runners(({ text, update }) => {
    if (text === 'Boom') return Promise.reject(new Error('runner crashed'));
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Re ${text.split('\n\n---\n\n').at(-1)}` } }); // the message, without any hand-over before it
    return Promise.resolve({ stopReason: 'end_turn' });
  });
  const engine = await liveEngine(live.spawn);
  const { lead, read } = engine;
  const thread = () => read<{ thread: string | null }>('SELECT external_thread_id AS thread FROM sessions WHERE id = ?').thread;
  const say = async (text: string) => { await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text }); await engine.runner.sent(lead); };

  await say('Boom');
  expect(thread()).toBeNull(); // the turn failed, so its thread is not kept
  await say('First'); // a new runner, as the thread was not kept, told what the chat said
  expect(live.calls).toHaveLength(2);
  expect(live.prompts[1]).toContain('Owner: Boom');
  expect(live.prompts[1]?.endsWith('---\n\nFirst')).toBe(true);
  expect(thread()).toBe('thread-1');
  await say('Second');
  expect(live.prompts[2]).toBe('Second'); // the same thread carries on: nothing handed over

  const latest = read<{ id: number }>("SELECT id FROM turns WHERE session_id = ? AND source = 'owner' ORDER BY ordinal DESC LIMIT 1");
  await rpc(engine, 'chat.retry', { sessionId: lead, turnId: latest.id });
  await engine.runner.sent(lead);
  const retried = live.prompts[3] ?? '';
  expect(retried).toContain('Owner: First');
  expect(retried).toContain('You: Re First');
  expect(retried.split('\n\n---\n\n')[0]).not.toContain('Second'); // neither the retried message nor the reply it replaces
  expect(retried.endsWith('---\n\nSecond')).toBe(true);
});

test('Stop cancels the turn and ends its runner, keeping what was queued until the next message, which runs with it; a drain interrupts the rest', async () => {
  const live = runners(async ({ text, update, cancelled }) => {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `On ${text}` } });
    if (text.endsWith('Quick')) return { stopReason: 'end_turn' };
    await cancelled;
    return { stopReason: 'cancelled' };
  });
  const engine = await liveEngine(live.spawn);
  const { lead, read, sent } = engine;

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Long' });
  await until(() => live.prompts.length === 1);
  expect(read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 1 });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Unsent' });
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  expect(read('SELECT state, stopped_by_owner AS stopped FROM sessions WHERE id = ?')).toEqual({ state: 'idle', stopped: 1 });
  expect(read('SELECT count(*) AS n FROM active_processes WHERE session_id = ?')).toEqual({ n: 0 });
  await engine.runner.sent(lead); // the stopped chat takes nothing from its queue
  expect(engine.conn.prepare('SELECT state FROM turns WHERE session_id = ? ORDER BY ordinal').all(lead)).toEqual([{ state: 'stopped' }, { state: 'queued' }]);
  expect(await kinds(engine, lead)).toEqual(['user_message:Long', 'assistant_message:On Long']);
  expect((await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued.map((q) => q.text)).toEqual(['Unsent']);

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Quick' });
  await engine.runner.sent(lead);
  expect(live.prompts[1]).toBe('Unsent\n\nQuick');
  expect(live.calls[1]).toEqual(['initialize', 'session/load', 'session/set_config_option', 'session/prompt']);
  expect(read('SELECT state, stopped_by_owner AS stopped FROM sessions WHERE id = ?')).toEqual({ state: 'idle', stopped: 0 });

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Slow' });
  await until(() => live.prompts.length === 3);
  await engine.runner.close(); // as a drain does, before it closes the database
  expect(turnsOf(engine, lead).at(-1)).toEqual({ state: 'stopped', reason: 'the engine stopped' });
  await engine.session.drain();
  expect(engine.closed()).toBe(true);
  expect(sent.at(-1)).toEqual({ type: 'lifecycle.drained' });
});

/** The chat's turns, oldest first: their state and why they stopped. */
const turnsOf = (engine: Pick<Engine, 'conn'>, lead: string) =>
  engine.conn.prepare('SELECT state, stop_reason AS reason FROM turns WHERE session_id = ? ORDER BY ordinal').all(lead);
const kinds = async (engine: Pick<Engine, 'session' | 'sent'>, lead: SessionId) =>
  ((await rpc(engine, 'chat.transcript', { sessionId: lead })).items ?? []).map((item) => (item.kind === 'notice' || item.kind === 'user_message' || item.kind === 'assistant_message' ? `${item.kind}:${item.text}` : item.kind));

/** Runs the first prompt until cancelled (streaming a partial reply), every other at once. */
const longFirst = ({ text, update, cancelled }: PromptTurn): Promise<unknown> => {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `On ${text}` } });
  return text === 'Long' ? cancelled.then(() => ({ stopReason: 'cancelled' })) : Promise.resolve({ stopReason: 'end_turn' });
};

test('a steer cancels the reply in flight, keeps it marked Interrupted, and runs next, ahead of every queued message', async () => {
  const live = runners(longFirst);
  const engine = await liveEngine(live.spawn);
  const { lead } = engine;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Long' });
  await until(() => live.prompts.length === 1);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Later' });
  const { queued } = await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Instead' });
  const instead = (await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued[1]?.turnId ?? 0;
  expect((await rpc(engine, 'chat.queue', { op: 'steerNow', sessionId: lead, turnId: instead })).queued.map((q) => [q.text, q.steer]))
    .toEqual([['Instead', true], ['Later', false]]);

  await until(() => live.prompts.length === 3);
  await engine.runner.sent(lead);
  expect(live.calls[0]).toContain('session/cancel');
  expect(live.prompts).toEqual(['Long', 'Instead', 'Later']);
  expect(queued.map((q) => q.text)).toEqual(['Later']);
  expect(turnsOf(engine, lead)).toEqual([{ state: 'stopped', reason: 'steered' }, { state: 'done', reason: 'end_turn' }, { state: 'done', reason: 'end_turn' }]);
  expect(await kinds(engine, lead)).toEqual([
    'user_message:Long', 'assistant_message:On Long', 'notice:Interrupted',
    'user_message:Instead', 'assistant_message:On Instead', 'user_message:Later', 'assistant_message:On Later',
  ]);
});

test('messages queued during a reply stay out of the transcript and run together, in order, as one next turn', async () => {
  let release = (): void => undefined;
  const live = runners(({ text }) => (text === 'First' ? new Promise((resolve) => (release = () => resolve({ stopReason: 'end_turn' }))) : Promise.resolve({ stopReason: 'end_turn' })));
  const engine = await liveEngine(live.spawn);
  const { lead } = engine;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'First' });
  await until(() => live.prompts.length === 1);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'A' });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'B', attachments: ['uploads/b.png'] });
  expect(await kinds(engine, lead)).toEqual(['user_message:First']);
  expect((await rpc(engine, 'chat.transcript', { sessionId: lead })).queued?.map((q) => [q.text, q.attachments])).toEqual([['A', []], ['B', ['uploads/b.png']]]);

  release();
  await engine.runner.sent(lead);
  expect(live.prompts).toEqual(['First', 'A\n\nB\n\nAttached files:\nuploads/b.png']);
  expect(turnsOf(engine, lead)).toHaveLength(2);
  expect(await kinds(engine, lead)).toEqual(['user_message:First', 'user_message:A', 'user_message:B']);
});

test('a restart mid-reply marks the cut reply interrupted and runs the queue it left, steer first, losing no message', async () => {
  const before = testEngine();
  made.push(before);
  const { sessionId: lead } = await rpc(before, 'chat.open', { kind: 'lead' });
  await rpc(before, 'chat.update', { set: 'option', sessionId: lead, key: 'model', value: 'opus' });
  await rpc(before, 'chat.send', { kind: 'message', sessionId: lead, text: 'Long' });
  // The engine had taken it and was streaming its reply when it stopped; two more messages were waiting.
  before.conn.db.exec(`UPDATE turns SET state = 'running' WHERE session_id = '${lead}'; UPDATE sessions SET state = 'running' WHERE id = '${lead}';
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      SELECT session_id, id, 'part', 2, 'agent_message_chunk', '{"text":"Half"}', 1, 1 FROM turns WHERE session_id = '${lead}';`);
  await rpc(before, 'chat.send', { kind: 'message', sessionId: lead, text: 'Later' });
  await rpc(before, 'chat.send', { kind: 'steer', sessionId: lead, text: 'Instead' });

  // The engine starts again on the same project and runs the queue once the host's tools are known.
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  let runner: ChatRunner | null = null;
  const after = testEngine({}, undefined, (conn, blobs) => (runner = chatRunner(conn, blobs, () => after, live.spawn)), undefined, before.dir);
  made.push(after);
  const claude: Subscription = {
    id: 'claude', label: 'Claude', providerKey: 'claude', launch: { command: 'claude-code-acp', args: [], env: {} }, status: 'ready',
    lastError: null, lastProbedAt: null, auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
    capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [],
  };
  await after.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [claude] } });
  await until(() => live.prompts.length === 2);
  await (runner as unknown as ChatRunner).close();
  // Its runner is new, so the first turn is told what the chat said so far (the cut reply included).
  expect(live.prompts.map((prompt) => prompt.split('\n\n---\n\n').at(-1))).toEqual(['Instead', 'Later']);
  expect(live.prompts[0]).toContain('Owner: Long\n\nYou: Half');
  expect(turnsOf(before, lead)).toEqual([{ state: 'stopped', reason: 'the engine stopped' }, { state: 'done', reason: 'end_turn' }, { state: 'done', reason: 'end_turn' }]);
  expect(await kinds(before, lead)).toEqual(['user_message:Long', 'assistant_message:Half', 'notice:Interrupted', 'user_message:Instead', 'user_message:Later']);
  expect(before.conn.prepare('SELECT state FROM sessions WHERE id = ?').get(lead)).toEqual({ state: 'idle' });
});

/** The chat's model-switch items as the transcript shows them. */
const switches = async (engine: Pick<Engine, 'session' | 'sent'>, lead: SessionId) =>
  ((await rpc(engine, 'chat.transcript', { sessionId: lead })).items ?? []).flatMap((item) => (item.kind === 'model_switch' ? [item] : []));

test('ChatRunner acquires and releases global chat leases for chat turns and defers external_thread_id persistence until compact handoff succeeds', async () => {
  const events: string[] = [];
  let seq = 0;
  let deny = false;
  const leases: LeaseClient = {
    requestLease: async (kind) => {
      if (deny) return { granted: false, reason: 'expired' };
      const id = `${kind}:${++seq}`; events.push(`req:${id}`); return { granted: true, leaseId: id };
    },
    renewLease: async () => 'granted',
    releaseLease: (id) => { events.push(`rel:${id}`); },
  };
  let threadSeq = 0;
  let failHandoff = true;
  const spawn = (): RunnerProcess => {
    const id = `thread-${++threadSeq}`;
    return mockRunner(6000 + threadSeq, {
      notification: () => undefined,
      request: (method) => {
        if (method === 'initialize') return Promise.resolve({ agentCapabilities: { loadSession: true } });
        if (method === 'session/new') return Promise.resolve({ sessionId: id, configOptions: [{ id: 'model', category: 'model' }] });
        if (method === 'session/load') return Promise.resolve({ configOptions: [{ id: 'model', category: 'model' }] });
        if (method === 'session/prompt') {
          if (id === 'thread-2' && failHandoff) return Promise.reject(new Error('handoff boom'));
          return Promise.resolve({ stopReason: 'end_turn' });
        }
        return Promise.resolve({});
      },
    }).child;
  };
  const engine = await liveEngine(spawn, 'opus', undefined, leases);
  const { lead, read } = engine;

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
  await engine.runner.sent(lead);
  expect(read('SELECT external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ thread: 'thread-1' });
  expect(events).toEqual(['req:chat:1', 'rel:chat:1']);

  // First compact handoff fails: external_thread_id must remain 'thread-1' (never overwritten by 'thread-2').
  await rpc(engine, 'chat.compact', { sessionId: lead });
  await engine.runner.sent(lead);
  expect(read('SELECT external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ thread: 'thread-1' });
  expect(events).toEqual(['req:chat:1', 'rel:chat:1', 'req:chat:2', 'rel:chat:2']);

  expect(await switches(engine, lead)).toMatchObject([{ reason: 'compacted', status: 'pending', streaming: false }]);

  // Second compact handoff succeeds: external_thread_id is now updated to the fresh handoff thread.
  failHandoff = false;
  await rpc(engine, 'chat.compact', { sessionId: lead });
  await engine.runner.sent(lead);
  expect(read('SELECT external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ thread: 'thread-4' });
  expect(events).toEqual(['req:chat:1', 'rel:chat:1', 'req:chat:2', 'rel:chat:2', 'req:chat:3', 'rel:chat:3']);

  // No slot comes free: a reply and a compaction each say so plainly, with what to do; the lease wording stays in the turn's record.
  deny = true;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Busy?' });
  await engine.runner.sent(lead);
  await rpc(engine, 'chat.compact', { sessionId: lead });
  await engine.runner.sent(lead);
  const notices = (await kinds(engine, lead)).filter((kind) => kind.startsWith('notice:')).slice(-2);
  expect(notices).toEqual([
    'notice:Lead couldn’t finish this reply. Relay was busy with other work. Send your message again.',
    'notice:Lead couldn’t compact this chat. Relay was busy with other work, so the chat wasn’t shortened. Try compacting again in a moment.',
  ]);
  expect(turnsOf(engine, lead).slice(-2)).toEqual([
    { state: 'failed', reason: 'Could not acquire chat lease (expired)' }, { state: 'failed', reason: 'Could not acquire chat lease (expired)' },
  ]);
  // A chat that is gone is told without its id.
  const gone = '99999999-9999-4999-8999-999999999999' as SessionId;
  await expect(rpc(engine, 'chat.item', { sessionId: gone })).rejects.toThrow(/^This chat no longer exists\. It was removed\.$/u);
  await expect(rpc(engine, 'chat.compact', { sessionId: gone })).rejects.toThrow(/^This chat no longer exists\. It was removed\.$/u);
});

/** A Lead chat with a live pairing workspace at `/pair/work`, replying through `onPrompt` on an `agent`-or-`chat` lease log, with the idle limit set. */
async function pairingEngine(onPrompt: (turn: PromptTurn) => Promise<unknown>, idleMs: number | null = 60_000) {
  const held = new Set<string>();
  const events: string[] = [];
  const leases: LeaseClient = {
    requestLease: async (kind, runId) => { held.add(runId); events.push(kind); return { granted: true, leaseId: runId }; },
    renewLease: async () => 'granted',
    releaseLease: (id) => { held.delete(id); },
  };
  const live = runners(onPrompt);
  let runner: ChatRunner | null = null;
  const engine = testEngine({}, undefined, (conn, blobs) => (runner = new ChatRunner({
    conn, blobs, spawn: live.spawn, cwd: '/project', leases, pairingIdleMs: () => idleMs, subscriptions: () => engine.session.snapshots.quota?.subscriptions ?? null,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] }, defaultRoute: () => defaultLeadRoute(engine.session.snapshots),
  })));
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Pair' });
  await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: 'opus' });
  engine.conn.prepare("INSERT INTO worktrees (id, kind, path, branch, base_commit, state, created_at) VALUES (?, 'build', '/pair/work', 'pair/x', 'abc', 'ready', 1)").run(`pair-${sessionId}`);
  engine.conn.prepare('INSERT INTO worktree_sessions (session_id, created_at) VALUES (?, 1)').run(sessionId);
  const settled = (): Promise<void> => (runner as unknown as ChatRunner).sent(sessionId as SessionId);
  const send = async (): Promise<void> => { await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Go' }); await settled(); };
  return { engine, live, held, events, send, settled, sessionId: sessionId as SessionId };
}

test('a prototype chat is told its sandbox role, not Lead\'s', async () => {
  const h = await pairingEngine(() => Promise.resolve({ stopReason: 'end_turn' }));
  await h.send();
  expect(h.live.framings.at(-1)).toContain(PROTOTYPE_INSTRUCTIONS);
  expect(h.live.framings.at(-1)).toContain('ask with `ask_user`, giving 2–4 plain choices');
  expect(h.live.framings.at(-1)).not.toContain(LEAD_INSTRUCTIONS);
});

test('updating snapshot.secrets retires and respawns a live chat runner without storing plaintext secrets in route keys, and ai_tools never exposes snapshots.secrets', async () => {
  const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }));
  const engine = await liveEngine(live.spawn, 'opus');
  const { lead } = engine;
  const claude: Subscription = {
    id: 'claude', label: 'Claude', providerKey: 'claude',
    launch: { command: 'claude-agent-acp', args: [], env: { CLAUDE_CONFIG_DIR: '/srv/claude', ANTHROPIC_API_KEY: 'stale-plain' } },
    status: 'ready', lastError: null, lastProbedAt: null,
    auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
    capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [],
  };
  await engine.session.receive({ type: 'snapshot.quota', quota: { subscriptions: [claude] } });
  await engine.session.receive({ type: 'snapshot.secrets', secrets: { claude: { ANTHROPIC_API_KEY: 'sk-secret-v1' } } });

  const say = async (text: string): Promise<void> => {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text });
    await engine.runner.sent(lead);
  };
  const routeKey = (): string | undefined =>
    (engine.runner as unknown as { live: Map<string, { route: string }> }).live.get(lead)?.route;

  await say('First');
  expect(live.launched[0]?.[3]).toEqual({ CLAUDE_CONFIG_DIR: '/srv/claude', ANTHROPIC_API_KEY: 'sk-secret-v1' });
  const key1 = routeKey();
  expect(key1).toContain('/srv/claude');
  expect(key1).not.toContain('sk-secret-v1');

  // Unchanged secrets reuse the live runner.
  await say('Second');
  expect(live.launched).toHaveLength(1);
  expect(live.ended.size).toBe(0);

  // Rotating a secret retires the live runner and spawns a fresh one on the next turn.
  await engine.session.receive({ type: 'snapshot.secrets', secrets: { claude: { ANTHROPIC_API_KEY: 'sk-secret-v2' } } });
  await say('Third');
  expect(live.ended).toEqual(new Set([1]));
  expect(live.launched[1]?.[3]).toEqual({ CLAUDE_CONFIG_DIR: '/srv/claude', ANTHROPIC_API_KEY: 'sk-secret-v2' });
  expect(live.calls[1]).toEqual(['initialize', 'session/load', 'session/set_config_option', 'session/prompt']);
  const key2 = routeKey();
  expect(key2).not.toBe(key1);
  expect(key2).not.toContain('sk-secret-v2');

  // Clearing secrets retires the runner again and falls back to launch.env.
  await engine.session.receive({ type: 'snapshot.secrets', secrets: {} });
  await say('Fourth');
  expect(live.ended).toEqual(new Set([1, 2]));
  expect(live.launched[2]?.[3]).toEqual({ CLAUDE_CONFIG_DIR: '/srv/claude', ANTHROPIC_API_KEY: 'stale-plain' });

  // `ai_tools` must never expose `snapshots.secrets`, even if requested by name.
  await engine.session.receive({ type: 'snapshot.secrets', secrets: { claude: { ANTHROPIC_API_KEY: 'sk-secret-v2' } } });
  const tools = hostTools({
    conn: engine.conn, bridge: new HostBridge(() => undefined), projectId: 'p1', recordsDir: join(engine.dir, 'records'),
    snapshots: () => engine.session.snapshots, pipeline: {} as never, triggers: {} as never,
  });
  const aiTools = tools.ai_tools as ToolHandler;
  const out = await aiTools({ include: ['subscriptions', 'workflows', 'secrets'] }, { role: 'lead', sessionId: lead, dispatchId: null }) as Record<string, unknown>;
  expect(out.secrets).toBeUndefined();
  expect(JSON.stringify(out)).not.toContain('sk-secret-v2');
});

test('compact opens its turn and pending divider at once, before the runner is up, and a failed or stopped start settles it', async () => {
  for (const how of ['fail', 'stop'] as const) {
    let starts = 0;
    let settle: { resolve: () => void; reject: (error: Error) => void } | null = null;
    const live = runners(() => Promise.resolve({ stopReason: 'end_turn' }), () => (++starts === 1
      ? Promise.resolve()
      : new Promise<void>((resolve, reject) => { settle = { resolve, reject }; })));
    const engine = await liveEngine(live.spawn);
    const { lead, read } = engine;
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Hello' });
    await engine.runner.sent(lead);
    await engine.runner.stopped(lead); // cold again

    const answer = await rpc(engine, 'chat.compact', { sessionId: lead });
    expect(answer).toEqual({ turnId: answer.turnId }); // no mode: nothing is up to say how it compacts
    expect(read('SELECT state FROM sessions WHERE id = ?')).toEqual({ state: 'running' });
    expect(await switches(engine, lead)).toMatchObject([{ turnId: answer.turnId, reason: 'compacted', status: 'pending', streaming: true }]);
    await until(() => settle !== null);

    if (how === 'fail') settle!.reject(new Error('cold boom'));
    else await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
    await engine.runner.sent(lead);
    expect(engine.conn.prepare('SELECT state FROM turns WHERE id = ?').get(answer.turnId)).toEqual({ state: how === 'fail' ? 'failed' : 'stopped' });
    expect(read('SELECT state, external_thread_id AS thread FROM sessions WHERE id = ?')).toEqual({ state: 'idle', thread: 'thread-1' });
    expect(await switches(engine, lead)).toMatchObject([{ status: 'pending', streaming: false }]);
    expect(live.prompts).toEqual(['Hello']);
  }
});

const HANDOVER_REPLY = JSON.stringify({
  focus: 'Ship the needs view', decisions: 'Views first', deferredRejected: 'None known', preferences: 'Be terse', openQuestions: 'None known',
});
const BRIEF_TAG = '<handover-brief>';

/**
 * A primary Lead chat with one finished turn and its live runner, and a `HandoverRunner` over the same database. The mock
 * offers no `session/fork`, so the brief is written from saved history; `answer` takes every later prompt.
 */
async function handingOver(answer: (turn: PromptTurn) => Promise<unknown> = async () => ({ stopReason: 'end_turn' }), brief: (turn: PromptTurn) => Promise<unknown> = async () => undefined) {
  const recordsDir = mkdtempSync(join(tmpdir(), 'relay-handover-records-'));
  made.push({ remove: () => rmSync(recordsDir, { recursive: true, force: true }) });
  const live = runners(async (turn) => {
    if (!turn.text.includes('handed over to a fresh Lead chat')) return answer(turn);
    await brief(turn);
    turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: HANDOVER_REPLY } });
    return { stopReason: 'end_turn' };
  });
  const engine = await liveEngine(live.spawn);
  const say = async (sessionId: string, text: string): Promise<void> => {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId: sessionId as SessionId, text });
    await engine.runner.sent(sessionId);
  };
  await say(engine.lead, 'Plan the needs view');
  const tools = new ToolServer({});
  const woken: string[] = [];
  const handover = new HandoverRunner({
    conn: engine.conn, blobs: engine.blobs, recordsDir, chat: engine.runner, tools,
    wakes: { isDelivering: () => false, notify: (sessionId) => void woken.push(sessionId) },
    fork: { spawn: live.spawn, cwd: '/project', subscriptions: () => null },
  });
  const request = { sessionId: engine.lead as string, requestId: 'r1', previousRequestId: null, draftRevision: 0 };
  const succeed = async (): Promise<SessionId> => {
    const outcome = await handover.start(request)?.done;
    expect(outcome).toMatchObject({ phase: 'committed' });
    return (outcome as unknown as { successorId: SessionId }).successorId;
  };
  const source = (): unknown => [
    engine.conn.prepare('SELECT * FROM sessions WHERE id = ?').get(engine.lead),
    engine.conn.prepare('SELECT * FROM turns WHERE session_id = ?').all(engine.lead),
    engine.conn.prepare('SELECT * FROM items WHERE session_id = ?').all(engine.lead),
  ];
  const thread = (sessionId: string): unknown => engine.conn.prepare('SELECT external_thread_id AS thread FROM sessions WHERE id = ?').get(sessionId);
  return { ...engine, live, say, handover, request, succeed, source, thread, woken };
}

/** The prompts from number `from` on that carried the brief, as flags. */
const briefed = (framings: readonly string[], from: number): boolean[] => framings.slice(from).map((text) => text.includes(BRIEF_TAG));

test('a handover retires the old runner and tells the successor its brief once, on its first message, and never on a resume', async () => {
  const h = await handingOver();
  const successor = await h.succeed();
  // The old Lead's runner is gone, and both of the brief's (the copy it was refused, then the fresh one).
  expect(h.live.ended.size).toBe(3);
  expect(h.conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  expect(h.woken).toEqual([successor]);

  const before = h.live.framings.length;
  await h.say(successor, 'What next?');
  const first = h.live.framings[before] ?? '';
  expect(first).toContain('"focus":"Ship the needs view"');
  expect(first.indexOf(LEAD_INSTRUCTIONS)).toBeLessThan(first.indexOf(BRIEF_TAG));
  expect(first.indexOf(BRIEF_TAG)).toBeLessThan(first.lastIndexOf('What next?'));
  await h.say(successor, 'And then?');
  await h.runner.dispose(successor);
  await h.say(successor, 'Resumed');
  expect(h.live.calls.at(-1)).toContain('session/load');
  expect(briefed(h.live.framings, before)).toEqual([true, false, false]);
  await expect(rpc(h, 'chat.send', { kind: 'message', sessionId: h.lead, text: 'Old' })).rejects.toThrow('only be read');
});

/** Streams three thoughts, each most of an idle limit of `ms` after the last: well past it in all. Needs fake timers. */
async function thinkPast(ms: number, update: PromptTurn['update']): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await vi.advanceTimersByTimeAsync(ms * 0.75);
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
    for (let pass = 0; pass < 20; pass += 1) await new Promise(setImmediate);
  }
}

test('a /btw turn outlives the idle limit while its runner streams, and ends only after silence', async () => {
  let turn: PromptTurn | undefined;
  const live = runners((asked) => ((turn = asked), new Promise(() => undefined)));
  const engine = await liveEngine(live.spawn);
  const btw = new BtwRunner({ conn: engine.conn, blobs: engine.blobs, spawn: live.spawn, cwd: '/project', subscriptions: () => null });
  made.push({ remove: () => btw.close() });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const side = btw.ask(engine.lead, 'Which task?');
    const state = () => engine.conn.prepare('SELECT state, stop_reason AS reason FROM turns WHERE session_id = ?').get(side);
    await until(() => turn !== undefined);
    await thinkPast(BTW_TIMEOUT_MS, turn!.update);
    expect(state()).toMatchObject({ state: 'running' });
    await vi.advanceTimersByTimeAsync(BTW_TIMEOUT_MS);
    await until(() => live.ended.size === 1);
    expect(state()).toEqual({ state: 'stopped', reason: 'timed out' });
  } finally { vi.useRealTimers(); }
});

test.each(['keeps streaming', 'goes silent'])('a handover is timed out by silence only, for a runner that %s', async (how) => {
  let turn: PromptTurn | undefined;
  let release = (): void => undefined;
  const h = await handingOver(undefined, (asked) => new Promise<void>((resolve) => ((turn = asked), (release = resolve))));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const attempt = h.handover.start(h.request);
    await until(() => turn !== undefined);
    if (how === 'goes silent') {
      await vi.advanceTimersByTimeAsync(HANDOVER_TIMEOUT_MS);
      await expect(attempt?.done).resolves.toMatchObject({ phase: 'failed', reason: 'timeout' });
      return;
    }
    await thinkPast(HANDOVER_TIMEOUT_MS, turn!.update);
    release();
    await expect(attempt?.done).resolves.toMatchObject({ phase: 'committed' });
  } finally { vi.useRealTimers(); }
});

describe('conversations', () => {
describe('btw-runner', () => {
const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

const lead = LEAD_CHAT as SessionId;

/** Lets the in-memory pipes run until `ready` holds (no timers). */
async function until(ready: () => boolean): Promise<void> {
  for (let round = 0; round < 200 && !ready(); round += 1) await new Promise(setImmediate);
  expect(ready()).toBe(true);
}

/** Runners in memory: each records the MCP servers it was given and its prompt, and answers prompt `n` once `answer(n, text)` streams `text`. */
function runners() {
  const mcpServers: unknown[] = [];
  const prompts: string[] = [];
  const answers: ((text: string) => void)[] = [];
  const failures: ((message: string) => void)[] = [];
  const permit: (() => Promise<unknown>)[] = [];
  let killed = 0;
  const folders: string[] = [];
  const spawn: SpawnRunner = (_command, _args, cwd): RunnerProcess => {
    folders.push(cwd);
    const runner = mockRunner(7000 + prompts.length, {
      notification: () => undefined,
      request: (method, params) => {
        const body = params as { mcpServers?: unknown; prompt?: { text: string }[] };
        if (method === 'session/new') return (mcpServers.push(body.mcpServers), { sessionId: 'btw-thread', configOptions: [{ id: 'model', category: 'model' }] });
        if (method !== 'session/prompt') return {};
        prompts.push(body.prompt?.[0]?.text ?? '');
        permit.push(() => runner.peer.request('session/request_permission', {
          sessionId: 'btw-thread', toolCall: { toolCallId: 'w', kind: 'edit' },
          options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
        }));
        return new Promise((resolve, reject) => {
          failures.push((message) => reject(new Error(message)));
          answers.push((text) => {
            runner.peer.notify('session/update', { sessionId: 'btw-thread', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
            resolve({ stopReason: 'end_turn' });
          });
        });
      },
    });
    return { ...runner.child, kill: () => (killed += 1, runner.child.kill()) };
  };
  return {
    spawn, folders, mcpServers, prompts, answer: (n: number, text: string) => answers[n]?.(text), fail: (n: number, message: string) => failures[n]?.(message),
    killed: () => killed, edit: (n: number) => permit[n]?.(),
  };
}

/** A project whose primary Lead chat is mid-turn on its own runner thread, and a `/btw` runner beside it, reached through the chat procedures. */
function project() {
  const engine = testEngine();
  made.push(engine);
  const { conn, blobs } = engine;
  seedMigratedChat(conn, blobs, 'Here is the plan: build the needs view.');
  conn.db.exec(`UPDATE sessions SET model_id = 'opus', external_thread_id = 'main-thread', state = 'running' WHERE id = '${LEAD_CHAT}';
    INSERT INTO turns (session_id, ordinal, source, state, created_at, started_at) VALUES ('${LEAD_CHAT}', 2, 'owner', 'running', 50, 50);`);
  const live = runners();
  const readHost = async () => ({ rev: 1, rows: [{ do: 'Reuse', dont: 'Duplicate' }] });
  const btw = new BtwRunner({ conn, blobs, readHost, spawn: live.spawn, cwd: '/project', subscriptions: () => null, now: () => 60 });
  const reads = new ChatReads(conn, (hash) => blobs.read(hash));
  const queue = new ChatQueue(conn, blobs, () => 60);
  const handlers = chatHandlers(reads, new ChatWrites(conn, queue, () => 60), queue, undefined, btw);
  const row = (sql: string, id: string): unknown => conn.prepare(sql).get(id);
  const turn = (id: string) => row('SELECT state, stop_reason AS reason FROM turns WHERE session_id = ?', id);
  const closed = (id: string): boolean => (row('SELECT state FROM sessions WHERE id = ?', id) as { state: string }).state === 'closed';
  return { conn, live, btw, reads, handlers, turn, closed, row };
}

const LEAD_ROW = 'SELECT external_thread_id AS thread, state, updated_at AS updatedAt, (SELECT count(*) FROM turns WHERE session_id = ?1) AS turns FROM sessions WHERE id = ?1';

test('btw-compact-prompt: a /btw side question answers beside a running Lead turn in a hidden child session with no relay-mcp, leaving the Lead chat untouched', async () => {
  const { conn, live, handlers, reads, closed, row } = project();
  new OwnersStore(conn).saveApproved(0, 'main', [{
    id: 'io', job: 'Read files', paths: ['src/io/'], protectedPatterns: ['read('], pureRoots: [],
  }], new Map([['io', new Map([['read(', 0]])]]));
  const before = row(LEAD_ROW, lead);
  const { btwSessionId } = await handlers['chat.btw']({ sessionId: lead, question: ' What does the plan say? ' });
  await until(() => live.prompts.length === 1);
  expect(live.mcpServers).toEqual([[]]);
  expect(live.prompts[0]).toContain('| Reuse | Duplicate |');
  expect(live.prompts[0]).toContain('# Subsystem Owner List\n\n- `Read files` — `src/io/`');
  expect(live.prompts[0]).toMatch(/Here is the plan: build the needs view\.[\s\S]*\/btw[\s\S]*What does the plan say\?$/u);
  expect(live.prompts[0]?.split(OWNER_VOICE_RULE)).toHaveLength(2);
  // Hidden while it runs: no chat in the list, no agent in the Agents rail.
  const listed = reads.list({});
  expect(listed.chats.map((chat) => chat.sessionId)).toEqual([lead]);
  expect(listed.running ?? []).toEqual([]);
  // It runs in the live repository, so a write it asks for is refused.
  await expect(live.edit(0)).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
  live.answer(0, 'It says: build the needs view.');
  await until(() => closed(btwSessionId));
  const items = reads.transcriptPage(btwSessionId, {}).items ?? [];
  expect(items.map((item) => [item.kind, 'text' in item ? item.text : null])).toEqual([
    ['user_message', 'What does the plan say?'], ['assistant_message', 'It says: build the needs view.'],
  ]);
  expect(row(LEAD_ROW, lead)).toEqual(before);
  expect(live.killed()).toBe(1);
});

test('/btw runs at most 2 at once, each ended by the owner\'s stop, its timeout or the drain', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { live, btw, handlers, turn, closed } = project();
  const stopped = btw.ask(lead, 'First?');
  const timed = btw.ask(lead, 'Second?');
  expect(() => btw.ask(lead, 'Third?')).toThrow('At most 2 side questions');
  await until(() => live.prompts.length === 2);

  await handlers['chat.end']({ how: 'stop', sessionId: stopped });
  expect(turn(stopped)).toMatchObject({ state: 'stopped' });
  expect(closed(stopped)).toBe(true);

  vi.advanceTimersByTime(BTW_TIMEOUT_MS);
  await until(() => closed(timed));
  expect(turn(timed)).toEqual({ state: 'stopped', reason: 'timed out' });

  const drained = btw.ask(lead, 'Fourth?');
  await until(() => live.prompts.length === 3);
  await btw.close();
  expect(turn(drained)).toEqual({ state: 'stopped', reason: 'the engine stopped' });
  expect(closed(drained)).toBe(true);
  expect(live.killed()).toBe(3);
  expect(() => btw.ask(lead, 'Fifth?')).toThrow('draining');
});

});

describe('invitation', () => {
const lead = {
  sessionId: 'lead', agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null,
} as const;

for (const status of ['untracked', 'ready']) {
  test(`Lead offers setup once when onboarding is ${status}`, async ({ onTestFinished }) => {
    const engine = testEngine();
    const { conn, blobs } = engine;
    const { repo, cleanup } = tempRepo();
    onTestFinished(cleanup);
    onTestFinished(engine.remove);
    seedPrimaryLead(conn, 'lead');
    const { now, set } = testClock(41);
    const records = new SessionRecords(conn, blobs, lead, now);
    const invite = ownerInvitation(conn, blobs, repo, now);
    let turn = records.startTurn('owner');
    const questions = conn.prepare("SELECT id FROM items WHERE session_id = 'lead' AND kind = 'question'");
    if (status !== 'untracked') {
      conn.transaction(() => writeOnboarding(conn, { state: { ...readOnboarding(conn).state, startOnboarding: true } }));
      await invite('lead', turn);
      expect(questions.all()).toEqual([]);
      turn = records.startTurn('owner');
      await invite('lead', turn);
      expect(questions.all()).toEqual([]);
      if (status === 'ready') {
        await rpc(engine, 'pipeline.tests', { op: 'set', command: 'true' });
        await rpc(engine, 'files.saveDoc', { title: 'Guide', summary: 'Setup', alwaysInclude: true, body: 'Run checks' });
      } else {
        await rpc(engine, 'project.onboarding', { op: status === 'complete' ? 'complete' : 'dismiss' });
      }
    }
    await invite('lead', turn);
    if (status === 'complete') {
      expect(questions.all()).toEqual([]);
      set(43);
      await invite('lead', records.startTurn('owner'));
    }
    const id = questions.get()?.['id'];
    expect(id).toBeTypeOf('number');
    expect(readOnboarding(conn).state).toMatchObject({ ownersInvitedItemId: id });
    new ItemPayloads(conn, blobs, now).write(Number(id), JSON.stringify({ state: 'skipped' }));
    await invite('lead', records.startTurn('owner'));
    expect(questions.all()).toEqual([{ id }]);
  });
}

test('a failed receipt rolls back the question and event, then a retry delivers once after a skip and restart', async ({ onTestFinished }) => {
  const { conn, blobs, remove, dir, session } = testEngine();
  onTestFinished(remove);
  seedPrimaryLead(conn, 'lead');
  const { now } = testClock();
  const resume = (db: typeof conn) => new SessionRecords(db, blobs, lead, now);
  const records = resume(conn);
  const turn = records.startTurn('owner');
  const stream = new TurnStream(records, turn, now);
  const payloads = new ItemPayloads(conn, blobs, now);
  stream.update({ sessionUpdate: 'question', questionKind: 'approval', state: 'open' });
  expect(stream.inviteOwners()).toBe(false);
  const prior = conn.prepare('SELECT id FROM items').get() as { id: number };
  payloads.write(prior.id, JSON.stringify({ state: 'declined' }));

  conn.db.exec(`UPDATE project_settings SET onboarding_state_json = '{"completedAt":42}';
    CREATE TEMP TRIGGER fail_receipt AFTER UPDATE OF onboarding_state_json ON project_settings
    BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
  const changes: string[] = [];
  onTestFinished(conn.onChange(({ table }) => changes.push(table)));
  const events = conn.prepare("SELECT subject, json_extract(payload_json, '$.itemId') AS id FROM domain_events WHERE kind = 'lead.question_open'");
  expect(() => stream.inviteOwners()).toThrow('receipt failed');
  expect(changes).toEqual([]);
  expect(conn.prepare('SELECT id FROM items').all()).toEqual([prior]);
  expect(events.all()).toEqual([]);
  expect(readOnboarding(conn).state).not.toHaveProperty('ownersInvitedItemId');

  conn.db.exec('DROP TRIGGER fail_receipt');
  expect(stream.inviteOwners()).toBe(true);
  const { id } = conn.prepare("SELECT id FROM items WHERE ordinal = 2 AND kind = 'question'").get() as { id: number };
  expect(readOnboarding(conn).state).toMatchObject({ completedAt: 42, ownersInvitedItemId: id });
  expect(changes.filter((table) => table === QUESTION_CARDS)).toHaveLength(1);
  const card = JSON.parse(payloads.read(id) ?? '{}') as Record<string, unknown>;
  expect(card).toMatchObject({
    questionKind: 'choice', state: 'open',
    title: 'Should I draft a list of this project’s modules for your review? It shows which part of the code handles each job.',
    options: [{ label: 'Draft modules' }, { label: 'No thanks' }],
  });
  payloads.write(id, JSON.stringify({ ...card, state: 'skipped' }));
  expect(events.all()).toEqual([{ subject: 'lead', id }]);
  await session.drain();
  const reopened = openProjectDatabase(join(dir, 'project.db'), now);
  onTestFinished(() => reopened.db.close());
  const next = resume(reopened);
  expect(next.inviteOwners(next.startTurn('owner'))).toBe(false);
  expect(reopened.prepare('SELECT owners_configured FROM project_settings').get()).toEqual({ owners_configured: 0 });
});

});

describe('handover-brief', () => {
const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0)) await entry.remove();
});

const brief = {
  focus: 'Run the handover tests next.', decisions: 'Keep the old chat until the brief is ready.',
  deferredRejected: 'None known', preferences: 'Short answers.', openQuestions: 'None known.',
};
const reply = (change: Record<string, unknown> = {}): string => JSON.stringify({ ...brief, ...change });

const clean = (text: string) => ({ state: 'done' as const, stopReason: 'end_turn', text });

test('a malformed clean reply is asked for once more, format only, and never a third time', async () => {
  const asked: string[] = [];
  const answers = ['nope', reply()];
  await expect(requestHandoverBrief(buildHandoverPrompt(), async (prompt) => {
    asked.push(prompt);
    return clean(answers.shift() ?? '');
  })).resolves.toEqual(brief);
  expect(asked).toHaveLength(2);
  expect(asked[1]).toContain('Fix only the format');

  let turns = 0;
  await expect(requestHandoverBrief('p', async () => clean(`${++turns}`))).rejects.toThrow(HandoverBriefError);
  expect(turns).toBe(2);
});

});

describe('handover-fork', () => {
const made: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const remove of made.splice(0).reverse()) await remove();
});

/** The `fork`-bearing parts of the `initialize` and `session/fork` answers captured live on 2026-12-26 (account details and most choices removed). */
const options = (model: string, effortId: string) => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: model, name: model }] },
  { id: effortId, name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
];
const mode = (currentValue: string, ...values: string[]) => (
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue, options: values.map((value) => ({ value, name: value })) });
const CAPTURED = {
  claude: {
    model: 'opus',
    initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { additionalDirectories: {}, close: {}, fork: {}, resume: {} } } },
    fork: { sessionId: '45c059cf-04b7-46cb-828a-9f90692c0063', modes: { currentModeId: 'auto', availableModes: [{ id: 'default', name: 'Manual' }] }, configOptions: options('opus', 'effort') },
  },
  agy: {
    model: 'gemini-4-neon',
    initialize: {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true, load_session: true,
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} }, session_capabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
      },
    },
    fork: { sessionId: 'c058c036-de66-4c62-952c-203bad6de527', configOptions: [...options('gemini-4-neon', 'thought_level'), mode('default', 'default', 'accept-edits', 'plan')] },
  },
  codex: {
    model: 'gpt-6.3-astra',
    initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {}, close: {}, delete: {}, fork: {} } } },
    fork: { sessionId: '01a2b003-b0c1-7d52-9f0a-5e1f0c9d7a11', configOptions: [
      ...options('gpt-6.3-astra', 'reasoning_effort'), mode('workspace-write', 'read-only', 'workspace-write', 'agent', 'agent-full-access'),
    ] },
  },
};
const NO_FORK = { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } };

interface Script {
  readonly initialize?: unknown;
  readonly fork?: unknown;
  /** Never answers `session/set_config_option`. */
  readonly stuckConfig?: boolean;
  /** One per prompt: streams what it says and answers how the turn ended. */
  readonly turns?: readonly ((say: (update: Record<string, unknown>) => void, ask: () => Promise<unknown>) => unknown)[];
  /** The second runner started hangs: it never answers `session/close` and ignores SIGTERM. */
  readonly hung?: boolean;
}

const says = (text: string, stopReason = 'end_turn') => (say: (update: Record<string, unknown>) => void) => {
  say({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  return { stopReason };
};

function runners(script: Script) {
  const forked = (): unknown => {
    if (script.fork instanceof Error) throw script.fork;
    return script.fork ?? CAPTURED.claude.fork;
  };
  const calls: [string, Record<string, unknown>][] = [];
  const signals: string[] = [];
  const cwds: string[] = [];
  const envs: Readonly<Record<string, string>>[] = [];
  const launches: (readonly string[])[] = [];
  /** The settings agy is pointed at, read as it starts (from its data folder, as it resolves them). */
  const agySettings: unknown[] = [];
  const permitted: unknown[] = [];
  let turn = 0;
  const spawn: HandoverForkOptions['spawn'] = (_command, args, cwd, env = {}) => {
    cwds.push(cwd);
    launches.push(args);
    const cliDir = args[args.indexOf('--cli_dir_name') + 1];
    if (args.includes('--cli_dir_name')) agySettings.push(JSON.parse(readFileSync(resolve('/home/owner/.gemini/antigravity-cli', cliDir ?? '', 'settings.json'), 'utf8')));
    envs.push(env);
    const hung = script.hung === true && cwds.length > 1;
    const runner = mockRunner(8000 + cwds.length, {
      notification: (method, params) => void calls.push([method, params as Record<string, unknown>]),
      request: (method, params) => {
        calls.push([method, params as Record<string, unknown>]);
        if (method === 'initialize') return script.initialize ?? CAPTURED.claude.initialize;
        if (method === 'session/new') return { sessionId: 'fresh-thread', configOptions: options('opus', 'effort') };
        if (method === 'session/fork') return forked();
        if (method === 'session/set_config_option') return script.stuckConfig ? new Promise(() => undefined) : {};
        if (method === 'session/close') return hung ? new Promise(() => undefined) : {};
        const sessionId = (params as { sessionId: string }).sessionId;
        const say = (update: Record<string, unknown>): void => runner.peer.notify('session/update', { sessionId, update });
        const ask = async (): Promise<unknown> => permitted.push(await runner.peer.request('session/request_permission', {
          sessionId, toolCall: { toolCallId: 'x', kind: 'read' }, options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
        }));
        return script.turns?.[turn++]?.(say, ask) ?? says('the brief')(say);
      },
    });
    const child: RunnerProcess = {
      ...runner.child,
      kill: (signal = 'SIGTERM') => {
        signals.push(signal);
        return hung && signal !== 'SIGKILL' ? true : runner.child.kill();
      },
    };
    return child;
  };
  return { spawn, calls, signals, cwds, envs, launches, agySettings, permitted, methods: () => calls.map(([method]) => method) };
}

/** A project whose primary Lead chat has a saved conversation `main-thread` on `runner`, and a place for runtime folders. */
function project(script: Script = {}, runner = 'claude', model = 'opus', subscriptions: readonly Subscription[] | null = null) {
  const engine = testEngine();
  made.push(() => engine.remove());
  const { conn, blobs } = engine;
  seedMigratedChat(conn, blobs, 'We agreed to ship the needs view first.');
  conn.db.prepare("UPDATE sessions SET runner_kind = ?, model_id = ?, effort = 'high', external_thread_id = 'main-thread' WHERE id = ?").run(runner, model, LEAD_CHAT);
  const runtimeRoot = mkdtempSync(join(tmpdir(), 'handover-test-'));
  made.push(() => rmSync(runtimeRoot, { recursive: true, force: true }));
  const live = runners(script);
  const teardowns: Promise<void>[] = [];
  const host: HandoverForkOptions = {
    conn, blobs, spawn: live.spawn, cwd: '/project', runtimeRoot, subscriptions: () => subscriptions, onTeardown: (ended) => void teardowns.push(ended),
  };
  /** Waits out the teardown left running behind a returned brief. */
  const settled = async (): Promise<void> => void await Promise.all(teardowns);
  const run = (request: Partial<HandoverRequest> = {}): Promise<HandoverReply> => generateHandover(host, {
    sourceSessionId: LEAD_CHAT, prompt: 'Write the brief.', retryPrompt: 'JSON only.', accepts: (text) => text.includes('brief'), ...request,
  });
  const source = (): unknown => [
    conn.prepare('SELECT * FROM sessions WHERE id = ?').get(LEAD_CHAT),
    conn.prepare('SELECT * FROM turns WHERE session_id = ?').all(LEAD_CHAT),
    conn.prepare('SELECT * FROM items WHERE session_id = ?').all(LEAD_CHAT),
  ];
  /** Nothing of an attempt is left: its child session closed, no process row, no runtime folder. */
  const spotless = (): void => {
    expect(conn.prepare("SELECT count(*) AS n FROM sessions WHERE parent_session_id = ? AND state <> 'closed'").get(LEAD_CHAT)).toEqual({ n: 0 });
    expect(conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
    expect(readdirSync(runtimeRoot)).toEqual([]);
  };
  return { conn, live, run, source, spotless, settled, runtimeRoot };
}

const failure = (reason: HandoverError['reason']) => expect.objectContaining({ reason });

/** Lets the in-memory pipes run until `ready` holds (no timers). */
async function until(ready: () => boolean): Promise<void> {
  for (let round = 0; round < 200 && !ready(); round += 1) await new Promise(setImmediate);
  expect(ready()).toBe(true);
}

test.each(['claude'] as const)('%s: the brief comes from a distinct tool-free copy, the source conversation never loaded or prompted', async (runner) => {
  const { initialize, fork, model } = CAPTURED[runner];
  const { conn, live, run, source, spotless, settled } = project({ initialize, fork }, runner, model);
  const before = source();
  await expect(run()).resolves.toEqual({ text: 'the brief', mode: 'fork' });
  await settled();
  expect(live.methods().filter((method) => method !== 'session/set_config_option')).toEqual(['initialize', 'session/fork', 'session/prompt', 'session/close']);
  expect(live.calls[1]?.[1]).toMatchObject({ sessionId: 'main-thread', cwd: '/project', mcpServers: [], _meta: { disableBuiltInTools: true } });
  // Everything after the copy speaks to the copy alone.
  expect(new Set(live.calls.slice(2).map(([, params]) => params['sessionId']))).toEqual(new Set([fork.sessionId]));
  expect(conn.prepare('SELECT agent_name, is_primary_lead FROM sessions WHERE parent_session_id = ?').all(LEAD_CHAT))
    .toEqual([{ agent_name: 'Handover brief', is_primary_lead: 0 }]);
  expect(source()).toEqual(before);
  expect(live.signals).toContain('SIGTERM');
  spotless();
});

test('codex is started without its apps and plugins, and never prompted when it offers no asking mode', async () => {
  const { initialize, fork, model } = CAPTURED.codex;
  vi.stubEnv('CODEX_CONFIG', JSON.stringify({ model_verbosity: 'low', 'features.apps': true, features: { goals: false } }));
  made.push(() => void vi.unstubAllEnvs());
  const { live, run, spotless } = project({ initialize, fork: { ...fork, configOptions: options(model, 'reasoning_effort') } }, 'codex', model);
  await expect(run()).rejects.toEqual(failure('generation_failed'));
  expect(JSON.parse(live.envs[0]?.['CODEX_CONFIG'] ?? '')).toEqual({ model_verbosity: 'low', features: { goals: false, apps: false, plugins: false } });
  expect(live.methods()).not.toContain('session/prompt');
  expect(live.methods()).toContain('session/close');
  spotless();
});

test.each(['timeout'] as const)('on %s a hung runner is cancelled, closed, killed outright after 5s and its folder removed', async (reason) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { live, run, spotless, runtimeRoot } = project({ initialize: NO_FORK, hung: true, turns: [() => new Promise(() => undefined)] });
  const owner = new AbortController();
  const ran = expect(run({ signal: owner.signal })).rejects.toEqual(failure(reason));
  await until(() => live.methods().includes('session/prompt'));
  expect(readdirSync(runtimeRoot)).toHaveLength(1);
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(HANDOVER_TIMEOUT_MS);
  else owner.abort();
  await until(() => live.methods().includes('session/close'));
  expect(live.methods()).toContain('session/cancel');
  expect(live.signals).not.toContain('SIGKILL');
  await vi.advanceTimersByTimeAsync(5_000);
  await ran;
  expect(live.signals).toContain('SIGKILL');
  spotless();
});

test('a `none` session is given no MCP server or tool token, whatever it is handed', async () => {
  const engine = testEngine();
  made.push(() => engine.remove());
  const live = runners({});
  const tools = new ToolServer({});
  const grant = vi.spyOn(tools, 'grant');
  const session = await AcpSession.start({
    conn: engine.conn, blobs: engine.blobs, spawn: live.spawn, dialect: dialectFor('claude'), route: { runner: 'claude', model: 'opus' }, agentName: 'Handover brief',
    caller: { role: 'chat', sessionId: 's', dispatchId: null }, cwd: '/project', command: ['claude-acp'], permissions: 'none',
    tools: { server: tools, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] }, toolBridge: 'cli',
    externalMcp: [{ id: 'docs', slug: 'docs', transport: 'stdio', command: 'docs', args: [], env: [] }],
  });
  await session.shutdown();
  expect(grant).not.toHaveBeenCalled();
  expect(live.calls.find(([method]) => method === 'session/new')?.[1]).toMatchObject({ mcpServers: [] });
});
});
});

describe('wakes', () => {
const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

function reportMail(conn: SqlConnection, to: string, body: string, n: number, blobs?: BlobStore): number {
  return conn.transaction(() => keepMail(conn, {
    route: 'quick', eventKey: n.toString(16).padStart(64, '0'), to, body, at: 1,
  }, blobs))!;
}

/** A scheduler on the `lead` session whose deferred wakes run only when `settle` is awaited. */
function harness(fail = false, gate?: Promise<void>): { conn: SqlConnection; scheduler: WakeScheduler; prompts: string[]; state: { busy: boolean; ack: boolean }; mail(body: string, bodyHash?: string): void; settle(): Promise<void> } {
  const conn = dispatchProject();
  let sequence = 0;
  const blobs = { read: (hash: string) => `whole body of ${hash.slice(0, 4)}` };
  const queue: (() => void)[] = [];
  const prompts: string[] = [];
  // `ack` off stands for a turn that never finishes cleanly, so nothing marks its mail read.
  const state = { busy: false, ack: true };
  const scheduler = new WakeScheduler(conn, {
    busy: () => state.busy,
    deliver: (_session, prompt, mailIds) => {
      prompts.push(prompt);
      // Stands in for the turn: finishing cleanly marks the mail it carried read.
      const ended = (): Promise<'delivered'> => {
        if (fail) return Promise.reject(new Error('runner unavailable'));
        if (state.ack && conn.db.isOpen) conn.prepare('UPDATE agent_mail SET read_at = 9 WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(mailIds));
        return Promise.resolve('delivered');
      };
      return gate ? gate.then(ended) : ended();
    },
  }, blobs, (run) => queue.push(run), () => 9);
  return {
    conn, scheduler, prompts, state,
    mail(body, bodyHash) {
      const id = reportMail(conn, 'lead', body, ++sequence);
      if (bodyHash) conn.prepare('UPDATE agent_mail SET body_hash = ? WHERE id = ?').run(bodyHash, id);
    },
    async settle() {
      while (queue.length > 0) {
        queue.shift()?.();
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
  };
}

const unread = (conn: SqlConnection): unknown => conn.prepare('SELECT count(*) AS n FROM agent_mail WHERE read_at IS NULL').get();

test('mail to a busy Lead waits, then all of it is delivered in one turn once the Lead is idle', async () => {
  const { conn, scheduler, prompts, state, mail, settle } = harness();
  state.busy = true;
  mail('Slice A merged');
  mail('Slice B failed');
  mail('Slice C lead-in…', 'c0ffee'.padEnd(64, '0')); // a large body, kept in a blob
  await settle();
  expect(prompts).toEqual([]);

  state.busy = false;
  scheduler.notify('lead');
  await settle();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatch(/3 new messages[\s\S]*Slice A merged[\s\S]*Slice B failed[\s\S]*whole body of c0ff/);
  expect(unread(conn)).toEqual({ n: 0 });
});

test('a failed wake is not retried at once, and after 3 in a row the session is parked with its mail kept unread', async () => {
  const { conn, prompts, mail, settle } = harness(true);
  mail('Slice A merged');
  await settle();
  expect(prompts).toHaveLength(1);

  mail('Slice B merged');
  await settle();
  mail('Slice C merged');
  await settle();
  expect(prompts).toHaveLength(3);
  expect(conn.prepare("SELECT wake_failures AS failures FROM sessions WHERE id = 'lead'").get()).toEqual({ failures: 3 });

  const dir = mkdtempSync(join(tmpdir(), 'parked-'));
  const blobs = new BlobStore(dir);
  const dispatcher = new EventDispatcher(conn as ReturnType<typeof testProject>, blobs, listeners(conn, blobs));
  vi.useFakeTimers({ now: 1, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const reminders = new ReminderEngine({ conn, blobs });
  try {
    reminders.set('lead', { note: 'Check the release', afterSeconds: 1 });
    vi.setSystemTime(1001);
    expect(reminders.tick()).toBe(1);
    const pending = conn.prepare("SELECT id, body FROM agent_mail WHERE kind = 'reminder'").get();
    const inbox = () => inboxSource(conn, Date.now).load().items.filter(item => item.kind === 'chat');
    const due = inbox();
    expect(due).toMatchObject([{ sessionId: 'lead', subtitle: 'Check the release' }]);
    dispatcher.start();
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(prompts).toHaveLength(3);
    expect(inbox()).toEqual(due);
    const writes = new ChatWrites(conn, new ChatQueue(conn, blobs, Date.now), Date.now);
    writes.markInbox({ op: 'markRead', kind: 'chat', entityId: 'lead', occurrence: due[0]!.occurrence });
    expect(inbox()).toEqual([]);
    expect(unread(conn)).toEqual({ n: 4 });
    expect(conn.prepare(`SELECT id, body FROM agent_mail JOIN event_deliveries ON event_key = 'lead:' || event_id
      WHERE state = 'delivered' AND read_at IS NULL AND wake_turn_id IS NULL`).get()).toEqual(pending);
  } finally {
    reminders.close();
    await dispatcher.drain();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A promise settled by hand, so a delivery can be held in flight while the test closes things under it. */
function deferred(): { promise: Promise<void>; release(): void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

test.each([true])('a delivery (failing: %s) that settles after the scheduler is closed leaves its mail unread and counts no failure', async (fail) => {
  const held = deferred();
  const { conn, scheduler, state, mail, settle: run } = harness(fail, held.promise);
  mail('Slice A merged');
  await run();

  scheduler.close();
  state.ack = false; // a closing engine interrupts the turn
  held.release();
  await run();
  expect(unread(conn)).toEqual({ n: 1 });
  expect(conn.prepare("SELECT wake_failures AS failures FROM sessions WHERE id = 'lead'").get()).toEqual({ failures: 0 });
});

async function settle(ready?: () => boolean, rounds = 200): Promise<void> {
  if (!ready) {
    for (let round = 0; round < rounds; round += 1) await new Promise(setImmediate);
    return;
  }
  await vi.waitFor(() => {
    if (!ready()) throw new Error('Runner did not settle');
  }, { timeout: 5_000, interval: 5 });
}

/** A runner in memory whose every prompt is recorded; while `held`, a turn ends only once `release` is called. */
function heldRunner(options: { steering?: boolean; holdInit?: boolean } = {}) {
  const prompts: string[] = [];
  const calls: string[] = [];
  const state = { held: false, stopReason: 'end_turn', holdInit: options.holdInit ?? false, release: (): void => undefined, releaseInit: (): void => undefined };
  const configOptions = [{ id: 'model', category: 'model' }];
  const spawn: AcpSessionOptions['spawn'] = () => mockRunner(9, {
    notification: (method) => {
      calls.push(method);
      if (method === 'session/cancel') state.release();
    },
    request: (method, params) => {
      calls.push(method);
      if (method === 'initialize') {
        const init = { agentCapabilities: { loadSession: true, ...(options.steering ? { _meta: { steering: { supported: true } } } : {}) } };
        return state.holdInit ? new Promise((resolve) => (state.releaseInit = () => resolve(init))) : Promise.resolve(init);
      }
      if (method === 'session/new') return Promise.resolve({ sessionId: 'thread-1', configOptions });
      if (method === 'session/load') return Promise.resolve({ configOptions });
      if (method === '_session/steering') return Promise.resolve({ outcome: 'injected' });
      if (method !== 'session/prompt') return Promise.resolve({});
      prompts.push((params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
      const ended = { stopReason: state.stopReason };
      return state.held ? new Promise((resolve) => (state.release = () => resolve(ended))) : Promise.resolve(ended);
    },
  }).child;
  return { prompts, calls, state, spawn };
}

/**
 * The primary Lead chat as `main.ts` wires it: its runner tells the scheduler when it goes idle, the scheduler queues the
 * notes as Relay's own message and runs it, and a fresh Lead thread's first prompt is assembled with the standards and docs.
 */
async function wiredLead(spawn: AcpSessionOptions['spawn'], model: string | null = 'opus') {
  let scheduler: WakeScheduler | null = null;
  let chatQueue!: ChatQueue;
  let chatRunner!: ChatRunner;
  let blobStore!: BlobStore;
  const dir = mkdtempSync(join(tmpdir(), 'relay-wakes-'));
  const engine = testEngine({}, undefined, (conn, blobs) => {
    blobStore = blobs;
    chatQueue = new ChatQueue(conn, blobs, () => 42);
    chatRunner = new ChatRunner({
      conn, blobs, spawn, cwd: '/project', now: () => 42, subscriptions: () => null,
      tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      assemble: promptAssembler(conn, { recordsDir: join(dir, 'records'), readHost: async () => ({ rev: 1, rows: [{ do: 'Be plain.', dont: 'Use jargon.' }] }) }),
      onIdle: (sessionId) => scheduler?.notify(sessionId),
    });
    scheduler = new WakeScheduler(conn, { busy: (sessionId) => chatRunner.busy(sessionId), deliver: wakeDelivery(conn, chatQueue, chatRunner) }, blobs);
    return chatRunner;
  }, undefined, dir);
  made.push({ remove: async () => { await engine.remove(); rmSync(dir, { recursive: true, force: true }); } });
  mkdirSync(join(dir, 'records', 'docs'), { recursive: true });
  writeFileSync(join(dir, 'records', 'docs', 'house.md'), '---\ntitle: House\nsummary: House guide.\nalwaysInclude: true\n---\n\nHouse notes.\n');
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  if (model) await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: model });
  let sequence = 0;
  const report = (body: string): void => {
    reportMail(engine.conn, sessionId, body, ++sequence, blobStore);
  };
  const unread = (): unknown => engine.conn.prepare('SELECT count(*) AS n FROM agent_mail WHERE read_at IS NULL').get();
  return { engine, blobs: blobStore, lead: sessionId, queue: chatQueue, runner: chatRunner, report, unread, notify: () => scheduler?.notify(sessionId) };
}

test('a worker\'s report wakes an idle Lead once, waits for a busy Lead\'s turn to end, and never wakes a chat the owner stopped until they write', async () => {
  const live = heldRunner();
  const { engine, lead, report, unread, notify } = await wiredLead(live.spawn);

  new EngineeringStandardsStore(engine.conn, 'project').save(0, [{ do: 'Share logic.', dont: 'Duplicate.' }]);
  // Idle: woken at once, by one turn, its fresh thread given the standards and docs, the notes kept as Relay's own message.
  report('Task t1 "Build" completed.');
  await settle(() => live.prompts.length === 1);
  await settle();
  expect(live.prompts).toHaveLength(1);
  expect(live.prompts[0]).toContain(GUIDE_INDEX);
  expect(live.prompts[0]).toMatch(/# Engineering standards[\s\S]*Be plain\.[\s\S]*Share logic\.[\s\S]*House notes\.[\s\S]*1 new message[\s\S]*Task t1 "Build" completed\./);
  expect(engine.conn.prepare('SELECT pack_name AS pack FROM knowledge_deliveries WHERE session_id = ?').all(lead)).toEqual([{ pack: 'docs/house.md' }]);
  // Relay's own message and turn: never one Retry or Edit may replace.
  expect(engine.conn.prepare(`SELECT json_extract(i.payload_json, '$.source') AS said, t.source AS turn FROM items AS i JOIN turns AS t ON t.id = i.turn_id
    WHERE i.kind = 'user_message'`).all()).toEqual([{ said: 'system', turn: 'system' }]);
  expect(unread()).toEqual({ n: 0 });

  // Busy: the report waits for the owner's turn to end, then wakes Lead.
  live.state.held = true;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Plan the views' });
  await settle(() => live.prompts.length === 2);
  report('Task t2 "Test" failed.');
  await settle();
  expect(live.prompts).toHaveLength(2);
  live.state.held = false;
  live.state.release();
  await settle(() => live.prompts.length === 3);
  expect(live.prompts[2]).not.toContain(GUIDE_INDEX);
  expect(live.prompts[2]).toContain('Task t2 "Test" failed.');

  // Stopped by the owner: the report stays unread until they write; their turn runs first, then the wake.
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  report('Task t3 "Ship" completed.');
  await settle();
  expect([live.prompts.length, unread()]).toEqual([3, { n: 1 }]);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Carry on' });
  await settle(() => live.prompts.length === 5);
  expect(live.prompts.slice(3)).toEqual(['Carry on', expect.stringContaining('Task t3 "Ship" completed.')]);
  expect(unread()).toEqual({ n: 0 });

  // Drained: a wake queued now never reaches the closed database.
  await engine.session.drain();
  notify();
  await settle();
  expect(live.prompts).toHaveLength(5);
});

test('an owner steer never folds into a starting or streaming system wake turn, interrupting the wake so the steer runs cleanly as its own turn', async () => {
  const live = heldRunner({ steering: true, holdInit: true });
  const { engine, lead, queue, runner } = await wiredLead(live.spawn);

  // Starting (`!turn.prompted`): steering interrupts the wake before its prompt is sent, so the owner steer runs as its own turn and settles open questions.
  const card = engine.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'question', ?, 1, 1)`);
  card.run(lead, 'question:confirm', 1, JSON.stringify({ title: 'Proceed?', state: 'open' }));
  card.run(lead, 'question:deploy', 2, JSON.stringify({ title: 'Deploy?', state: 'open', questionKind: 'approval' }));
  engine.conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(lead);
  const wake1 = engine.conn.transaction(() => queue.append(lead, queue.store({ text: 'First wake.' }, false, 'system'), false, 'system')).turnId;
  const wake1Run = runner.sent(lead);
  await settle(() => live.calls.includes('initialize'));

  const steer1 = rpc(engine, 'chat.send', { kind: 'steer', sessionId: lead, text: 'Stop and do X instead' });
  await settle(() => (engine.conn.prepare('SELECT state FROM turns WHERE id = ?').get(wake1) as { state: string }).state === 'stopped');
  live.state.holdInit = false;
  live.state.releaseInit();
  await Promise.all([wake1Run, steer1]);
  await settle(() => live.prompts.length === 1);
  await settle();

  expect(live.prompts).toHaveLength(1);
  // The steer is the whole turn (what follows the hand-over a new runner is given): the interrupted wake's mail is not folded into it.
  expect(live.prompts[0]?.split('\n\n---\n\n').at(-1)).toBe('Stop and do X instead');
  expect(live.calls).not.toContain('_session/steering');
  // The owner's steer answers the conversational card in text, so it is skipped; the approval card stays open for its click, and the chat keeps waiting on it.
  expect(engine.conn.prepare("SELECT item_key AS key, json_extract(payload_json, '$.state') AS state FROM items WHERE kind = 'question' ORDER BY ordinal").all())
    .toEqual([{ key: 'question:confirm', state: 'skipped' }, { key: 'question:deploy', state: 'open' }]);
  expect(engine.conn.prepare('SELECT state FROM sessions WHERE id = ?').get(lead)).toEqual({ state: 'needs_user' });

  // Streaming on a steerable runner (`turn.prompted === true`): steering still cancels the wake instead of calling `_session/steering`.
  live.state.held = true;
  const wake2 = engine.conn.transaction(() => queue.append(lead, queue.store({ text: 'Second wake.' }, false, 'system'), false, 'system')).turnId;
  const wake2Run = runner.sent(lead);
  await settle(() => live.prompts.length === 2);

  const steer2 = rpc(engine, 'chat.send', { kind: 'steer', sessionId: lead, text: 'Handle this now' });
  await settle(() => live.prompts.length === 3);
  live.state.held = false;
  live.state.release();
  await Promise.all([wake2Run, steer2]);
  await settle();

  expect(live.calls).not.toContain('_session/steering');
  expect(live.calls).toContain('session/cancel');
  expect(live.prompts.slice(1)).toEqual(['Second wake.', 'Handle this now']);
  expect(engine.conn.prepare('SELECT id, source, state, stop_reason AS reason FROM turns WHERE id IN (?, ?) ORDER BY id').all(wake1, wake2))
    .toEqual([
      { id: wake1, source: 'system', state: 'stopped', reason: 'steered' },
      { id: wake2, source: 'system', state: 'stopped', reason: 'steered' },
    ]);
});

test('a wake claims its exact mail for its turn: read only as that turn finishes, 50 at a time', async () => {
  const live = heldRunner();
  const { engine, lead, unread } = await wiredLead(live.spawn);
  for (let n = 1; n <= 51; n += 1) reportMail(engine.conn, lead, `Note ${n}.`, n);

  live.state.held = true;
  await settle(() => live.prompts.length === 1);
  const turn = (engine.conn.prepare("SELECT id FROM turns WHERE source = 'system' AND state = 'running'").get() as { id: number }).id;
  expect(engine.conn.prepare('SELECT count(*) AS n FROM agent_mail WHERE wake_turn_id = ?').get(turn)).toEqual({ n: 50 });
  expect(unread()).toEqual({ n: 51 });

  live.state.held = false;
  live.state.release();
  await settle(() => (unread() as { n: number }).n === 0);
  expect(live.prompts).toHaveLength(2);
  expect(live.prompts[1]).toContain('1 new message:');
});

test('restart releases an interrupted claim and skips legacy reports, archived chats and reports addressed to another chat', async () => {
  const { conn, scheduler, prompts, settle: run } = harness();
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, state, archived_at, created_at, updated_at) VALUES
    ('old', 'Lead history', 'claude', 'open', 1, 1, 1), ('other', 'Helper', 'claude', 'idle', NULL, 1, 1);
    INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (90, 'lead', 90, 'system', 'queued', 1);
    INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, event_key) VALUES
      ('lead', 'report', 'Old', 1, NULL), ('lead', 'report', 'Held', 1, 'slice-held:s1:1'),
      ('old', 'reminder', 'Left', 1, NULL), ('lead', 'reminder', 'Due', 1, NULL),
      ('other', 'reminder', 'Scoped', 1, NULL);`);
  conn.db.exec(`INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, event_key, wake_turn_id) VALUES
    ('other', 'report', 'Wrong chat', 1, 'lead:' || printf('%064x', 1), NULL),
    ('lead', 'report', 'Kept', 1, 'lead:' || printf('%064x', 2), 90)`);
  scheduler.recover();
  scheduler.recover();
  await run();
  expect(prompts.toSorted()).toEqual(['Due', 'Scoped'].map(note => `You have 1 new message:\n\n[reminder from Relay] ${note}`));
  conn.prepare('DELETE FROM turns WHERE id = 90').run();
  scheduler.notify('lead');
  await run();
  expect(prompts.at(-1)).toContain('Kept');
  expect(conn.prepare('SELECT body FROM agent_mail WHERE read_at IS NULL ORDER BY id').all().map(row => row.body))
    .toEqual(['Old', 'Held', 'Left', 'Wrong chat']);
});
});
