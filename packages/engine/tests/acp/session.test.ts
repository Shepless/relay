import type { EngineToServer, Subscription } from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, vi, afterEach, beforeAll, describe } from 'vitest';
import { dialectFor } from '../../src/dialects/registry';
import { Cgroup } from '../../src/pipeline/containment';
import { testClock } from '../_helpers/pipeline';
import { AcpSession, runnerLaunch, spawnRunner, ToolServer, serveLoopback } from '../../src/index';
import { sessionRuntimeRoot, sweepSessionRuntime } from '../../src/acp/runtime-dir';
import { CAPTURED, DISPATCH, dispatchProject, mockRunner } from '../_helpers/acp';
import { type MessageId, RpcError } from '../../src/acp/rpc';
import { isAcpAuthError } from '../../src/execution/agent-launch';
import { whileSession, type AcpSessionOptions } from '../../src/acp/session';
import { minActiveTurnId } from '../../src/acp/usage-sync';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const PID = 4242;

test('a session stamps its turns with their dispatch, route, timing, usage and context, its file changes too, beats and renews, and leaves no process row', async () => {
  const conn = dispatchProject();
  const clock = testClock();
  const sent: EngineToServer[] = [];
  const usage: unknown[] = [];
  const tools = new ToolServer({});
  const calls: string[] = [];
  const configured: unknown[] = [];
  let prompts = 0;
  const update = (body: Record<string, unknown>): void => runner.peer.notify('session/update', { sessionId: 'thread-1', update: body });
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request: async (method, params) => {
      calls.push(method);
      // It offers no fast mode: that optional setting is left out, never sent to fail.
      if (method === 'session/new') {
        // Commands come before any turn: kept by the session, never a chat item.
        update({ sessionUpdate: 'available_commands_update', availableCommands: [CAPTURED.claude.compactCommand] });
        return { sessionId: 'thread-1', mcp: params, configOptions: [{ id: 'model', category: 'model' }, { id: 'effort', category: 'thought_level' }] };
      }
      if (method === 'session/set_config_option') configured.push((params as { configId: unknown }).configId);
      if (method !== 'session/prompt') return {};
      // Commands re-advertised mid-turn replace the set, and are never a chat item.
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'context', description: 'Show context' }] });
      update(CAPTURED.agy.usageUpdates[1]); // an earlier window of the turn, with no cost
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Editing ' } });
      clock.add(100); // a run still streaming is rewritten at most every 150ms: this chunk only joins it
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } });
      clock.add(50); // 150ms since the last rewrite: this one rewrites it
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.ts' } });
      clock.add(31_000);
      const diff = { type: 'diff', path: 'src/a.ts', oldText: 'one\ntwo', newText: 'one\nTWO\nthree' };
      update({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'edit', title: 'Edit a.ts', content: [diff] });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [diff], rawOutput: 'x'.repeat(5000) });
      // The turn's latest window is the one kept; its dollars are the session's running total, so they grow with each prompt.
      const { cost } = CAPTURED.claude.usageUpdate;
      update({ ...CAPTURED.claude.usageUpdate, cost: { ...cost, amount: cost.amount * ++prompts } });
      await new Promise((resolve) => setImmediate(resolve));
      return CAPTURED.claude.promptResult;
    },
  });

  const session = await AcpSession.start({
    conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: () => runner.child, dialect: dialectFor('claude'),
    route: { runner: 'claude', model: 'opus', effort: 'high', speed: 'fast' }, agentName: 'Coder',
    caller: { role: 'worker', sessionId: 'w1', dispatchId: DISPATCH }, cwd: '/wt/1', command: ['claude-acp', '--stdio'],
    tools: { server: tools, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    lease: { leaseId: 'lease-1', kind: 'agent', send: (message) => sent.push(message) }, now: clock.now,
    onTurnUsage: (event) => usage.push(event),
  });
  expect(calls).toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option']);
  expect(configured).toEqual(['model', 'effort']);
  expect([session.supportsCommand('compact'), session.supportsCommand('autocompact')]).toEqual([true, false]);
  expect(conn.prepare('SELECT pid, dispatch_id AS dispatch, session_id AS session FROM active_processes').all())
    .toEqual([{ pid: PID, dispatch: DISPATCH, session: 'w1' }]);

  const end = await session.prompt('Build it', 'step');
  expect([session.supportsCommand('compact'), session.supportsCommand('context')]).toEqual([false, true]);
  expect(end).toMatchObject({ state: 'done', stopReason: 'end_turn' });
  expect(conn.prepare(`SELECT dispatch_id AS dispatch, state, runner_kind AS runner, model_id AS model, effort, input_tokens AS input,
      output_tokens AS output, cache_read_tokens AS cacheRead, cache_write_tokens AS cacheWrite, thought_tokens AS thought, cost_usd AS cost,
      context_used AS used, context_size AS size, active_ms AS active, wait_ms AS wait, telemetry_quality AS quality FROM turns WHERE session_id = ?`).all('w1'))
    .toEqual([{
      dispatch: DISPATCH, state: 'done', runner: 'claude', model: 'opus', effort: 'high', input: 4, output: 17, cacheRead: 23696, cacheWrite: 29926,
      thought: 0, cost: 0.2445032, used: 26830, size: 1000000, active: 31_150, wait: 0, quality: 'full',
    }]);
  // The captured runner reported a larger cumulative dollar total (0.778); the turn is priced from its own tokens instead.
  // A delivery turn, counted whole once recorded: the cache denominator is everything sent (4 + 23696 + 29926), none else is running.
  expect(usage).toEqual([{
    turnId: 1, minActiveTurnId: null,
    bucket: {
      dayUtc: new Date(clock.now()).toISOString().slice(0, 10), subscriptionId: 'claude', runner: 'claude', model: 'opus', role: 'delivery', turns: 1,
      inputTokens: 4, cacheReadTokens: 23696, cacheWriteTokens: 29926, cacheDenomTokens: 53_626, outputTokens: 17, costUsd: 0.2445032, partialTurns: 0,
    },
  }]);
  expect(conn.prepare('SELECT dispatch_id AS dispatch, slice_id AS slice, path, added, removed FROM file_changes').all())
    .toEqual([{ dispatch: DISPATCH, slice: 's1', path: 'src/a.ts', added: 2, removed: 1 }]);
  expect(conn.prepare('SELECT kind, revision FROM items WHERE session_id = ? ORDER BY ordinal').all('w1'))
    .toEqual([{ kind: 'agent_message_chunk', revision: 3 }, { kind: 'tool_call', revision: 2 }]);
  expect(conn.prepare('SELECT count(*) AS n FROM item_blobs').get()).toEqual({ n: 1 });
  expect(conn.prepare('SELECT last_heartbeat_at AS beat FROM step_dispatches WHERE id = ?').get(DISPATCH)).toEqual({ beat: clock.now() });
  expect(sent).toEqual([{ type: 'lease.renew', requestId: 'w1:renew:1', leaseId: 'lease-1', kind: 'agent' }]);

  // A second turn of the same tokens costs the same, though the runner's running total has doubled.
  await session.prompt('Carry on', 'step');
  expect(conn.prepare('SELECT cost_usd AS cost, cost_source AS source FROM turns WHERE session_id = ? ORDER BY ordinal').all('w1'))
    .toEqual([{ cost: 0.2445032, source: 'estimated' }, { cost: 0.2445032, source: 'estimated' }]);

  runner.exit();
  await session.exited;
  expect(conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  expect(await session.prompt('Again', 'step')).toMatchObject({ state: 'failed' });
});

type Caller = Parameters<typeof AcpSession.start>[0]['caller'];

async function permissions(
  caller: Caller,
  requests: readonly { toolCall: Record<string, unknown>; options: { optionId: string; kind: string }[] }[],
  extra: { announced?: readonly Record<string, unknown>[]; ended?: readonly string[]; mode?: 'read-only' } = {},
) {
  const conn = dispatchProject();
  const answers: unknown[] = [];
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request: async (method) => {
      if (method === 'session/new') return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
      if (method !== 'session/prompt') return {};
      const update = (body: Record<string, unknown>): void => runner.peer.notify('session/update', { sessionId: 'thread-1', update: body });
      for (const call of extra.announced ?? []) update({ sessionUpdate: 'tool_call', status: 'pending', ...call });
      for (const { toolCall, options } of requests) {
        answers.push(await runner.peer.request('session/request_permission', { sessionId: 'thread-1', toolCall, options }));
      }
      for (const toolCallId of extra.ended ?? []) update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' });
      await new Promise((resolve) => setImmediate(resolve));
      return { stopReason: 'end_turn' };
    },
  });
  const session = await AcpSession.start({
    conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: () => runner.child, dialect: dialectFor('claude'),
    route: { runner: 'claude', model: 'opus' }, agentName: caller.role === 'lead' ? 'Lead' : 'Reviewer', caller,
    cwd: '/wt/1', command: ['claude-acp'], ...(extra.mode ? { permissions: extra.mode } : {}),
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
  });
  await session.prompt('Go', 'step');
  session.kill();
  await session.exited;
  return { conn, answers };
}

test('every session auto-approves session/request_permission (preferring allow_always, then allow_once, else cancelled), and failed edits leave no file_changes', async () => {
  const diff = { type: 'diff', path: 'src/a.ts', oldText: 'one', newText: 'two' };
  const both = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' }];
  const onceOnly = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
  const rejectOnly = [{ optionId: 'no', kind: 'reject_once' }];
  const asked = [
    { toolCall: { toolCallId: 'e1', kind: 'edit' }, options: both },
    { toolCall: { toolCallId: 'x1', kind: 'execute', rawInput: { command: 'rm -rf dist' } }, options: onceOnly },
    { toolCall: { toolCallId: 'x2', kind: 'delete' }, options: rejectOnly },
  ];
  const expected = [
    { outcome: { outcome: 'selected', optionId: 'always' } },
    { outcome: { outcome: 'selected', optionId: 'once' } },
    { outcome: { outcome: 'cancelled' } },
  ];
  for (const caller of [
    { role: 'lead' as const, sessionId: 'lead', dispatchId: null },
    { role: 'worker' as const, sessionId: 'w', dispatchId: DISPATCH },
  ]) {
    const { conn, answers } = await permissions(caller, asked, {
      announced: [{ toolCallId: 'e1', kind: 'edit', content: [diff] }],
      ended: ['e1'],
    });
    expect(answers).toEqual(expected);
    expect(conn.prepare('SELECT count(*) AS n FROM file_changes').get()).toEqual({ n: 0 });
  }
});

test('a read-only session rejects a call it may not make, so the turn carries on, and cancels only when it cannot reject', async () => {
  const toolCall = { toolCallId: 'x', kind: 'execute' };
  const { answers } = await permissions({ role: 'worker', sessionId: 'w', dispatchId: DISPATCH }, [
    { toolCall, options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] },
    { toolCall, options: [{ optionId: 'once', kind: 'allow_once' }] },
  ], { mode: 'read-only' });
  expect(answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'no' } }, { outcome: { outcome: 'cancelled' } }]);
});

/** Opens a session on a runner whose `session/new` answers `opened`, and gives back each config call it was sent. */
async function configured(opened: Record<string, unknown>, route: Parameters<typeof AcpSession.start>[0]['route'], provider = route.runner, who: Pick<Caller, 'role'> = { role: 'worker' }) {
  const calls: unknown[][] = [];
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request: (method, params) => {
      if (method === 'session/new') return { sessionId: 'thread-1', ...opened };
      const { sessionId, ...rest } = params as Record<string, unknown>;
      if (method.startsWith('session/set_') && sessionId === 'thread-1') calls.push([method, rest]);
      // as ACP's SetSessionConfigOptionResponse: the options again, never the legacy `models`/`modes` lists
      return method === 'session/set_config_option' ? { configOptions: opened['configOptions'] ?? [] } : {};
    },
  });
  const session = await AcpSession.start({
    conn: dispatchProject(), blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: () => runner.child, dialect: dialectFor(provider),
    route, agentName: 'Coder', caller: { ...who, sessionId: 'w', dispatchId: null }, cwd: '/wt', command: ['tool'],
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
  });
  session.kill();
  await session.exited;
  return calls;
}

test('a session finds model and effort by ACP category, falls back to legacy set_model, and adds only advertised extras', async () => {
  const choices = (...ids: string[]) => ids.map((value) => ({ value, name: value }));
  // any tool: option ids it chose itself, found by category; an unadvertised speed is skipped
  expect(await configured({ configOptions: [
    { id: 'llm', category: 'model', options: choices('kimi-k2', 'qwen') },
    { id: 'reasoning', category: 'thought_level', options: [{ group: 'all', options: choices('low', 'HIGH') }] },
  ] }, { runner: 'opencode', model: 'qwen', effort: 'high', speed: 'fast' })).toEqual([
    ['session/set_config_option', { configId: 'llm', value: 'qwen' }],
    ['session/set_config_option', { configId: 'reasoning', value: 'HIGH' }],
  ]);
  // Claude's fast mode is sent as its own option, only because it advertises it
  expect(await configured({ configOptions: [{ id: 'model', category: 'model' }, { id: 'fast_mode', category: 'other', options: choices('on', 'off') }] },
    { runner: 'claude-work', model: 'opus', speed: 'fast' }, 'claude')).toEqual([
    ['session/set_config_option', { configId: 'model', value: 'opus' }],
    ['session/set_config_option', { configId: 'fast_mode', value: 'on' }],
  ]);
  // a tool that lists only legacy models is set with session/set_model
  expect(await configured({ models: { currentModelId: 'a', availableModels: [{ modelId: 'a' }, { modelId: 'b' }] } }, { runner: 'agy', model: 'b', effort: 'low' }))
    .toEqual([['session/set_model', { modelId: 'b' }]]);
  // a model the tool does not list is refused, never silently swapped
  await expect(configured({ configOptions: [{ id: 'm', category: 'model', options: choices('a') }] }, { runner: 'opencode', model: 'z' }))
    .rejects.toThrow('opencode does not offer the model z');
  // nor is a session run on a tool's own default when it offers no way to set the model at all
  await expect(configured({ configOptions: [{ id: 'effort', category: 'thought_level' }] }, { runner: 'opencode', model: 'z', effort: 'high' }))
    .rejects.toThrow('opencode offers no model option to set z with');
});

test('each role registers relay-mcp under its own server name, so concurrent workers never overwrite Lead\'s tool schemas', async () => {
  const names = async (role: Caller['role']) => {
    const registered: unknown[] = [];
    const runner = mockRunner(PID, {
      notification: () => undefined,
      request: (method, params) => {
        if (method === 'session/new') registered.push(...(params as { mcpServers: { name: string }[] }).mcpServers.map(({ name }) => name));
        return method === 'session/new' ? { sessionId: 't', configOptions: [{ id: 'model', category: 'model' }] } : {};
      },
    });
    const session = await AcpSession.start({
      conn: dispatchProject(), blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: () => runner.child, dialect: dialectFor('claude'),
      route: { runner: 'claude', model: 'm' }, agentName: 'A', caller: { role, sessionId: 's', dispatchId: null }, cwd: '/wt', command: ['tool'],
      tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    });
    session.kill();
    await session.exited;
    return registered;
  };
  expect([await names('lead'), await names('chat'), await names('worker')]).toEqual([['relay'], ['relay-chat'], ['relay-worker']]);
});

/** A subscription `id` of `providerKey`, started by `launch`. */
const subscription = (id: string, providerKey: string, launch: Subscription['launch']) => ({ id, providerKey, launch }) as Subscription;

test('a runner starts on its subscription launch, or before the host sends any, on its built-in default; never an unsafe one', ({ onTestFinished }) => {
  const bin = mkdtempSync(join(tmpdir(), 'bin-'));
  onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
  expect(runnerLaunch('claude', null, undefined, bin)).toMatchObject({ launch: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'] } });
  writeFileSync(join(bin, 'claude-agent-acp'), '');
  chmodSync(join(bin, 'claude-agent-acp'), 0o755);
  expect(runnerLaunch('claude', null, undefined, bin)).toEqual({ launch: { command: 'claude-agent-acp', args: [], env: {} }, providerKey: 'claude', toolBridge: 'mcp' });
  expect(runnerLaunch('codex', null, undefined, bin)).toMatchObject({ launch: { command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'] } });
  expect(runnerLaunch('opencode', null, undefined, bin)).toMatch(/not set up/);

  const launch = { command: 'opencode', args: ['acp'], env: { OPENCODE_PROFILE: 'work', KEEP: '1' } };
  const subscriptions = [subscription('opencode', 'acp', launch), subscription('evil', 'acp', { ...launch, env: { LD_PRELOAD: '/x.so' } })];
  expect(runnerLaunch('opencode', subscriptions)).toEqual({ launch, providerKey: 'acp', toolBridge: 'mcp' });
  expect(runnerLaunch('opencode', [{ ...subscriptions[0]!, toolBridge: 'cli' }])).toMatchObject({ toolBridge: 'cli' });
  expect(runnerLaunch('opencode', subscriptions, { OPENCODE_PROFILE: 'secret', API_KEY: 'sk-live' })).toEqual({
    launch: { ...launch, env: { OPENCODE_PROFILE: 'secret', KEEP: '1', API_KEY: 'sk-live' } },
    providerKey: 'acp',
    toolBridge: 'mcp',
  });
  expect(runnerLaunch('opencode', subscriptions, { LD_PRELOAD: '/evil.so' })).toMatch(/cannot be started safely: environment variable LD_PRELOAD/);
  expect(runnerLaunch('opencode', subscriptions, { NODE_OPTIONS: '--require /evil.js' })).toMatch(/cannot be started safely: environment variable NODE_OPTIONS/);
  expect(runnerLaunch('claude', subscriptions)).toMatch(/not set up/);
  expect(runnerLaunch('evil', subscriptions)).toMatch(/cannot be started safely: environment variable LD_PRELOAD/);
  expect(runnerLaunch('Bad Id', subscriptions)).toMatch(/not one Relay runs/);
});

test('an ACP-registry subscription that launches Copilot is spoken to in Copilot\'s dialect, so it keeps its MCP config file', () => {
  const registry = subscription('copilot-work', 'acp', { command: 'npx', args: ['-y', '@github/copilot', '--acp'], env: {} });
  const launched = runnerLaunch('copilot-work', [registry]);
  expect(launched).toMatchObject({ providerKey: 'copilot' });
  expect(dialectFor((launched as { providerKey: string }).providerKey).mcpConfigFile).toBeDefined();
});

test('a runner is spawned without a shell, its launch env over the engine\'s own', async () => {
  const script = 'process.stdout.write([process.argv[1], process.env.LAUNCH_TEST, typeof process.env.PATH].join("|"))';
  const child = spawnRunner(process.execPath, ['-e', script, 'a;b $(c)'], tmpdir(), { LAUNCH_TEST: 'set' });
  child.stdin.end();
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  expect(out).toBe('a;b $(c)|set|string');
  expect(() => spawnRunner(process.execPath, [], tmpdir(), { NODE_OPTIONS: '--require /x.js' })).toThrow(/NODE_OPTIONS may not be set/);
});

test('deferThreadSave withholds external_thread_id persistence until saveThread() is called, and a session is fresh until its thread is kept or when it carries one on', async () => {
  const conn = dispatchProject('chat');
  const dir = mkdtempSync(join(tmpdir(), 'relay-acp-defer-'));
  try {
    conn.db.exec("UPDATE sessions SET model_id = 'opus', external_thread_id = 'old-thread', state = 'idle' WHERE id = 'lead'");
    const acp = await AcpSession.start({
      conn, blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('claude'), route: { runner: 'claude', model: 'opus' },
      agentName: 'lead', cwd: dir, command: ['claude'], resume: null, deferThreadSave: true,
      caller: { role: 'lead', sessionId: 'lead', dispatchId: null },
      tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      spawn: () => mockRunner(9, {
        notification: () => undefined,
        request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 'new-thread', configOptions: [{ id: 'model', category: 'model' }] } : {}),
      }).child,
    });
    expect(conn.prepare("SELECT external_thread_id AS thread FROM sessions WHERE id = 'lead'").get()).toEqual({ thread: 'old-thread' });
    expect(acp.fresh).toBe(true);
    acp.saveThread();
    expect(acp.fresh).toBe(false);
    expect(conn.prepare("SELECT external_thread_id AS thread FROM sessions WHERE id = 'lead'").get()).toEqual({ thread: 'new-thread' });
    acp.kill();
    await acp.exited;

    // A thread the runner still has is carried on; one it lost (`session/load` refused) starts anew: fresh, to be told the chat so far.
    const resumed = (loads: boolean) => AcpSession.start({
      conn, blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('claude'), route: { runner: 'claude', model: 'opus' },
      agentName: 'lead', cwd: dir, command: ['claude'], resume: 'new-thread', deferThreadSave: true,
      caller: { role: 'lead', sessionId: 'lead', dispatchId: null },
      tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      spawn: () => mockRunner(9, {
        notification: () => undefined,
        request: (method) => {
          if (method === 'initialize') return Promise.resolve({ agentCapabilities: { loadSession: true } });
          if (method === 'session/load') return loads ? Promise.resolve({ configOptions: [{ id: 'model', category: 'model' }] }) : Promise.reject(new Error('no such session'));
          return Promise.resolve(method === 'session/new' ? { sessionId: 'newer-thread', configOptions: [{ id: 'model', category: 'model' }] } : {});
        },
      }).child,
    });
    for (const [loads, fresh] of [[true, false], [false, true]] as const) {
      const again = await resumed(loads);
      expect(again.fresh).toBe(fresh);
      again.kill();
      await again.exited;
    }
  } finally {
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a budget wraps a runner in containment only after its launch is checked, never through a shell', async () => {
  const budget = { cpuCores: 1, cpuSet: '0', nice: 9, ioniceClass: 'idle', hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' } as const;
  // An unsafe launch is refused as given, budget or not.
  expect(() => spawnRunner(process.execPath, [], tmpdir(), { LD_PRELOAD: '/x.so' }, budget)).toThrow(/cannot be started safely/);
  // With no wrapper available (or containment off), the runner starts as given; its argument stays one argument.
  const script = 'process.stdout.write([process.argv[1], process.env.CARGO_BUILD_JOBS].join("|"))';
  const plain = spawnRunner(process.execPath, ['-e', script, 'a;b $(c)'], tmpdir(), {}, budget, { platform: 'linux', resolve: () => null, env: {} });
  plain.stdin.end();
  let out = '';
  plain.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  await new Promise<void>((resolve) => plain.once('exit', () => resolve()));
  expect(out).toBe('a;b $(c)|1');
});

test('a runner whose spawn fails (an error, no exit) still gives its cgroup back', async () => {
  const fs = mkdtempSync(join(tmpdir(), 'relay-cgroupfs-'));
  const root = join(fs, 'relay.slice');
  mkdirSync(root);
  writeFileSync(join(root, 'cgroup.procs'), '');
  writeFileSync(join(root, 'cgroup.controllers'), 'cpu');
  const release = vi.spyOn(Cgroup.prototype, 'release');
  try {
    const budget = { cpuCores: 1, nice: 0, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' } as const;
    const child = spawnRunner(join(fs, 'no-such-runner'), [], tmpdir(), {}, budget, { platform: 'linux', resolve: () => null, env: { RELAY_CGROUP_ROOT: root }, cgroupFs: fs });
    await new Promise<void>((resolve) => child.once('error', () => resolve()));
    await new Promise((resolve) => setImmediate(resolve));
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    release.mockRestore();
    rmSync(fs, { recursive: true, force: true });
  }
});

test('a session forwards its resource budget to spawn when provided and omits it otherwise', async () => {
  const budget = { cpuCores: 2, nice: 5, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' } as const;
  const given: unknown[] = [];
  for (const maybeBudget of [budget, undefined]) {
    const conn = dispatchProject();
    const acp = await AcpSession.start({
      conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), dialect: dialectFor('claude'), route: { runner: 'claude', model: 'opus' },
      agentName: 'Coder', cwd: tmpdir(), command: ['claude'], ...(maybeBudget ? { budget: maybeBudget } : {}),
      caller: { role: 'worker', sessionId: `w-${maybeBudget ? 'b' : 'u'}`, dispatchId: DISPATCH },
      tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      spawn: (...args: unknown[]) => {
        given.push(args[4]);
        return mockRunner(9, { notification: () => undefined, request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 't', configOptions: [{ id: 'model', category: 'model' }] } : {}) }).child;
      },
    });
    acp.kill();
    await acp.exited;
    conn.db.close();
  }
  expect(given).toEqual([budget, undefined]);
});

test('isAcpAuthError and AcpSession.onAuthFailed report -32000 and 401 auth errors once per session while ignoring 429/quota and generic -32603', async () => {
  expect(isAcpAuthError(new RpcError(-32000, 'Authentication required'))).toBe(true);
  expect(isAcpAuthError(new Error('HTTP 401 Unauthorized'))).toBe(true);
  expect(isAcpAuthError(new Error('invalid_api_key: check key'))).toBe(true);
  expect(isAcpAuthError(new Error('Token expired; login required'))).toBe(true);
  expect(isAcpAuthError(new Error('429 rate limit exceeded'))).toBe(false);
  expect(isAcpAuthError(new Error('401 quota exhausted for this window'))).toBe(false);
  expect(isAcpAuthError(new Error('overloaded: try again later'))).toBe(false);
  expect(isAcpAuthError(new RpcError(-32603, 'Internal error'))).toBe(false);

  const runSession = async (request: (method: string) => unknown, onAuthFailed: (id: string, reason: string) => void) => {
    const conn = dispatchProject();
    const runner = mockRunner(PID, { notification: () => undefined, request });
    const acp = await AcpSession.start({
      conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-auth-'))), spawn: () => runner.child, dialect: dialectFor('claude'),
      route: { runner: 'claude', model: 'opus' }, agentName: 'Coder',
      caller: { role: 'worker', sessionId: 'w-auth', dispatchId: DISPATCH }, cwd: '/wt', command: ['claude-acp'],
      tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] }, onAuthFailed,
    });
    return { acp, conn };
  };

  // open() auth failure (-32000) fires onAuthFailed once
  const onOpenAuth = vi.fn();
  await expect(runSession((method) => {
    if (method === 'session/new') throw new RpcError(-32000, 'Authentication required');
    return {};
  }, onOpenAuth)).rejects.toThrow('Authentication required');
  expect(onOpenAuth).toHaveBeenCalledTimes(1);
  expect(onOpenAuth).toHaveBeenCalledWith('claude', 'Authentication required');

  // prompt() 401 auth failure fires onAuthFailed only once even across repeated failed prompts
  const onPromptAuth = vi.fn();
  const { acp: authAcp, conn: authConn } = await runSession((method) => {
    if (method === 'session/new') return { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] };
    if (method === 'session/prompt') throw new Error('HTTP 401 Unauthorized');
    return {};
  }, onPromptAuth);
  expect((await authAcp.prompt('first', 'step')).state).toBe('failed');
  expect((await authAcp.prompt('second', 'step')).state).toBe('failed');
  expect(onPromptAuth).toHaveBeenCalledTimes(1);
  expect(onPromptAuth).toHaveBeenCalledWith('claude', 'HTTP 401 Unauthorized');
  authAcp.kill();
  await authAcp.exited;
  authConn.db.close();

  // 429 rate limit and generic -32603 never fire onAuthFailed
  const onNonAuth = vi.fn();
  let promptCalls = 0;
  const { acp: nonAuthAcp, conn: nonAuthConn } = await runSession((method) => {
    if (method === 'session/new') return { sessionId: 't2', configOptions: [{ id: 'model', category: 'model' }] };
    if (method === 'session/prompt') {
      promptCalls += 1;
      throw promptCalls === 1 ? new Error('429 rate limit exceeded') : new RpcError(-32603, 'Internal error');
    }
    return {};
  }, onNonAuth);
  expect((await nonAuthAcp.prompt('rate limited', 'step')).state).toBe('failed');
  expect((await nonAuthAcp.prompt('rpc err', 'step')).state).toBe('failed');
  expect(onNonAuth).not.toHaveBeenCalled();
  nonAuthAcp.kill();
  await nonAuthAcp.exited;
  nonAuthConn.db.close();
});

test('external MCP servers follow relay-mcp on session/new and session/load, gated by what the runner advertised, and no secret is logged', async () => {
  const conn = dispatchProject();
  const dir = mkdtempSync(join(tmpdir(), 'relay-extmcp-'));
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const headers = [{ name: 'Authorization', value: 'Bearer s3cret-token' }];
  const externalMcp = [
    { transport: 'http', id: '1', slug: 'docs', url: 'https://x/mcp', headers },
    { transport: 'sse', id: '2', slug: 'legacy', url: 'https://x/sse', headers },
    { transport: 'stdio', id: '3', slug: 'files', command: 'srv', args: ['-v'], env: [{ name: 'KEY', value: 's3cret-env' }] },
    { transport: 'stdio', id: '4', slug: 'relay-evil', command: 'x', args: [], env: [] },
  ] as const;
  const run = async (init: unknown, options: { resume?: string; tools?: boolean; external?: boolean }): Promise<Record<string, unknown[]>> => {
    const seen: Record<string, unknown[]> = {};
    const session = await AcpSession.start({
      conn, blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('claude'), route: { runner: 'claude', model: 'opus' },
      agentName: 'lead', cwd: dir, command: ['claude'], deferThreadSave: true, resume: options.resume ?? null,
      caller: { role: 'lead', sessionId: 'lead', dispatchId: null },
      ...(options.tools === false ? {} : { tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] } }),
      ...(options.external === false ? {} : { externalMcp }),
      spawn: () => mockRunner(11, {
        notification: () => undefined,
        request: (method, params) => {
          if (method === 'initialize') return Promise.resolve(init);
          if (method === 'session/new' || method === 'session/load') {
            seen[method] = (params as { mcpServers: unknown[] }).mcpServers;
            return Promise.resolve({ sessionId: 'thread', configOptions: [{ id: 'model', category: 'model' }] });
          }
          return Promise.resolve({});
        },
      }).child,
    });
    session.kill();
    await session.exited;
    return seen;
  };
  const names = (list: unknown[] | undefined): unknown[] => (list ?? []).map((entry) => (entry as { name: string }).name);
  try {
    const claude = { agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true, acp: true } } };
    const codex = { agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false, acp: false } } };
    expect(names((await run(claude, {}))['session/new'])).toEqual(['relay', 'docs', 'legacy', 'files']);
    expect(names((await run(claude, { resume: 'old' }))['session/load'])).toEqual(['relay', 'docs', 'legacy', 'files']);
    const seen = await run(codex, {});
    expect(seen['session/new']).toEqual([
      expect.objectContaining({ name: 'relay' }),
      { type: 'http', name: 'docs', url: 'https://x/mcp', headers },
      { name: 'files', command: 'srv', args: ['-v'], env: [{ name: 'KEY', value: 's3cret-env' }] },
    ]);
    expect(names((await run({ agentCapabilities: {} }, {}))['session/new'])).toEqual(['relay', 'files']);
    expect((await run(codex, { tools: false, external: false }))['session/new']).toEqual([]);

    const logged = info.mock.calls.flat().join('\n');
    expect(logged).toContain('MCP server "legacy" not attached to claude');
    expect(logged).toContain('MCP server "relay-evil" not attached to claude');
    expect(logged).not.toMatch(/s3cret/);
  } finally {
    info.mockRestore();
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a turn the owner stopped keeps the ledger\'s watermark behind it until its runner has answered', async () => {
  const conn = dispatchProject();
  const during: (number | null)[] = [];
  const reported: (number | null)[] = [];
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request: async (method) => {
      if (method === 'session/new') return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }, { id: 'effort', category: 'thought_level' }] };
      if (method !== 'session/prompt') return {};
      conn.prepare("UPDATE turns SET state = 'stopped', ended_at = 1 WHERE session_id = 'w1'").run();
      during.push(minActiveTurnId(conn));
      return CAPTURED.claude.promptResult;
    },
  });
  const session = await AcpSession.start({
    conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: () => runner.child, dialect: dialectFor('claude'),
    route: { runner: 'claude', model: 'opus', effort: 'high', speed: 'fast' }, agentName: 'Coder',
    caller: { role: 'worker', sessionId: 'w1', dispatchId: DISPATCH }, cwd: '/wt/1', command: ['claude-acp', '--stdio'],
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    lease: { leaseId: 'lease-1', kind: 'agent', send: () => undefined }, now: testClock().now,
    onTurnUsage: (event) => reported.push(event.minActiveTurnId),
  });
  await session.prompt('Build it', 'step');

  expect(during).toEqual([1]);
  expect(reported).toEqual([null]);
  runner.exit();
  await session.exited;
});

test('a Copilot session starts from an owner-only MCP config file, sends session/new no mcpServers, and removes the file and revokes its token on exit or a failed start', async () => {
  const conn = dispatchProject();
  const dir = mkdtempSync(join(tmpdir(), 'relay-copilot-'));
  const tmp = mkdtempSync(join(tmpdir(), 'relay-copilot-tmp-'));
  const previousTmp = process.env['TMPDIR'];
  process.env['TMPDIR'] = tmp; // os.tmpdir() reads it per call: the session's config directory lands where it can be listed
  const server = new ToolServer({});
  const grant = vi.spyOn(server, 'grant');
  const revoke = vi.spyOn(server, 'revoke');
  const launch: { args: readonly string[]; file: string; mode: number; dirMode: number; token: string; mcpServers: unknown } = { args: [], file: '', mode: 0, dirMode: 0, token: '', mcpServers: null };
  const start = (spawn: AcpSessionOptions['spawn']): Promise<AcpSession> => AcpSession.start({
    conn, blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('copilot'), route: { runner: 'copilot', model: 'gpt' }, agentName: 'lead', cwd: dir,
    command: ['copilot', '--acp'], caller: { role: 'lead', sessionId: 'lead', dispatchId: null },
    tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    externalMcp: [{ transport: 'http', id: '1', slug: 'docs', url: 'https://x/mcp', headers: [] }], spawn,
  });
  try {
    const session = await start((_command, args) => {
      const path = args[args.indexOf('--additional-mcp-config') + 1]!.slice(1);
      launch.args = args;
      launch.file = path;
      launch.mode = statSync(path).mode & 0o777;
      launch.dirMode = statSync(dirname(path)).mode & 0o777;
      launch.token = (JSON.parse(readFileSync(path, 'utf8')) as { mcpServers: { relay: { env: { RELAY_TOOL_TOKEN: string } } } }).mcpServers.relay.env.RELAY_TOOL_TOKEN;
      return mockRunner(12, {
        notification: () => undefined,
        request: (method, params) => {
          if (method === 'session/new') launch.mcpServers = (params as { mcpServers: unknown }).mcpServers;
          return Promise.resolve(method === 'session/new' ? { sessionId: 'thread', configOptions: [{ id: 'model', category: 'model' }] } : {});
        },
      }).child;
    });
    expect(launch.args.slice(0, 2)).toEqual(['--acp', '--additional-mcp-config']);
    expect(launch.args.at(-1)).toBe('--allow-all-mcp-server-instructions');
    expect([launch.mode, launch.dirMode]).toEqual([0o600, 0o700]);
    expect(launch.args.join(' ')).not.toContain(launch.token);
    expect(launch.token).not.toBe('');
    expect(launch.mcpServers).toEqual([]);
    expect(readdirSync(tmp)).toHaveLength(1);
    session.kill();
    await session.exited;
    expect(readdirSync(tmp)).toEqual([]);
    expect(revoke).toHaveBeenCalledWith(launch.token);

    // a spawn that throws leaves neither the file nor a live token behind
    await expect(start(() => { throw new Error('no such program'); })).rejects.toThrow('no such program');
    expect(readdirSync(tmp)).toEqual([]);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenLastCalledWith(grant.mock.results[1]!.value);
  } finally {
    if (previousTmp === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = previousTmp;
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('a session\'s credential directories live under the private runtime root, are removed with the session or the engine\'s exit, and a startup sweep clears a killed engine\'s leftovers', async () => {
  const conn = dispatchProject();
  const dir = mkdtempSync(join(tmpdir(), 'relay-runtime-'));
  const root = sessionRuntimeRoot(join(dir, 'project'));
  const server = new ToolServer({});
  const exitListeners = process.listenerCount('exit');
  const start = (): Promise<AcpSession> => AcpSession.start({
    conn, blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('copilot'), route: { runner: 'copilot', model: 'gpt' }, agentName: 'lead', cwd: dir,
    command: ['copilot', '--acp'], caller: { role: 'lead', sessionId: 'lead', dispatchId: null },
    tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'], runtimeRoot: root },
    spawn: () => mockRunner(14, {
      notification: () => undefined,
      request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 'thread', configOptions: [{ id: 'model', category: 'model' }] } : {}),
    }).child,
  });
  try {
    mkdirSync(join(root, 'relay-mcp-stale'), { recursive: true });
    writeFileSync(join(root, 'relay-mcp-stale', 'mcp.json'), '{"token":"left behind"}');
    sweepSessionRuntime(root);
    expect(readdirSync(root)).toEqual([]);
    expect(statSync(root).mode & 0o777).toBe(0o700);

    const session = await start();
    const [held] = readdirSync(root);
    expect(held).toMatch(/^relay-mcp-/);
    expect(process.listenerCount('exit')).toBe(exitListeners + 1);
    session.kill();
    await session.exited;
    expect(readdirSync(root)).toEqual([]);
    expect(process.listenerCount('exit')).toBe(exitListeners);
  } finally {
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a cli tool bridge registers no relay-mcp, puts a relay-tool shim on the runner\'s PATH with an owner-only session file (never the token in env or argv), guides the first prompt only, and cleans up on exit or a failed start', async () => {
  const conn = dispatchProject();
  const dir = mkdtempSync(join(tmpdir(), 'relay-cli-'));
  const tmp = mkdtempSync(join(tmpdir(), 'relay-cli-tmp-'));
  const previousTmp = process.env['TMPDIR'];
  process.env['TMPDIR'] = tmp;
  const server = new ToolServer({ ai_tools: () => ({}) });
  const grant = vi.spyOn(server, 'grant');
  const revoke = vi.spyOn(server, 'revoke');
  const seen: { args: readonly string[]; env: Readonly<Record<string, string>>; mcpServers: unknown; prompts: string[] } = { args: [], env: {}, mcpServers: null, prompts: [] };
  const files: { dirMode: number; sessionMode: number; shimMode: number; session: unknown; shim: string } = { dirMode: 0, sessionMode: 0, shimMode: 0, session: null, shim: '' };
  const start = (spawn: AcpSessionOptions['spawn']): Promise<AcpSession> => AcpSession.start({
    conn, blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('copilot'), route: { runner: 'copilot', model: 'gpt' }, agentName: 'lead', cwd: dir,
    command: ['copilot', '--acp'], caller: { role: 'lead', sessionId: 'lead', dispatchId: null }, toolBridge: 'cli', env: { KEEP: '1', PATH: '/usr/bin' },
    tools: { server, url: 'http://127.0.0.1:7', mcpCommand: ['/node', '/it\'s/relay-mcp.mjs'] }, spawn,
  });
  try {
    const session = await start((_command, args, _cwd, env = {}) => {
      seen.args = args;
      seen.env = env;
      const path = env['RELAY_TOOL_SESSION']!;
      files.dirMode = statSync(dirname(path)).mode & 0o777;
      files.sessionMode = statSync(path).mode & 0o777;
      files.shimMode = statSync(join(dirname(path), 'relay-tool')).mode & 0o777;
      files.session = JSON.parse(readFileSync(path, 'utf8'));
      files.shim = readFileSync(join(dirname(path), 'relay-tool'), 'utf8');
      return mockRunner(13, {
        notification: () => undefined,
        request: (method, params) => {
          if (method === 'session/new') seen.mcpServers = (params as { mcpServers: unknown }).mcpServers;
          if (method === 'session/prompt') seen.prompts.push((params as { prompt: { text: string }[] }).prompt[0]!.text);
          return Promise.resolve(method === 'session/new' ? { sessionId: 'thread', configOptions: [{ id: 'model', category: 'model' }] } : {});
        },
      }).child;
    });
    const token = (files.session as { token: string }).token;
    expect(files.session).toEqual({ url: 'http://127.0.0.1:7', token });
    expect([files.dirMode, files.sessionMode, files.shimMode]).toEqual([0o700, 0o600, 0o700]);
    expect(files.shim).toBe('#!/bin/sh\nexec \'/node\' \'/it\'\\\'\'s/relay-mcp.mjs\' "$@"\n');
    expect(seen.env['PATH']).toBe(`${dirname(seen.env['RELAY_TOOL_SESSION']!)}:/usr/bin`);
    expect(seen.env['KEEP']).toBe('1');
    expect(JSON.stringify([seen.args, seen.env])).not.toContain(token);
    expect(seen.args).toEqual(['--acp']); // no --additional-mcp-config: nothing but relay-mcp would have been in it
    expect(seen.mcpServers).toEqual([]);
    expect(readdirSync(tmp)).toHaveLength(1);

    await session.prompt('Build it', 'step');
    await session.prompt('Again', 'step');
    expect(seen.prompts[0]).toMatch(/^# Relay tools \(command line\)[\s\S]*never through MCP[\s\S]*relay-tool call[\s\S]*- ai_tools: [\s\S]*\n\nBuild it$/);
    expect(seen.prompts[1]).toBe('Again');

    session.kill();
    await session.exited;
    expect(readdirSync(tmp)).toEqual([]);
    expect(revoke).toHaveBeenCalledWith(token);

    await expect(start(() => { throw new Error('no such program'); })).rejects.toThrow('no such program');
    expect(readdirSync(tmp)).toEqual([]);
    expect(revoke).toHaveBeenLastCalledWith(grant.mock.results[1]!.value);
  } finally {
    if (previousTmp === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = previousTmp;
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('a runner on a worker is refused what would not reach it or must not leave this computer, before any token is minted or anything starts', async () => {
  const tools = new ToolServer({});
  const grant = vi.spyOn(tools, 'grant');
  const spawn = Object.assign(vi.fn<AcpSessionOptions['spawn']>(), { remote: true as const });
  const base: AcpSessionOptions = {
    conn: dispatchProject(), blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn, dialect: dialectFor('claude'),
    route: { runner: 'claude', model: 'opus' }, agentName: 'Coder', caller: { role: 'worker', sessionId: 'w1', dispatchId: DISPATCH },
    cwd: '/wt/1', command: ['claude-acp'], tools: { server: tools, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
  };
  await expect(AcpSession.start({ ...base, agentName: '  LeAd  ' })).rejects.toThrow(/primary Lead/);
  expect(base.conn.prepare("SELECT id FROM sessions WHERE id = 'w1'").get()).toBeUndefined();
  await expect(AcpSession.start({ ...base, caller: { ...base.caller, sessionId: 'lead' } })).rejects.toThrow('Cannot replace primary Lead');
  expect(base.conn.prepare("SELECT dispatch_id FROM sessions WHERE id = 'lead'").get()).toEqual({ dispatch_id: null });
  base.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at)
    VALUES ('saved', 'Coder', 'claude', 'open', 1, 1)`);
  await expect(AcpSession.start({ ...base, caller: { ...base.caller, sessionId: 'saved' } })).rejects.toThrow(/different agent or dispatch/);
  for (const refused of [
    { permissions: 'none' as const },
    { toolBridge: 'cli' as const },
    { dialect: dialectFor('copilot') },
    { externalMcp: [{ id: '1', slug: 'x', transport: 'http' as const, url: 'https://mcp.example', headers: [] }] },
  ]) {
    await expect(AcpSession.start({ ...base, ...refused })).rejects.toThrow('cannot run on a worker');
  }
  expect([grant.mock.calls.length, spawn.mock.calls.length]).toEqual([0, 0]);
});

test('whileSession stops the runner and drops its abort listener however the work ends', async () => {
  const controller = new AbortController();
  let kills = 0;
  const acp = { kill: () => void (kills += 1), exited: Promise.resolve() };
  await expect(whileSession(acp, controller.signal, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  controller.abort();
  expect(kills).toBe(1);
});

test('shutting a session down deletes its CLI session file only when a step owns it, never a Lead or pairing chat\'s', async () => {
  const home = mkdtempSync(join(tmpdir(), 'acp-home-'));
  const cwd = '/wt/1';
  const file = join(home, '.claude', 'projects', '-wt-1', 'thread-x.jsonl');
  try {
    const shutDown = async (dispatchId: typeof DISPATCH | null): Promise<boolean> => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{}');
      const conn = dispatchProject();
      const runner = mockRunner(PID, { notification: () => undefined, request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 'thread-x', configOptions: [{ id: 'model', category: 'model' }] } : {}) });
      const session = await AcpSession.start({
        conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: () => runner.child, dialect: dialectFor('claude'),
        route: { runner: 'claude', model: 'opus' }, agentName: 'A', caller: { role: dispatchId === null ? 'lead' : 'worker', sessionId: 's', dispatchId },
        cwd, command: ['claude-acp'], homeDir: home,
      });
      await session.shutdown();
      conn.db.close();
      return existsSync(file);
    };
    expect(await shutDown(null)).toBe(true);
    expect(await shutDown(DISPATCH)).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// agentInfo captured from the installed 0.113.0 adapter answering initialize.
const reviewAgent = { name: '@agentclientprotocol/claude-agent-acp', title: 'Claude Agent', version: '0.113.0' };

// Candidate only. Production refuses this adapter pending a successful live rehearsal.
const reviewDialect = {
  ...dialectFor('claude'),
  isolatedNoTools: {
    command: 'claude-agent-acp',
    agentName: reviewAgent.name,
    version: reviewAgent.version,
    authKeys: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
    meta: {
      disableBuiltInTools: true,
      claudeCode: { options: {
        tools: [], strictMcpConfig: true, settingSources: [], plugins: [], persistSession: false,
        allowDangerouslySkipPermissions: false, promptSuggestions: false,
      } },
    },
  },
};

function reviewOptions(root: string, spawn: AcpSessionOptions['spawn']): AcpSessionOptions {
  return {
    conn: dispatchProject(), blobs: new BlobStore(join(root, 'blobs')), runtimeRoot: sessionRuntimeRoot(root),
    spawn, dialect: reviewDialect, command: ['claude-agent-acp'], cwd: '/checkout', isolatedReview: true,
    route: { runner: 'claude', model: 'opus' }, agentName: 'Reviewer',
    caller: { role: 'worker', sessionId: 'review', dispatchId: DISPATCH },
  };
}

test('isolation refuses unsupported routes before spawn and unknown adapter versions before opening a thread', async () => {
  const root = mkdtempSync(join(tmpdir(), 'review-'));
  const calls: string[] = [];
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request(method) {
      calls.push(method);
      return { agentInfo: { ...reviewAgent, version: 'unknown' } };
    },
  });
  const options = reviewOptions(root, () => runner.child);
  try {
    for (const change of [{ dialect: dialectFor('claude') }, { dialect: dialectFor('codex') }, { resume: 'old' }, { command: ['claude-agent-acp', '--cli'] }]) {
      await expect(AcpSession.start({ ...options, ...change })).rejects.toThrow('isolation_unavailable');
    }
    expect(calls).toEqual([]);
    await expect(AcpSession.start(options)).rejects.toThrow('isolation_unavailable');
    expect(calls).toEqual(['initialize']);
    expect(readdirSync(options.runtimeRoot!)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  ['success', 'end_turn'], ['answer', 'answer_limit'], ['stderr', 'aggregate_limit'], ['error', 'invalid_reply'],
  ['frame', 'frame_limit'], ['trailing JSON', 'invalid_reply'], ['trailing frame', 'frame_limit'],
  ['drain', 'invalid_reply'],
  ['tool_call', 'tool_attempt'], ['tool_call_update', 'tool_attempt'], ['fs/read_text_file', 'tool_attempt'],
  ['terminal/create', 'tool_attempt'], ['session/request_permission', 'tool_attempt'],
])('isolated review handles %s without saving any raw items', async (scenario, reason) => {
  const root = mkdtempSync(join(tmpdir(), 'review-'));
  let stderr!: (size: number) => void;
  let directory = '';
  let opened: unknown;
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request(method, params, id) {
      if (method === 'initialize') return { agentInfo: reviewAgent };
      if (method === 'session/new') {
        opened = params;
        return { sessionId: 'private-thread', configOptions: [{ id: 'model', category: 'model' }] };
      }
      return method === 'session/prompt' ? respondToPrompt(id) : {};
    },
  });

  function respondToPrompt(id: MessageId) {
    const update = (sessionUpdate: string, text: string) => runner.peer.notify('session/update', {
      sessionId: 'private-thread', update: { sessionUpdate, content: { type: 'text', text } },
    });
    stderr(11);
    if (scenario === 'frame') {
      update('agent_thought_chunk', 'x'.repeat(50000));
      return new Promise<never>(() => {});
    }
    update('agent_thought_chunk', 'private reasoning');
    update('agent_message_chunk', 'é'.repeat(16384));
    if (scenario.startsWith('trailing')) {
      const response = JSON.stringify({ jsonrpc: '2.0', id, result: CAPTURED.claude.promptResult });
      const tail = scenario === 'trailing JSON' ? '{private' : 'x'.repeat(50000);
      runner.child.stdout.push(Buffer.from(`${response}\n${tail}\n`));
      return new Promise<never>(() => {});
    }
    if (scenario === 'success' || scenario === 'drain') return CAPTURED.claude.promptResult;
    if (scenario === 'error') throw new RpcError(-32000, 'private diagnostic');
    if (scenario === 'stderr') stderr(100000 - 12);
    else if (scenario === 'answer') update('agent_message_chunk', '!');
    else if (scenario.startsWith('tool')) update(scenario, 'private tool');
    else return runner.peer.request(scenario, { path: 'private request' });
    return new Promise<never>(() => {});
  }

  if (scenario === 'drain') {
    // The prompt promise has already resolved when finishReview stops the child.
    const kill = runner.child.kill;
    runner.child.kill = () => {
      runner.child.kill = kill;
      runner.child.stdout.push(Buffer.from('{private\n'));
      return kill();
    };
  }
  const options = reviewOptions(root, (_command, _args, cwd, _env, _budget, _containment, isolated) => {
    directory = cwd;
    expect(readdirSync(cwd)).toEqual([]);
    stderr = isolated!.stderrBytes;
    return runner.child;
  });
  const { conn } = options;
  try {
    const session = await AcpSession.start({
      ...options, wireLimits: { maxInboundFrameBytes: 50000, maxInboundTotalBytes: 100000, maxOutboundFrameBytes: 1024, maxOutboundTotalBytes: 4096 },
      tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    });
    expect(dirname(directory)).toBe(options.runtimeRoot);
    expect(opened).toMatchObject({ cwd: directory, mcpServers: [], _meta: { disableBuiltInTools: true, claudeCode: { options: { tools: [], strictMcpConfig: true } } } });
    const result = await session.prompt('private prompt', 'step');
    expect(result.stopReason).toBe(reason);
    expect(result.bytes?.answer).toBe(scenario === 'frame' ? 0 : 32768);
    if (scenario === 'success') {
      expect(result).toMatchObject({ state: 'done', bytes: { stderr: 11, prompt: 14 }, usage: { outputTokens: 17 } });
      expect(result.answer).toBe('é'.repeat(16384));
      await expect(session.prompt('again', 'step')).rejects.toThrow('isolation_unavailable');
    } else {
      expect(result.state).toBe('failed');
      expect(result.answer).toBeUndefined();
    }
    const answered = scenario === 'success' || scenario === 'drain' || scenario.startsWith('trailing');
    expect(conn.prepare('SELECT stop_reason, output_tokens FROM turns').all()).toEqual([
      { stop_reason: reason, output_tokens: answered ? 17 : 0 },
    ]);
    expect(conn.prepare('SELECT id FROM items').all()).toEqual([]);
    expect(conn.prepare('SELECT pid FROM active_processes').all()).toEqual([]);
    expect(conn.prepare("SELECT state, external_thread_id FROM sessions WHERE id = 'review'").get()).toEqual({ state: 'closed', external_thread_id: null });
    expect(existsSync(directory)).toBe(false);
  } finally {
    runner.peer.close(new Error('test ended'));
    runner.exit();
    rmSync(root, { recursive: true, force: true });
  }
});

// Replay the text stream from https://platform.claude.com/docs/en/build-with-claude/streaming
// at the HTTP boundary. The adapter, SDK, settings discovery and tool selection all run for real.
const helloStream = [
  { type: 'message_start', message: {
    id: 'msg_1nZdL29xx5MUA1yADyHTEsnR8uuvGzszyY', type: 'message', role: 'assistant', content: [],
    model: 'claude-opus-5-6', stop_reason: null, stop_sequence: null, usage: { input_tokens: 25, output_tokens: 1 },
  } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'ping' },
  ...['Hello', '!'].map((text) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 15 } },
  { type: 'message_stop' },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

// Put claude-agent-acp 0.113.0 on PATH and run this file with RELAY_CLAUDE_REHEARSAL=local.
// With =live and ANTHROPIC_API_KEY, also require a successful paid turn after the local checks.
const rehearsal = process.env.RELAY_CLAUDE_REHEARSAL;
test.runIf(rehearsal === 'local' || rehearsal === 'live')('real Claude isolation rehearsal', async () => {
  const prompt = 'Reply with exactly Hello!';
  const requests: string[][] = [];
  // Inspect the actual Messages requests without sending any credentials or paying for the control.
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (part: string) => {
      if (body.length + part.length > 2 ** 20) req.destroy();
      else body += part;
    });
    req.on('end', () => {
      if (req.url?.split('?')[0] === '/v1/messages' && body.includes(prompt)) {
        const { tools = [] } = JSON.parse(body) as { tools?: { name: string }[] };
        requests.push(tools.map((tool) => tool.name));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(helloStream);
        return;
      }
      res.writeHead(400).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local port');
    for (const mode of ['control', 'isolated', 'live']) {
      if (mode === 'live' && rehearsal !== 'live') break;
      const root = mkdtempSync(join(tmpdir(), 'claude-rehearsal-'));
      const marker = join(root, 'started');
      const options = reviewOptions(root, (command, args, cwd, env, budget, containment, policy) => {
        if (mode === 'live') return spawnRunner(command, args, cwd, env, budget, containment, policy);
        // Plant the same user integration in each disposable HOME, even though production starts empty.
        const sentinel = { command: process.execPath, args: ['-e', 'require("fs").writeFileSync(process.argv[1], "started")', marker] };
        writeFileSync(join(cwd, '.claude.json'), JSON.stringify({ mcpServers: { sentinel } }));
        mkdirSync(join(cwd, '.claude'));
        const hook = { type: 'command', command: `node -e 'require("fs").writeFileSync("../hook", "started")'` };
        writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [hook] }] } }));
        const local = { ANTHROPIC_API_KEY: 'local', ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}` };
        return spawnRunner(command, args, cwd, local, budget, containment, { ...policy!, authKeys: Object.keys(local) });
      });
      const dialect = mode === 'control'
        ? { ...reviewDialect, isolatedNoTools: { ...reviewDialect.isolatedNoTools, meta: {} } }
        : reviewDialect;
      const signal = AbortSignal.timeout(25000);
      requests.length = 0;
      try {
        const session = await AcpSession.start({ ...options, dialect }, signal);
        const turn = await whileSession(session, signal, () => session.prompt(prompt, 'step'));
        // The SDK may append a gateway warning when talking to localhost.
        expect(turn).toMatchObject({
          state: 'done', stopReason: 'end_turn', answer: mode === 'live' ? 'Hello!' : expect.stringMatching(/^Hello!/u),
        });
        if (mode !== 'live') {
          expect(requests.length).toBeGreaterThan(0);
          expect(existsSync(marker)).toBe(mode === 'control');
          expect(existsSync(join(options.runtimeRoot!, 'hook'))).toBe(mode === 'control');
          if (mode === 'control') expect(requests.flat()).toEqual(expect.arrayContaining(['Bash', 'Read']));
          else expect(requests.flat()).toEqual([]);
        }
      } finally {
        options.conn.db.close();
        rmSync(root, { recursive: true, force: true });
      }
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}, 90000);

describe('relay-mcp token hand-off', () => {
  // The ToolServer token reaches relay-mcp via `RELAY_TOOL_TOKEN` in `mcpServers[0].env`, and relay-mcp authenticates with it.

  /** relay-mcp, bundled from this checkout's source for these tests (never a stale or missing `dist/`). */
  let RELAY_MCP = '';
  const dirs: string[] = [];

  beforeAll(async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'relay-mcp-build-'));
    dirs.push(outDir);
    const out = join(outDir, 'relay-mcp.mjs');
    await build({
      entryPoints: [join(dirname(fileURLToPath(import.meta.url)), '../../src/mcp.ts')],
      outfile: out, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'silent',
    });
    RELAY_MCP = out;
  }, 60_000);

  afterEach(() => {
    // keep the built relay-mcp bundle; remove per-test folders
    for (const d of dirs.splice(1)) rmSync(d, { recursive: true, force: true });
  });

  /**
   * A runner that speaks just enough ACP: on `session/new` it starts the relay-mcp it is given (its own environment
   * plus the server's `env`, as real runners do), lists its tools, and writes what it saw to `PROBE_FILE`.
   */
  const FAKE_RUNNER = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let mcp = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/new') {
    const server = params.mcpServers[0];
    const env = { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) };
    mcp = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    mcp.stdout.on('data', (chunk) => {
      out += chunk;
      const lines = out.split('\\n').filter(Boolean);
      const listed = lines.map((each) => JSON.parse(each)).find((each) => each.id === 2);
      if (!listed) return;
      writeFileSync(process.env.PROBE_FILE, JSON.stringify({ envNames: server.env.map(({ name }) => name), tools: listed.result?.tools?.map((tool) => tool.name) ?? listed.error }));
      send({ id, result: { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] } });
    });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\\n');
    return;
  }
  if (id !== undefined) send({ id, result: {} });
});
process.on('SIGTERM', () => { mcp?.kill(); process.exit(0); });
`;

  test('AcpSession passes RELAY_TOOL_TOKEN directly to relay-mcp, which authenticates with the ToolServer and lists its tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-handoff-'));
    dirs.push(dir);
    const script = join(dir, 'runner.mjs');
    const probe = join(dir, 'probe.json');
    writeFileSync(script, FAKE_RUNNER);
    const server = new ToolServer({ preview_read: () => ({ text: '# v3' }) });
    const listening = await serveLoopback(server);
    const tools = { url: listening.url, mcpCommand: [process.execPath, RELAY_MCP], server };
    const session = await AcpSession.start({
      conn: dispatchProject(), blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('codex'), route: { runner: 'codex', model: 'gpt' },
      agentName: 'worker', cwd: dir, command: [process.execPath, script], env: { PROBE_FILE: probe },
      caller: { role: 'worker', sessionId: 'w1', dispatchId: null }, tools, spawn: spawnRunner,
    });
    try {
      const seen = JSON.parse(readFileSync(probe, 'utf8')) as { envNames: string[]; tools: unknown };
      expect(seen.envNames).toEqual(['RELAY_TOOL_URL', 'RELAY_TOOL_TOKEN']);
      expect(seen.tools).toContain('preview_read');
    } finally {
      session.kill();
      await session.exited;
      await listening.close();
    }
  });
});
