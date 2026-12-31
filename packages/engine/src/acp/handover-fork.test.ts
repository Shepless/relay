import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Subscription } from '@relay-v3/contract';
import { afterEach, expect, test, vi } from 'vitest';
import { dialectFor } from '../dialects/registry';
import { ToolServer } from '../tools/server';
import { LEAD_CHAT, seedMigratedChat, testEngine } from '../views/fixture';
import { mockRunner } from './fixture';
import { generateHandover, HANDOVER_TIMEOUT_MS, HandoverError, type HandoverForkOptions, type HandoverReply, type HandoverRequest } from './handover-fork';
import { RpcError } from './rpc';
import type { RunnerProcess } from '../execution/agent-launch';
import { AcpSession } from './session';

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
/** codex-acp 2.16.1's answer to forking a thread it has no copy of, captured live. */
const CODEX_NOT_FOUND = new RpcError(-32002, 'Session not found: 01a2b003-a74e-7621-8d46-dc48768a4015');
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

test.each(['claude', 'agy', 'codex'] as const)('%s: the brief comes from a distinct tool-free copy, the source conversation never loaded or prompted', async (runner) => {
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

test.each([['agy', 'default'], ['codex', 'read-only']] as const)('%s is put in its asking mode (%s) before the first prompt', async (runner, value) => {
  const { initialize, fork, model } = CAPTURED[runner];
  const { live, run } = project({ initialize, fork }, runner, model);
  await run();
  const set = live.calls.findIndex(([method, params]) => method === 'session/set_config_option' && params['configId'] === 'mode');
  expect(live.calls[set]?.[1]).toEqual({ sessionId: fork.sessionId, configId: 'mode', value });
  expect(set).toBeLessThan(live.methods().indexOf('session/prompt'));
});

test('agy is started on settings that deny every tool in place of the owner\'s, for a tool-free session only', async () => {
  const { initialize, fork, model } = CAPTURED.agy;
  const { conn, live, run, spotless, settled } = project({ initialize, fork }, 'agy', model);
  await run();
  await settled();
  expect(live.agySettings).toEqual([{
    toolPermission: 'strict',
    permissions: { allow: [], deny: ['command(*)', 'unsandboxed(*)', 'mcp(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'] },
  }]);
  spotless();
  const engine = testEngine();
  made.push(() => engine.remove());
  const session = await AcpSession.start({
    conn, blobs: engine.blobs, spawn: live.spawn, dialect: dialectFor('agy'), route: { runner: 'agy', model }, agentName: 'Lead',
    caller: { role: 'chat', sessionId: LEAD_CHAT, dispatchId: null }, cwd: '/project', command: ['agy', 'acp'], fork: { from: 'main-thread' },
  });
  await session.shutdown();
  expect(live.launches.at(-1)).toEqual(['acp']);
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

test('codex compacting its context mid-turn is no tool attempt', async () => {
  const { initialize, fork, model } = CAPTURED.codex;
  const { live, run } = project({ initialize, fork, turns: [(say) => {
    // codex-acp 2.16.1 (`CodexSessionCompactions`): its own update for a client that offers `session.compaction`, else a tool call.
    const offered = (live.calls[0]?.[1] as { clientCapabilities?: { session?: { compaction?: unknown } } }).clientCapabilities?.session?.compaction;
    for (const status of ['in_progress', 'completed']) {
      say(offered ? { sessionUpdate: 'compaction_update', compactionId: 'c', status }
        : { sessionUpdate: 'tool_call', toolCallId: 'c', title: 'Compact conversation', kind: 'think', status });
    }
    return says('the brief')(say);
  }] }, 'codex', model);
  await expect(run()).resolves.toEqual({ text: 'the brief', mode: 'fork' });
});

test('a cancel while the copy is still being set up closes the copy', async () => {
  const { live, run, spotless } = project({ stuckConfig: true });
  const owner = new AbortController();
  const ran = expect(run({ signal: owner.signal })).rejects.toEqual(failure('cancelled'));
  await until(() => live.methods().includes('session/set_config_option'));
  owner.abort();
  await ran;
  expect(live.calls.filter(([method]) => method === 'session/close').map(([, params]) => params)).toEqual([{ sessionId: CAPTURED.claude.fork.sessionId }]);
  expect(live.methods()).not.toContain('session/prompt');
  spotless();
});

test('a runner that cannot copy gets a fresh tool-free session told the saved history, with one format retry', async () => {
  const { live, run, source, spotless, settled, runtimeRoot } = project({ initialize: NO_FORK, turns: [says('sorry'), says('the brief')] });
  const before = source();
  await expect(run()).resolves.toEqual({ text: 'the brief', mode: 'transcript' });
  await settled();
  expect(live.methods()).not.toContain('session/fork');
  expect(live.calls.find(([method]) => method === 'session/new')?.[1]).toMatchObject({ mcpServers: [] });
  const prompts = live.calls.filter(([method]) => method === 'session/prompt').map(([, params]) => (params['prompt'] as { text: string }[])[0]?.text);
  expect(prompts[0]).toMatch(/We agreed to ship the needs view first\.[\s\S]*Write the brief\./u);
  expect(prompts.slice(1)).toEqual(['JSON only.']);
  // The fresh session ran in an empty folder of its own, gone now.
  expect(live.cwds[1]?.startsWith(join(runtimeRoot, 'relay-handover-'))).toBe(true);
  expect(source()).toEqual(before);
  spotless();
});

test.each([
  ['the copy is refused', { fork: CODEX_NOT_FOUND }, 'generation_failed'],
  ['the copy is refused by a runner naming the capability in snake_case only', { initialize: { agentCapabilities: { session_capabilities: { fork: {} } } }, fork: CODEX_NOT_FOUND }, 'generation_failed'],
  ['the copy is the source itself', { fork: { sessionId: 'main-thread' } }, 'generation_failed'],
  ['the reply is cancelled', { turns: [says('the brief', 'cancelled')] }, 'generation_failed'],
  ['the reply stays misformatted', { turns: [says('no'), says('still no')] }, 'generation_failed'],
] as const)('a runner that can copy fails cleanly, never falling back, when %s', async (_name, script, reason) => {
  const { live, run, spotless } = project(script);
  await expect(run()).rejects.toEqual(failure(reason));
  expect(live.methods()).not.toContain('session/new');
  expect(live.cwds).toHaveLength(1);
  spotless();
});

test('a runner that can copy, on a chat with no saved conversation, reports the history unavailable', async () => {
  const { conn, live, run, spotless } = project();
  conn.db.prepare('UPDATE sessions SET external_thread_id = NULL WHERE id = ?').run(LEAD_CHAT);
  await expect(run()).rejects.toEqual(failure('history_unavailable'));
  expect(live.methods()).toEqual(['initialize']);
  spotless();
});

test.each([
  ['asks permission', (_say: unknown, ask: () => Promise<unknown>) => ask().then(() => new Promise(() => undefined)), [{ outcome: { outcome: 'selected', optionId: 'no' } }]],
  ['calls a tool', (say: (update: Record<string, unknown>) => void) => {
    say({ sessionUpdate: 'tool_call', toolCallId: 't', kind: 'read', title: 'Read a.ts', status: 'pending' });
    return new Promise(() => undefined);
  }, []],
] as const)('a handover that %s is refused and ended at once', async (_name, turn, answers) => {
  const { live, run, spotless } = project({ turns: [turn] });
  await expect(run()).rejects.toEqual(failure('generation_failed'));
  expect(live.permitted).toEqual(answers);
  expect(live.methods()).toEqual(expect.arrayContaining(['session/cancel', 'session/close']));
  spotless();
});

test.each(['timeout', 'cancelled'] as const)('on %s a hung runner is cancelled, closed, killed outright after 5s and its folder removed', async (reason) => {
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

test.each([
  ['its subscription offers it', ['Low', 'high'], 'low'],
  ['only another subscription offers it', ['medium', 'high'], 'high'],
] as const)('the brief thinks at low effort, else the chat\'s own: %s', async (_name, offered, effort) => {
  const subscription = (id: string, values: readonly string[]) => ({
    id, launch: { command: `${id}-acp`, args: [], env: {} },
    options: [{ id: 'effort', name: 'Effort', category: 'thought_level', values: values.map((value) => ({ id: value, name: value })) }],
  });
  const subscriptions = [subscription('codex', ['low']), subscription('claude', offered)] as unknown as Subscription[];
  const fork = { ...CAPTURED.claude.fork, configOptions: [
    options('opus', 'effort')[0],
    { ...options('opus', 'effort')[1], options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  ] };
  const { conn, live, run, settled } = project({ fork }, 'claude', 'opus', subscriptions);
  await run();
  await settled();
  expect(live.calls.find(([method, params]) => method === 'session/set_config_option' && params['configId'] === 'effort')?.[1]).toMatchObject({ value: effort });
  expect(conn.prepare('SELECT model_id, effort FROM sessions WHERE parent_session_id = ?').get(LEAD_CHAT)).toEqual({ model_id: 'opus', effort });
});

test('a valid brief is returned while its runner is still ending, which then closes, is killed and leaves no folder', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { live, run, spotless, settled, runtimeRoot } = project({ initialize: NO_FORK, hung: true });
  // No timer is advanced: a brief that waited on the hung close would never arrive.
  await expect(run()).resolves.toEqual({ text: 'the brief', mode: 'transcript' });
  await until(() => live.methods().includes('session/close'));
  expect(live.signals).not.toContain('SIGKILL');
  expect(readdirSync(runtimeRoot)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(5_000);
  await settled();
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
