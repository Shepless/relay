import type { EngineToServer, Subscription } from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, vi, afterEach, beforeAll, describe } from 'vitest';
import { dialectFor } from '../../src/dialects/registry';
import { testClock } from '../_helpers/pipeline';
import { AcpSession, runnerLaunch, spawnRunner, ToolServer, serveLoopback } from '../../src/index';
import { sessionRuntimeRoot, sweepSessionRuntime } from '../../src/acp/runtime-dir';
import { CAPTURED, DISPATCH, dispatchProject, mockRunner } from '../_helpers/acp';
import { type MessageId, RpcError } from '../../src/acp/rpc';
import { type AcpSessionOptions } from '../../src/acp/session';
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

test('a read-only session rejects a call it may not make, so the turn carries on, and cancels only when it cannot reject', async () => {
  const toolCall = { toolCallId: 'x', kind: 'execute' };
  const { answers } = await permissions({ role: 'worker', sessionId: 'w', dispatchId: DISPATCH }, [
    { toolCall, options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] },
    { toolCall, options: [{ optionId: 'once', kind: 'allow_once' }] },
  ], { mode: 'read-only' });
  expect(answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'no' } }, { outcome: { outcome: 'cancelled' } }]);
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
  ['success', 'end_turn'], ['stderr', 'aggregate_limit'], ['trailing frame', 'frame_limit'], ['drain', 'invalid_reply'],
  ['tool_call', 'tool_attempt'], ['session/request_permission', 'tool_attempt'],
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
