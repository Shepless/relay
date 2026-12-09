import type { EngineToServer, Subscription } from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { dialectFor } from '../dialects/registry';
import { readOnlyGitEnv } from '../git/git';
import { AGENT_HOME } from '../sandbox/detect';
import { AGENT_WORK_ROOT, type SandboxHostState, type SandboxPlan } from '../sandbox/launch';
import { TOOL_TOKEN_SHARED_VAR } from '../sandbox/provider-dirs';
import { Cgroup } from '../pipeline/containment';
import { testClock } from '../pipeline/fixture';
import { AcpSession, runnerLaunch, spawnRunner, ToolServer } from '../index';
import { withLeadRole } from '../tools/lead-tools';
import { CAPTURED, DISPATCH, dispatchProject, mockRunner } from './fixture';

const PID = 4242;

test('a session stamps its turns with their dispatch, route, timing, usage and context, its file changes too, beats and renews, and leaves no process row', async () => {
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
      update(CAPTURED.claude.usageUpdate); // the turn's latest window is the one kept
      await new Promise((resolve) => setImmediate(resolve));
      return CAPTURED.claude.promptResult;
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
      thought: 0, cost: 0.7782450000000001, used: 26830, size: 1000000, active: 31_150, wait: 0, quality: 'full',
    }]);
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

/** Relay tool calls a runner asks for under a command kind: Antigravity's `call_mcp_tool` and Codex's quoted MCP title. */
const RELAY_ON_ANY_KIND = [
  { toolCallId: 'm1', kind: 'execute', title: 'MCP Tool ai_tools', rawInput: { ServerName: 'relay', ToolName: 'ai_tools' } },
  { toolCallId: 'm2', kind: 'execute', title: 'MCP Tool slice_save', rawInput: { serverName: 'relay', toolName: 'slice_save' } },
  { toolCallId: 'm3', kind: 'execute', title: 'mcp "relay/ask_user"' },
  { toolCallId: 'm4', kind: 'execute', title: 'mcp__relay__ask_user', _meta: { claudeCode: { toolName: 'mcp__relay__ask_user' } } },
];
/** Shell commands, refused whatever they say they are: one naming another server, two only starting like a quoted MCP title. */
const SHELL = [
  { toolCallId: 'b1', kind: 'execute', title: 'relay/ask_user', rawInput: { ServerName: 'github', ToolName: 'ask_user', command: 'rm -rf /' } },
  { toolCallId: 'b2', kind: 'execute', title: 'mcp "relay/ask_user"; rm -rf /' },
  { toolCallId: 'b3', kind: 'execute', title: 'mcp "relay/ask_user"\nrm -rf /' },
];
const BLOCKED = 'Blocked by Relay: This session cannot edit files or run changing commands here.';
const OPTIONS = [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
const allowed = { outcome: { outcome: 'selected', optionId: 'yes' } };
const refused = { outcome: { outcome: 'selected', optionId: 'no' }, _meta: { relay: { refusal: BLOCKED } } };
type Caller = Parameters<typeof AcpSession.start>[0]['caller'];

/**
 * Runs one turn of a session for `caller` in which the runner first announces `announced` and asks permission for each
 * of `asked`, then reports `ended` (each `failed`, as a runner does with a call it was refused); gives back its answers.
 */
async function permissions(caller: Caller, asked: readonly Record<string, unknown>[], extra: { looksOnly?: boolean; announced?: readonly Record<string, unknown>[]; ended?: readonly string[] } = {}) {
  const conn = dispatchProject();
  const answers: unknown[] = [];
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request: async (method) => {
      if (method === 'session/new') return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
      if (method !== 'session/prompt') return {};
      const update = (body: Record<string, unknown>): void => runner.peer.notify('session/update', { sessionId: 'thread-1', update: body });
      for (const call of extra.announced ?? []) update({ sessionUpdate: 'tool_call', status: 'pending', ...call });
      for (const toolCall of asked) answers.push(await runner.peer.request('session/request_permission', { sessionId: 'thread-1', toolCall, options: OPTIONS }));
      // A runner refused tells its own story of the refusal (claude-agent-acp: "The user doesn't want to proceed...").
      for (const toolCallId of extra.ended ?? []) update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', rawOutput: 'User refused permission to run tool' });
      await new Promise((resolve) => setImmediate(resolve));
      return { stopReason: 'end_turn' };
    },
  });
  const session = await AcpSession.start({
    conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: () => runner.child, dialect: dialectFor('claude'),
    route: { runner: 'claude', model: 'opus' }, agentName: caller.role === 'lead' ? 'Lead' : 'Reviewer', caller,
    ...(extra.looksOnly === undefined ? {} : { looksOnly: extra.looksOnly }), cwd: '/wt/1', command: ['claude-acp'],
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
  });
  await session.prompt('Go', 'step');
  session.kill();
  await session.exited;
  return { conn, answers };
}

test('a look-only session (a reviewer, whose Relay tools may still record its verdict) is refused every permission but looking, and a refused or failed edit leaves no file change', async () => {
  const diff = { type: 'diff', path: 'src/a.ts', oldText: 'one', newText: 'two' };
  const { conn, answers } = await permissions({ role: 'worker', readOnly: false, sessionId: 'r', dispatchId: DISPATCH },
    [{ toolCallId: 'e1', kind: 'edit' }, { toolCallId: 'x1' }, { toolCallId: 'x2', kind: 'other' }, { toolCallId: 'r1', kind: 'read' }, ...RELAY_ON_ANY_KIND, ...SHELL],
    { looksOnly: true, announced: [{ toolCallId: 'e1', kind: 'edit', content: [diff] }, { toolCallId: 'e2', kind: 'edit', content: [{ ...diff, path: 'src/b.ts' }] }], ended: ['e1'] });
  expect(answers).toEqual([refused, refused, refused, allowed, ...RELAY_ON_ANY_KIND.map(() => allowed), ...SHELL.map(() => refused)]);
  expect(conn.prepare('SELECT count(*) AS n FROM file_changes').get()).toEqual({ n: 0 });
});

/**
 * Lead's permission requests as each runner asks them, in the shapes v2 measured (`src/shared/relayToolName.ts`) and the
 * engine already allows: Antigravity's `call_mcp_tool`, Claude Code's `mcp__relay__` tool name, Codex's `relay/` and
 * quoted `mcp "relay/..."` titles, for `ai_tools`, `ask_user` and `slice_save`.
 */
const LEAD_RELAY_CALLS = ['ai_tools', 'ask_user', 'slice_save'].flatMap((tool) => [
  { toolCallId: `agy-${tool}`, kind: 'execute', title: `MCP Tool ${tool}`, rawInput: { ServerName: 'relay', ToolName: tool } },
  { toolCallId: `claude-${tool}`, kind: 'other', title: `mcp__relay__${tool}`, _meta: { claudeCode: { toolName: `mcp__relay__${tool}` } } },
  { toolCallId: `codex-${tool}`, kind: 'other', title: `relay/${tool}` },
  { toolCallId: `codex-q-${tool}`, kind: 'execute', title: `mcp "relay/${tool}"` },
]);
/**
 * Antigravity's shell request, in the shape v2 recorded from agy (`src/runtime/sessions/agyLead.test.ts`): the command in
 * `rawInput.CommandLine`, its title only a summary. The command is judged, never the title.
 */
const agyRuns = (toolCallId: string, title: string, CommandLine: string) => ({ toolCallId, kind: 'execute', title, rawInput: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: title } });
/** Diagnostic shell commands, as a command line, an argv, a shell's `-lc` script, quoted separators, Antigravity's, or only a title. */
const DIAGNOSTICS = [
  { toolCallId: 'd1', kind: 'execute', title: 'git log', rawInput: { command: 'git log --oneline -n 5 && git status --short\n' } },
  { toolCallId: 'd2', kind: 'execute', title: 'ps', rawInput: { command: ['ps', 'aux'] } },
  { toolCallId: 'd3', kind: 'execute', title: 'sqlite', rawInput: { command: ['/bin/bash', '-lc', 'sqlite3 ~/.relay/projects/p/project.db "SELECT state FROM slices;" 2>&1 | head'] } },
  { toolCallId: 'd4', kind: 'execute', title: 'ls -la ~/.relay; stat x; grep -rn TODO src | wc -l;' },
  { toolCallId: 'd5', kind: 'execute', title: 'quoted', rawInput: { command: "ps aux | grep -E 'node|relay'; curl -sf 'http://127.0.0.1:7432/api/health?a=1&b=2'" } },
  agyRuns('d6', 'Git status check', 'git status --short'),
  { toolCallId: 'd7', kind: 'execute', title: 'ls', rawInput: { command: 'ls -la ~/.relay/worktrees 2>/dev/null || true' } },
  { toolCallId: 'd8', kind: 'execute', title: 'grep', rawInput: { command: 'grep -c relay /etc/hosts || false' } },
];
/** Destructive commands and direct file changes: Relay refuses every one. */
const DESTRUCTIVE = [...[
  'git push origin main', 'git reset --hard HEAD~1', 'git clean -fd', 'git checkout main', 'git commit -m x', 'git rebase main', 'git merge x',
  'rm -rf node_modules', 'git log && rm -r dist', 'docker stop relay', 'docker compose down', 'docker system prune -f', 'pkill node', 'kill 42',
  'echo x > ~/.relay/config.json', 'sqlite3 ~/.relay/p.db "DELETE FROM slices"', 'cat $(rm -rf /)',
  'curl -sX POST http://127.0.0.1:7432/api/slices', 'curl -so ~/.relay/config.json http://x', 'sort -o ~/.relay/config.json /dev/null',
  'git reflog expire --expire=now --all', 'rg --pre rm TODO src', 'sqlite3 db "SELECT writefile(\'x\', \'y\')"', 'echo \\"; rm -rf ~/.relay; \\"',
  'rm -rf dist || true', 'nosuchtool --list || false',
].map((command, n) => ({ toolCallId: `x${n}`, kind: 'execute', title: command, rawInput: { command } })), agyRuns('x-agy', 'ls', 'rm -rf ~/.relay')];
const CHANGES = ['edit', 'delete', 'move'].map((kind) => ({ toolCallId: `c-${kind}`, kind, title: `${kind} src/a.ts` }));

test('Lead runs Relay tools on every runner and diagnostic shell commands itself; Relay refuses its file changes and destructive commands, saying so in the answer and on the chat row', async () => {
  const refusedCalls = [...DESTRUCTIVE, ...CHANGES];
  const { conn, answers } = await permissions({ role: 'lead', readOnly: true, sessionId: 'lead', dispatchId: null },
    [...LEAD_RELAY_CALLS, ...DIAGNOSTICS, ...refusedCalls], { announced: refusedCalls, ended: refusedCalls.map((call) => call.toolCallId) });
  expect(answers).toEqual([...LEAD_RELAY_CALLS, ...DIAGNOSTICS].map(() => allowed).concat(refusedCalls.map(() => refused)));
  // Each refused call's row keeps Relay's reason through the runner's own "refused" output that follows it.
  const rows = conn.prepare("SELECT payload_json AS p FROM items WHERE session_id = 'lead' AND kind = 'tool_call' ORDER BY ordinal").all() as { p: string }[];
  expect(rows.map((row) => JSON.parse(row.p) as Record<string, unknown>).map(({ status, relayBlockedReason }) => ({ status, relayBlockedReason })))
    .toEqual(refusedCalls.map(() => ({ status: 'failed', relayBlockedReason: BLOCKED })));
});

test('a worker that may change the project is given every permission it asks for, with no refusal stamped; a read-only one is refused each', async () => {
  const asked = [...DESTRUCTIVE, ...CHANGES];
  const { conn, answers } = await permissions({ role: 'worker', readOnly: false, sessionId: 'w', dispatchId: DISPATCH }, asked, { announced: asked });
  expect(answers).toEqual(asked.map(() => allowed));
  expect(conn.prepare("SELECT count(*) AS n FROM items WHERE payload_json LIKE '%relayBlockedReason%'").get()).toEqual({ n: 0 });
  const looking = await permissions({ role: 'worker', readOnly: true, sessionId: 'w', dispatchId: DISPATCH }, [...RELAY_ON_ANY_KIND, ...asked]);
  expect(looking.answers).toEqual([...RELAY_ON_ANY_KIND.map(() => allowed), ...asked.map(() => refused)]);
});

test("Lead's framing states its shell rule and what to use instead, and to say plainly when it cannot inspect a video or audio file", () => {
  const framed = withLeadRole('Go', 'Lead', []);
  expect(framed).toMatch(/diagnostic shell commands[^]*Relay blocks direct file edits and destructive commands[^]*tests_run[^]*command_run[^]*a slice/);
  expect(framed).toMatch(/video or audio file has no extracted frames or transcript[^]*say so plainly/);
});

/** Opens a session on a runner whose `session/new` answers `opened`, and gives back each config call it was sent. */
async function configured(opened: Record<string, unknown>, route: Parameters<typeof AcpSession.start>[0]['route'], provider = route.runner, who: Pick<Caller, 'role' | 'readOnly'> = { role: 'worker', readOnly: false }) {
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

test("a read-only Lead's or worker's runner is put back from a host's auto mode on default, so every command asks Relay first; an edit-capable worker's is left alone", async () => {
  const lead = { role: 'lead', readOnly: true } as const;
  const modes = (current: string) => ({ configOptions: [{ id: 'model', category: 'model' }, { id: 'mode', category: 'mode', currentValue: current, options: [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }] }] });
  const route = { runner: 'claude-work', model: 'opus' } as const;
  const model = ['session/set_config_option', { configId: 'model', value: 'opus' }];
  expect(await configured(modes('auto'), route, 'claude', lead)).toEqual([model, ['session/set_config_option', { configId: 'mode', value: 'default' }]]);
  expect(await configured(modes('auto'), route, 'claude', { role: 'worker', readOnly: true })).toEqual([model, ['session/set_config_option', { configId: 'mode', value: 'default' }]]);
  expect(await configured({ modes: { currentModeId: 'auto', availableModes: [{ id: 'default' }, { id: 'auto' }] }, configOptions: [{ id: 'model', category: 'model' }] }, route, 'claude', lead))
    .toEqual([model, ['session/set_mode', { modeId: 'default' }]]);
  expect(await configured(modes('default'), route, 'claude', lead)).toEqual([model]);
  expect(await configured(modes('auto'), route, 'claude')).toEqual([model]);
  // Workspace access follows `readOnly` alone: a Lead granted edits is not forced back on default.
  expect(await configured(modes('auto'), route, 'claude', { role: 'lead', readOnly: false })).toEqual([model]);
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
  const script = 'process.stdout.write([process.argv[1], process.env.LAUNCH_TEST, typeof process.env.PATH].join("|"))';
  const child = spawnRunner(process.execPath, ['-e', script, 'a;b $(c)'], tmpdir(), { LAUNCH_TEST: 'set' });
  child.stdin.end();
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  expect(out).toBe('a;b $(c)|set|string');
  expect(() => spawnRunner(process.execPath, [], tmpdir(), { NODE_OPTIONS: '--require /x.js' })).toThrow(/NODE_OPTIONS may not be set/);
});

test('deferThreadSave withholds external_thread_id persistence until saveThread() is called', async () => {
  const conn = dispatchProject('chat');
  const dir = mkdtempSync(join(tmpdir(), 'relay-acp-defer-'));
  try {
    conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, external_thread_id, state, created_at, updated_at)
      VALUES ('s-defer', 'lead', 'claude', 'opus', 'old-thread', 'idle', 1, 1)`);
    const acp = await AcpSession.start({
      conn, blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('claude'), route: { runner: 'claude', model: 'opus' },
      agentName: 'lead', cwd: dir, command: ['claude'], resume: null, deferThreadSave: true,
      caller: { role: 'lead', readOnly: true, sessionId: 's-defer', dispatchId: null },
      tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      spawn: () => mockRunner(9, {
        notification: () => undefined,
        request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 'new-thread', configOptions: [{ id: 'model', category: 'model' }] } : {}),
      }).child,
    });
    expect(conn.prepare("SELECT external_thread_id AS thread FROM sessions WHERE id = 's-defer'").get()).toEqual({ thread: 'old-thread' });
    acp.saveThread();
    expect(conn.prepare("SELECT external_thread_id AS thread FROM sessions WHERE id = 's-defer'").get()).toEqual({ thread: 'new-thread' });
    acp.kill();
    await acp.exited;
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
  const plain = spawnRunner(process.execPath, ['-e', script, 'a;b $(c)'], tmpdir(), {}, budget, null, { platform: 'linux', resolve: () => null, env: {} });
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
    const child = spawnRunner(join(fs, 'no-such-runner'), [], tmpdir(), {}, budget, null, { platform: 'linux', resolve: () => null, env: { RELAY_CGROUP_ROOT: root }, cgroupFs: fs });
    await new Promise<void>((resolve) => child.once('error', () => resolve()));
    await new Promise((resolve) => setImmediate(resolve));
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    release.mockRestore();
    rmSync(fs, { recursive: true, force: true });
  }
});

test('a writable session hands its budget to the spawn; a look-only one never does', async () => {
  const budget = { cpuCores: 2, nice: 5, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' } as const;
  const given: unknown[] = [];
  for (const readOnly of [false, true]) {
    const conn = dispatchProject();
    const acp = await AcpSession.start({
      conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), dialect: dialectFor('claude'), route: { runner: 'claude', model: 'opus' },
      agentName: 'Coder', cwd: tmpdir(), command: ['claude'], budget,
      caller: { role: 'worker', readOnly, sessionId: `w-${readOnly}`, dispatchId: DISPATCH },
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

// M42/05: the launch planner (`sandbox/launch.ts`) and fail-closed `osReadOnly`, wired through the session.
const LANDLOCK_HOST = (over: Partial<SandboxHostState> = {}): SandboxHostState => ({
  status: { mode: 'os-landlock', landlockAbi: 4, unrestrictedExecute: true, reasons: [] },
  helper: '/usr/local/bin/relay-sandbox', optionB: false, agentWorkRoot: AGENT_WORK_ROOT, agentGid: process.getgid?.() ?? null, ...over,
});
const FALLBACK_HOST = LANDLOCK_HOST({ status: { mode: 'fallback', landlockAbi: 4, unrestrictedExecute: false, reasons: ['Docker socket reachable at /var/run/docker.sock'] } });
/** A shell command no diagnostic allowlist would let through: only a kernel-held runner may run it. */
const ANY_SHELL = { toolCallId: 's1', kind: 'execute', title: 'npm test', rawInput: { command: 'npm test -- --run' } };

/**
 * One look-only turn on `sandbox` with a runner the spawn marks `sandboxed`, asking for `ANY_SHELL` (`flip` runs between
 * its two asks); gives back the spawn's arguments, the answers and the mcpServers env relay-mcp would be given.
 */
async function sandboxedTurn(sandbox: () => SandboxHostState | null, sandboxed: boolean | undefined, over: { cwd?: string; looksOnly?: boolean; flip?: () => void; runtimeRoot?: string } = {}) {
  const answers: unknown[] = [];
  let mcpEnv: unknown;
  const runner = mockRunner(PID, {
    notification: () => undefined,
    request: async (method, params) => {
      if (method === 'session/new') {
        mcpEnv = (params as { mcpServers: { env: unknown }[] }).mcpServers[0]?.env;
        return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
      }
      if (method !== 'session/prompt') return {};
      answers.push(await runner.peer.request('session/request_permission', { sessionId: 'thread-1', toolCall: ANY_SHELL, options: OPTIONS }));
      over.flip?.();
      answers.push(await runner.peer.request('session/request_permission', { sessionId: 'thread-1', toolCall: { ...ANY_SHELL, toolCallId: 's2' }, options: OPTIONS }));
      return { stopReason: 'end_turn' };
    },
  });
  const spawned: unknown[][] = [];
  const looksOnly = over.looksOnly ?? true;
  const session = await AcpSession.start({
    conn: dispatchProject(), blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), dialect: dialectFor('claude'),
    spawn: (...args: unknown[]) => { spawned.push(args); return sandboxed === undefined ? runner.child : { ...runner.child, sandboxed }; },
    route: { runner: 'claude', model: 'opus' }, agentName: 'Reviewer', looksOnly, sandbox, agentFiles: { copyIn: () => false, replace: () => false },
    caller: { role: 'worker', readOnly: looksOnly, sessionId: 'r', dispatchId: DISPATCH }, cwd: over.cwd ?? '/wt/1', command: ['claude-acp'],
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:4321', mcpCommand: ['relay-mcp'] },
    ...(over.runtimeRoot ? { runtimeRoot: over.runtimeRoot } : {}),
  });
  await session.prompt('Go', 'step');
  session.kill();
  await session.exited;
  return { spawned, answers, mcpEnv };
}

test('a look-only runner on a Landlock host is spawned with a read-only plan; only once really sandboxed may it run any command', async () => {
  const { spawned, answers } = await sandboxedTurn(() => LANDLOCK_HOST(), true);
  const [program, , cwd, env, budget, plan] = spawned[0] as [string, string[], string, Record<string, string>, unknown, SandboxPlan];
  expect([program, cwd, budget]).toEqual(['claude-acp', '/wt/1', undefined]);
  expect(plan.helper).toBe('/usr/local/bin/relay-sandbox');
  expect(plan.optionB).toBe(false);
  expect(plan.config?.readOnly[0]).toBe('/');
  // the session's own runtime folder is writable, and its runner's env points into it (npm's cache too)
  const runtimeDir = dirname(env.TMPDIR!);
  expect(plan.config?.readWrite).toContain(runtimeDir);
  expect(env.npm_config_cache).toBe(join(runtimeDir, 'cache', 'npm'));
  expect(plan.config?.tcpConnect).toContain(4321);
  // readOnlyGitEnv applies to a look-only runner
  expect(env).toMatchObject(readOnlyGitEnv());
  expect(answers).toEqual([allowed, allowed]);
});

test.each([
  ['the runner was not actually wrapped', (): SandboxHostState | null => LANDLOCK_HOST(), false],
  ['the spawn does not say it wrapped the runner', (): SandboxHostState | null => LANDLOCK_HOST(), undefined],
  ['the host is on the fallback allowlist (a Docker socket)', (): SandboxHostState | null => FALLBACK_HOST, true],
  ['the helper is missing', (): SandboxHostState | null => LANDLOCK_HOST({ helper: null }), true],
  ['no sandbox was ever detected', (): SandboxHostState | null => null, true],
] as const)('fail-closed: any command is refused when %s', async (_why, sandbox, sandboxed) => {
  const { answers } = await sandboxedTurn(sandbox, sandboxed);
  expect(answers).toEqual([refused, refused]);
});

test('osReadOnly follows the live detection: a Docker socket mounted mid-session takes it away at once', async () => {
  let host: SandboxHostState | null = LANDLOCK_HOST();
  const { answers } = await sandboxedTurn(() => host, true, { flip: () => (host = FALLBACK_HOST) });
  expect(answers).toEqual([allowed, refused]);
});

test('no plan reaches the spawn when no sandbox is detected or the host is on the fallback', async () => {
  for (const sandbox of [() => null, () => FALLBACK_HOST]) {
    const { spawned } = await sandboxedTurn(sandbox, undefined);
    expect(spawned[0]?.[5]).toBeNull();
  }
});

test.runIf(typeof process.getgid === 'function')('Option B: a builder in a worktree under AGENT_WORK_ROOT runs as relay-agent with its own home and a shared token file; anywhere else it stays on Relay\'s UID under builder Landlock', async () => {
  const fullHost = LANDLOCK_HOST({ status: { mode: 'os-full', landlockAbi: 4, unrestrictedExecute: true, reasons: [] }, optionB: true });
  const runtimeRoot = join(mkdtempSync(join(tmpdir(), 'relay-rt-')), 'shared');
  const inWork = await sandboxedTurn(() => fullHost, false, { looksOnly: false, cwd: `${AGENT_WORK_ROOT}/p/build/1`, runtimeRoot });
  const [, , , env, , plan] = inWork.spawned[0] as [string, string[], string, Record<string, string>, unknown, SandboxPlan];
  expect(plan).toMatchObject({
    helper: '/usr/local/bin/relay-sandbox', optionB: true, agentGid: process.getgid!(),
    config: { readOnly: expect.arrayContaining(['/usr']), readWrite: expect.arrayContaining([`${AGENT_WORK_ROOT}/p/build/1`, dirname(env.TMPDIR!), '/dev/null']) },
  });
  expect(plan.config!.readOnly).not.toContain('/');
  expect(plan.config!.tcpConnect).toBeUndefined();
  expect(env.HOME).toBe(AGENT_HOME);
  // Claude gets a session config it can write, copied in as relay-agent (`agentFiles`)
  expect(dirname(env.CLAUDE_CONFIG_DIR!)).toBe(dirname(env.TMPDIR!));
  // the bridge trusts a shared token file only when owned by the engine's own UID
  expect(inWork.mcpEnv).toEqual(expect.arrayContaining([{ name: TOOL_TOKEN_SHARED_VAR, value: String(process.getuid!()) }]));

  const landlockOnly = (cwd: string) => ({ helper: '/usr/local/bin/relay-sandbox', optionB: false, config: { readOnly: expect.arrayContaining(['/usr']), readWrite: expect.arrayContaining([cwd, '/dev/null']) } });
  const elsewhere = await sandboxedTurn(() => fullHost, false, { looksOnly: false, cwd: '/home/relay/project' });
  expect(elsewhere.spawned[0]![5]).toMatchObject(landlockOnly('/home/relay/project'));
  expect((elsewhere.spawned[0]![5] as SandboxPlan).agentGid).toBeUndefined();
  expect((elsewhere.mcpEnv as { name: string }[]).map(({ name }) => name)).not.toContain(TOOL_TOKEN_SHARED_VAR);
  // not opted in: Relay's own UID under builder Landlock, whatever the folder
  const notOptedIn = await sandboxedTurn(() => ({ ...fullHost, optionB: false }), false, { looksOnly: false, cwd: `${AGENT_WORK_ROOT}/p/build/1` });
  expect(notOptedIn.spawned[0]![5]).toMatchObject(landlockOnly(`${AGENT_WORK_ROOT}/p/build/1`));
  // relay-agent's group unknown: no Option B at all, so no handed-over folder, no agent HOME, no shared token (still Landlock-confined)
  const noGid = await sandboxedTurn(() => ({ ...fullHost, agentGid: null }), false, { looksOnly: false, cwd: `${AGENT_WORK_ROOT}/p/build/1` });
  const [, , , noGidEnv, , noGidPlan] = noGid.spawned[0] as [string, string[], string, Record<string, string>, unknown, SandboxPlan];
  expect(noGidPlan).toMatchObject(landlockOnly(`${AGENT_WORK_ROOT}/p/build/1`));
  expect(noGidPlan.agentGid).toBeUndefined();
  expect(noGidEnv.HOME).not.toBe(AGENT_HOME);
  expect((noGid.mcpEnv as { name: string }[]).map(({ name }) => name)).not.toContain(TOOL_TOKEN_SHARED_VAR);
});
