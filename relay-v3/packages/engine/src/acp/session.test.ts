import type { EngineToServer, Subscription } from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { dialectFor } from '../dialects/registry';
import { testClock } from '../pipeline/fixture';
import { AcpSession, runnerLaunch, spawnRunner, ToolServer } from '../index';
import { DISPATCH, dispatchProject, mockRunner } from './fixture';

const PID = 4242;

test('a session stamps its turns and file changes with its dispatch, beats and renews, and leaves no process row on exit', async () => {
  const conn = dispatchProject();
  const clock = testClock();
  const sent: EngineToServer[] = [];
  const tools = new ToolServer({});
  const calls: string[] = [];
  const configured: unknown[] = [];
  const update = (body: Record<string, unknown>): void => runner.peer.notify('session/update', { sessionId: 'thread-1', update: body });
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request: async (method, params) => {
      calls.push(method);
      // It offers no fast mode: that optional setting is left out, never sent to fail.
      if (method === 'session/new') {
        return { sessionId: 'thread-1', mcp: params, configOptions: [{ id: 'model', category: 'model' }, { id: 'effort', category: 'thought_level' }] };
      }
      if (method === 'session/set_config_option') configured.push((params as { configId: unknown }).configId);
      if (method !== 'session/prompt') return {};
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Editing ' } });
      clock.add(50); // a run still streaming is rewritten every 50ms
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.ts' } });
      clock.add(31_000);
      const diff = { type: 'diff', path: 'src/a.ts', oldText: 'one\ntwo', newText: 'one\nTWO\nthree' };
      update({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'edit', title: 'Edit a.ts', content: [diff] });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [diff], rawOutput: 'x'.repeat(5000) });
      await new Promise((resolve) => setImmediate(resolve));
      return { stopReason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5 } };
    },
  });

  const session = await AcpSession.start({
    conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: () => runner.child, dialect: dialectFor('claude'),
    route: { runner: 'claude', model: 'opus', effort: 'high', speed: 'fast' }, agentName: 'Coder',
    caller: { role: 'worker', readOnly: false, sessionId: 'w1', dispatchId: DISPATCH }, cwd: '/wt/1', command: ['claude-acp', '--stdio'],
    tools: { server: tools, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    lease: { leaseId: 'lease-1', kind: 'agent', send: (message) => sent.push(message) }, now: clock.now,
  });
  expect(calls).toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option']);
  expect(configured).toEqual(['model', 'effort']);
  expect(conn.prepare('SELECT pid, dispatch_id AS dispatch, session_id AS session FROM active_processes').all())
    .toEqual([{ pid: PID, dispatch: DISPATCH, session: 'w1' }]);

  const end = await session.prompt('Build it', 'step');
  expect(end).toMatchObject({ state: 'done', stopReason: 'end_turn' });
  expect(conn.prepare('SELECT dispatch_id AS dispatch, state, input_tokens AS input, cache_read_tokens AS cacheRead FROM turns WHERE session_id = ?').all('w1'))
    .toEqual([{ dispatch: DISPATCH, state: 'done', input: 100, cacheRead: 5 }]);
  expect(conn.prepare('SELECT dispatch_id AS dispatch, slice_id AS slice, path, added, removed FROM file_changes').all())
    .toEqual([{ dispatch: DISPATCH, slice: 's1', path: 'src/a.ts', added: 2, removed: 1 }]);
  expect(conn.prepare('SELECT kind, revision FROM items WHERE session_id = ? ORDER BY ordinal').all('w1'))
    .toEqual([{ kind: 'agent_message_chunk', revision: 3 }, { kind: 'tool_call', revision: 2 }]);
  expect(conn.prepare('SELECT count(*) AS n FROM item_blobs').get()).toEqual({ n: 1 });
  expect(conn.prepare('SELECT last_heartbeat_at AS beat FROM step_dispatches WHERE id = ?').get(DISPATCH)).toEqual({ beat: clock.now() });
  expect(sent).toEqual([{ type: 'lease.renew', requestId: 'w1:renew:1', leaseId: 'lease-1', kind: 'agent' }]);

  runner.exit();
  await session.exited;
  expect(conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  expect(await session.prompt('Again', 'step')).toMatchObject({ state: 'failed' });
});

test('a look-only session is refused every permission but looking, and a refused or failed edit leaves no file change', async () => {
  const conn = dispatchProject();
  const answers: unknown[] = [];
  const options = [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request: async (method) => {
      if (method === 'session/new') return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
      if (method !== 'session/prompt') return {};
      const update = (body: Record<string, unknown>): void => runner.peer.notify('session/update', { sessionId: 'thread-1', update: body });
      const diff = { type: 'diff', path: 'src/a.ts', oldText: 'one', newText: 'two' };
      update({ sessionUpdate: 'tool_call', toolCallId: 'e1', kind: 'edit', status: 'pending', content: [diff] });
      for (const toolCall of [{ toolCallId: 'e1', kind: 'edit' }, { toolCallId: 'x1' }, { toolCallId: 'x2', kind: 'other' }, { toolCallId: 'r1', kind: 'read' }]) {
        answers.push(await runner.peer.request('session/request_permission', { sessionId: 'thread-1', toolCall, options }));
      }
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'failed' });
      update({ sessionUpdate: 'tool_call', toolCallId: 'e2', kind: 'edit', status: 'pending', content: [{ ...diff, path: 'src/b.ts' }] });
      await new Promise((resolve) => setImmediate(resolve));
      return { stopReason: 'end_turn' };
    },
  });
  const session = await AcpSession.start({
    conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: () => runner.child, dialect: dialectFor('claude'),
    route: { runner: 'claude', model: 'opus' }, agentName: 'Reviewer',
    caller: { role: 'worker', readOnly: true, sessionId: 'r', dispatchId: DISPATCH }, cwd: '/wt/1', command: ['claude-acp'],
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
  });

  await session.prompt('Review it', 'step');
  const refused = { outcome: { outcome: 'selected', optionId: 'no' } };
  expect(answers).toEqual([refused, refused, refused, { outcome: { outcome: 'selected', optionId: 'yes' } }]);
  expect(conn.prepare('SELECT count(*) AS n FROM file_changes').get()).toEqual({ n: 0 });
  session.kill();
  await session.exited;
});

/** Opens a session on a runner whose `session/new` answers `opened`, and gives back each config call it was sent. */
async function configured(opened: Record<string, unknown>, route: Parameters<typeof AcpSession.start>[0]['route'], provider = route.runner) {
  const calls: unknown[][] = [];
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request: (method, params) => {
      if (method === 'session/new') return { sessionId: 'thread-1', ...opened };
      const { sessionId, ...rest } = params as Record<string, unknown>;
      if (method.startsWith('session/set_') && sessionId === 'thread-1') calls.push([method, rest]);
      return {};
    },
  });
  const session = await AcpSession.start({
    conn: dispatchProject(), blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: () => runner.child, dialect: dialectFor(provider),
    route, agentName: 'Coder', caller: { role: 'worker', readOnly: false, sessionId: 'w', dispatchId: null }, cwd: '/wt', command: ['tool'],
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

/** A subscription `id` of `providerKey`, started by `launch`. */
const subscription = (id: string, providerKey: string, launch: Subscription['launch']) => ({ id, providerKey, launch }) as Subscription;

test('a runner starts on its subscription launch, or before the host sends any, on its built-in default; never an unsafe one', () => {
  const bin = mkdtempSync(join(tmpdir(), 'bin-'));
  writeFileSync(join(bin, 'claude-agent-acp'), '');
  chmodSync(join(bin, 'claude-agent-acp'), 0o755);
  expect(runnerLaunch('claude', null, bin)).toEqual({ launch: { command: 'claude-agent-acp', args: [], env: {} }, providerKey: 'claude' });
  expect(runnerLaunch('codex', null, bin)).toMatchObject({ launch: { command: 'npx', args: ['-y', '@zed-industries/codex-acp'] } });
  expect(runnerLaunch('opencode', null, bin)).toMatch(/not set up/);

  const launch = { command: 'opencode', args: ['acp'], env: { OPENCODE_PROFILE: 'work' } };
  const subscriptions = [subscription('opencode', 'acp', launch), subscription('evil', 'acp', { ...launch, env: { LD_PRELOAD: '/x.so' } })];
  expect(runnerLaunch('opencode', subscriptions)).toEqual({ launch, providerKey: 'acp' });
  expect(runnerLaunch('claude', subscriptions)).toMatch(/not set up/);
  expect(runnerLaunch('evil', subscriptions)).toMatch(/cannot be started safely: environment variable LD_PRELOAD/);
  expect(runnerLaunch('Bad Id', subscriptions)).toMatch(/not one Relay runs/);
});

test('a runner is spawned without a shell, its launch env over the engine\'s own', async () => {
  const script = 'process.stdout.write([process.argv[1], process.env.RELAY_LAUNCH_TEST, typeof process.env.PATH].join("|"))';
  const child = spawnRunner(process.execPath, ['-e', script, 'a;b $(c)'], tmpdir(), { RELAY_LAUNCH_TEST: 'set' });
  child.stdin.end();
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  expect(out).toBe('a;b $(c)|set|string');
  expect(() => spawnRunner(process.execPath, [], tmpdir(), { NODE_OPTIONS: '--require /x.js' })).toThrow(/NODE_OPTIONS may not be set/);
});
