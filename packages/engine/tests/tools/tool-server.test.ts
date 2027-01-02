import { ALWAYS_LOAD_META, type EngineToServer, mcpInstructions, TOOL_REGISTRY } from '@relay-v3/contract';
import { BlobStore, ItemPayloads, openProjectDatabase, OwnersStore } from '@relay-v3/storage';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { HandoverRunner } from '../../src/acp/handover-runner';
import { JsonRpcPeer } from '../../src/acp/rpc';
import { serveLoopback, type ToolCaller, ToolServer, verdictTool } from '../../src/index';
import { ProjectIntegrationsStore } from '../../src/integrations/registry';
import { JobCaller } from '../../src/pipeline/remote';
import { composeTools } from '../../src/tools/actions';
import { httpToolClient, runBridge, type ToolClient } from '../../src/tools/bridge';
import { type CliIo, runToolCli } from '../../src/tools/cli';
import { hostTools } from '../../src/tools/host-tools';
import { MAX_BODY_BYTES } from '../../src/tools/http';
import { assembleLeadTools } from '../../src/tools/lead-tools';
import { opsTools } from '../../src/tools/ops-tools';
import { ownerReadTool } from '../../src/tools/owner-read';
import { pipelineTools, type HostCall } from '../../src/tools/pipeline-tools';
import { HostBridge } from '../../src/tools/preview';
import { assertSavedRecord } from '../../src/tools/records';
import { hideFromRemoteSteps } from '../../src/tools/remote-bridge';
import type { ToolHandler, ToolListing } from '../../src/tools/server';
import { TestsJobs } from '../../src/tools/tests-jobs';
import { workerReadTool } from '../../src/tools/worker-read';
import { ENGINE_VERSION } from '../../src/version';
import { ChatQueue } from '../../src/views/chat-queue';
import { ChatReads } from '../../src/views/chat-reads';
import { ChatWrites } from '../../src/views/chat-writes';
import { chatHandlers } from '../../src/views/chat-handlers';
import { projectHandlers } from '../../src/views/project-handlers';
import { DISPATCH, dispatchProject, mockRunner } from '../_helpers/acp';
import { commit, sh, tempRepo, testWorktrees } from '../_helpers/git';
import { addSlice, testProject } from '../_helpers/pipeline';
import { waitUntil } from '../_helpers/assembled';
import { subscription } from '../_helpers/routing';
import { LEAD_CHAT, seedMigratedChat, testEngine } from '../_helpers/views';

describe('server', () => {
const worker = (): ToolCaller => ({ role: 'worker', sessionId: 'w', dispatchId: DISPATCH });
const lead = (): ToolCaller => ({ role: 'lead', sessionId: 'l', dispatchId: null });
const answer = (): string => 'done';
/** A handler answering the arguments it was given. */
const echo: ToolHandler = (args) => args;
const TICK = { task: 1 };

test('default-deny: a worker is listed and runs its role\'s tools served here, and audience, unknown tools and tokens are refused', async () => {
  const server = new ToolServer({ task_done: answer, preview_read: answer, worker_read: answer });
  const token = server.grant(worker());

  expect(server.list(token)?.map(({ name }) => name).sort()).toEqual(['preview_read', 'task_done']);
  expect(await server.call(token, 'task_done', TICK)).toEqual({ ok: true, value: 'done' });
  expect(await server.call(token, 'preview_read', { action: 'logs', lines: 5 })).toEqual({ ok: true, value: 'done' });
  expect(await server.call(token, 'worker_read', { dispatchId: 'd' })).toEqual({ ok: false, error: 'worker_read is not given to a worker', unknownTool: true });
  expect(await server.call(token, 'shell', {})).toEqual({ ok: false, error: 'there is no tool named shell', unknownTool: true });
  // the names Relay's tools had before M46 are gone, not translated
  expect(await server.call(token, 'knowledge_get', { pack: 'v3' })).toEqual({ ok: false, error: 'there is no tool named knowledge_get', unknownTool: true });

  server.revoke(token);
  expect(await server.call(token, 'task_done', TICK)).toMatchObject({ ok: false });
  expect(server.list('forged')).toBeNull();
  expect(() => new ToolServer({ shell: answer })).toThrow(/shell/);
});

test('a role is shown, and held to, only the actions it may call, with the fields they use; Lead is shown them all', async () => {
  const server = new ToolServer({ preview: echo, artifact: echo });
  const [asLead, asWorker] = [server.grant(lead()), server.grant(worker())];
  const listed = (token: string, name: string) => server.list(token)?.find((tool) => tool.name === name)?.inputSchema;

  expect(listed(asLead, 'preview')).toEqual({ ...TOOL_REGISTRY.preview?.inputSchema, oneOf: undefined });
  expect(listed(asWorker, 'preview')).toMatchObject({ properties: { action: { enum: ['exec'] } }, required: ['action'] });
  expect(Object.keys(listed(asWorker, 'preview')?.properties ?? {}).sort()).toEqual(['action', 'command', 'service']);
  expect((listed(asWorker, 'artifact')?.properties?.action?.enum ?? []).slice().sort()).toEqual(['save_design', 'visual_qa', 'write_report']);
  expect(await server.call(asWorker, 'preview', { action: 'exec', service: 'web', command: 'ls' })).toEqual({ ok: true, value: { action: 'exec', service: 'web', command: 'ls' } });
  expect(await server.call(asWorker, 'preview', { action: 'stop' })).toMatchObject({ ok: false, error: expect.stringContaining('- action: expected one of exec, got "stop"') });
  expect(await server.call(asWorker, 'preview', { action: 'exec', service: 'web' })).toMatchObject({ ok: false, error: expect.stringContaining('expected exactly one of action "exec" with service, command, got none') });
});

test('an approval that contradicts a must finding or an unmet check is refused and writes nothing; small notes and a bare verdict are fine', async () => {
  const conn = dispatchProject('review');
  conn.db.exec("INSERT INTO acceptance_checks (slice_id, check_key, position, text) VALUES ('s1', 'seen', 0, 'Seen')");
  const server = new ToolServer({ verdict: verdictTool(conn, () => 7) });
  const token = server.grant(worker());
  const stored = () => conn.prepare('SELECT d.verdict, d.findings_json AS findings, c.met FROM step_dispatches AS d, acceptance_checks AS c WHERE d.id = ?').get(DISPATCH);
  const untouched = { verdict: null, findings: null, met: 0 };

  for (const verdict of ['approve', 'approve_with_fixes']) {
    expect(await server.call(token, 'verdict', { verdict, findings: [{ text: 'Bug', severity: 'must' }] })).toMatchObject({ ok: false, error: expect.stringContaining('"must" finding') });
    expect(await server.call(token, 'verdict', { verdict, checks: [{ checkId: 'seen', met: false }] })).toMatchObject({ ok: false, error: expect.stringContaining('check seen') });
    expect(stored()).toEqual(untouched);
  }
  expect(await server.call(token, 'verdict', { verdict: 'approve', findings: [{ text: 'Rename it', severity: 'small' }], checks: [{ checkId: 'seen', met: true }] }))
    .toEqual({ ok: true, value: { verdict: 'approve' } });
  expect(stored()).toEqual({ verdict: 'approve', findings: JSON.stringify(['[small] Rename it']), met: 1 });
  // a session running no dispatch has no review to give a verdict on
  expect(await server.call(server.grant({ ...worker(), dispatchId: null }), 'verdict', { verdict: 'changes_needed' })).toMatchObject({ ok: false });
  expect(stored()).toMatchObject({ verdict: 'approve' });
});

describe('relay-mcp bridge', () => {
  /** An MCP client speaking to a fresh bridge over `client`; its requests are numbered from 1. */
  function connect(client: ToolClient): JsonRpcPeer {
    const toBridge = new PassThrough();
    const fromBridge = new PassThrough();
    runBridge(client, toBridge, fromBridge);
    return new JsonRpcPeer(fromBridge, toBridge, { request: () => null, notification: () => undefined });
  }

  /** A ToolServer stand-in that takes each request and never answers. */
  async function silentToolServer(): Promise<{ url: string; server: Server; close(): Promise<void> }> {
    const server = createServer(() => undefined);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      server,
      close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
    };
  }

  test('relay-mcp negotiates the protocol, passes calls to the loopback ToolServer under its session token, and words refusals for the agent', async () => {
    const tools = new ToolServer({ preview_read: () => ({ text: '# v3' }), task_done: () => 'ticked', worker_read: () => 'read' });
    const listening = await serveLoopback(tools);
    const token = tools.grant({ role: 'worker', sessionId: 'w', dispatchId: null });
    const agent = connect(httpToolClient(listening.url, token));
    try {
      expect(await agent.request('initialize', { protocolVersion: '2025-06-18' })).toEqual({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'relay-mcp', title: 'Relay MCP', version: ENGINE_VERSION },
        instructions: mcpInstructions({ role: 'worker' }),
      });
      expect(await agent.request('initialize', { protocolVersion: '2024-11-05' })).toMatchObject({ protocolVersion: '2025-11-25' });
      expect(await agent.request('initialize', {})).toMatchObject({ protocolVersion: '2025-11-25' });

      // only the worker's core tool carries the eager-load hint
      const listed = (await agent.request('tools/list', {})) as { tools: { name: string; _meta?: unknown }[] };
      expect(listed.tools.map(({ name, _meta }) => [name, _meta])).toEqual([['preview_read', undefined], ['task_done', ALWAYS_LOAD_META]]);
      expect(await agent.request('tools/call', { name: 'preview_read', arguments: { action: 'logs', lines: 5 } }))
        .toEqual({ content: [{ type: 'text', text: '{"text":"# v3"}' }], isError: false });
      expect(await agent.request('tools/call', { name: 'preview_read', arguments: { action: 'logs', lines: 'five' } })).toMatchObject({ isError: true });
      // a name the session is not offered, or no name at all, is invalid params, never a run of the tool
      await expect(agent.request('tools/call', { name: 'worker_read', arguments: {} })).rejects.toMatchObject({ code: -32602 });
      await expect(agent.request('tools/call', { name: 'shell', arguments: {} })).rejects.toMatchObject({ code: -32602 });
      await expect(agent.request('tools/call', { arguments: {} })).rejects.toMatchObject({ code: -32602 });

      // an engine restart leaves the runner holding a token the ToolServer no longer knows
      tools.revoke(token);
      expect(await agent.request('tools/call', { name: 'preview_read', arguments: { action: 'logs', lines: 5 } }))
        .toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/no longer valid: the engine restarted/) }] });
      await expect(agent.request('tools/list', {})).rejects.toThrow(/no longer valid/);
      // initialize still answers, so the runner keeps its Relay tools and the agent reads why they fail
      expect(await agent.request('initialize', {})).toMatchObject({ instructions: expect.stringMatching(/no longer valid/) });
    } finally {
      await listening.close();
    }
  });

  test('a cancelled or overdue call aborts its loopback request and answers a readable tool error, as does an unreachable engine', async () => {
    const silent = await silentToolServer();
    try {
      const agent = connect(httpToolClient(silent.url, 'token'));
      const arrived = once(silent.server, 'request') as Promise<[IncomingMessage]>;
      const cancelled = agent.request('tools/call', { name: 'preview_read', arguments: {} });
      const [request] = await arrived;
      agent.notify('notifications/cancelled', { requestId: 1, reason: 'the user stopped it' });
      await once(request.socket, 'close');
      expect(await cancelled).toEqual({ content: [{ type: 'text', text: 'The call was cancelled by the client.' }], isError: true });

      const impatient = connect(httpToolClient(silent.url, 'token', { listMs: 1, callMs: 1 }));
      expect(await impatient.request('tools/call', { name: 'preview_read', arguments: {} }))
        .toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/did not answer within/) }] });
    } finally {
      await silent.close();
    }
    expect(await connect(httpToolClient(silent.url, 'token')).request('tools/call', { name: 'preview_read', arguments: {} }))
      .toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/engine could not be reached \(it may be restarting\)/) }] });
  });
});
});

describe('remote-bridge', () => {
/** The main computer's own copy is never read here, so nothing but the database is real. */
const toolsOn = (stepType: string) => {
  const conn = dispatchProject(stepType);
  const { handlers } = assembleLeadTools({
    conn, blobs: {} as BlobStore, recordsDir: '/nonexistent', repoDir: '/nonexistent', projectId: 'p', bridge: {} as never,
    procedures: {} as never, worktrees: {} as never, reminders: {} as never, snapshots: () => ({}) as never, post: () => false,
  });
  const server = new ToolServer({ ...handlers, verdict: verdictTool(conn) });
  const token = server.grant({ role: 'worker', sessionId: 'w', dispatchId: DISPATCH });
  return { conn, server, token, listed: () => (server.list(token) ?? []).map(({ name }) => name).sort() };
};

const MAIN_COPY = ['git_status', 'preview', 'tests_run'];

test('a step on a worker is not offered the tools that act on the main computer\'s copy, and keeps every other', async () => {
  const { conn, server, token, listed } = toolsOn('agent');
  const local = listed();
  expect(local).toEqual(expect.arrayContaining([...MAIN_COPY, 'task_done', 'artifact']));

  conn.db.exec("UPDATE step_dispatches SET worker_id = 'box'");
  expect(listed()).toEqual(local.filter((name) => !MAIN_COPY.includes(name)));
  for (const name of MAIN_COPY) expect(await server.call(token, name, {})).toEqual({ ok: false, error: `${name} is not available to this session`, unknownTool: true });
  // a session of no step (Lead's) is never on a worker
  expect(server.list(server.grant({ role: 'lead', sessionId: 'l', dispatchId: null }))?.map(({ name }) => name)).toEqual(expect.arrayContaining(MAIN_COPY));
});

test('a pairing session is not offered the repo-root status and test tools, and keeps the rest', async () => {
  const { conn, server } = toolsOn('agent');
  conn.db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('pair', 'Coder', 'claude', 'open', 1, 1); INSERT INTO worktree_sessions (session_id, created_at) VALUES ('pair', 1)");
  const names = () => (server.list(server.grant({ role: 'lead', sessionId: 'pair', dispatchId: null })) ?? []).map(({ name }) => name);
  expect(names()).toEqual(expect.arrayContaining(['preview', 'artifact']));
  expect(names()).not.toEqual(expect.arrayContaining(['git_status']));
  expect(names()).not.toContain('tests_run');
  conn.db.exec("UPDATE worktree_sessions SET discarded_at = 2");
  expect(names()).toEqual(expect.arrayContaining(['git_status', 'tests_run']));
});

test('authorized-owner-read keeps the starting snapshot only for the authenticated remote job', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const conn = dispatchProject();
  onTestFinished(() => conn.db.close());
  conn.db.exec("UPDATE step_dispatches SET worker_id = 'box'");
  const inputCommit = commit(repo, { 'io/run': 'open()', client: 'open()' });
  const head = commit(repo, { client: 'closed()' });
  new OwnersStore(conn).saveApproved(0, head, [
    { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] },
  ], new Map([['io', new Map([['open(', 0]])]]));
  const read = hideFromRemoteSteps(conn, { files_read: ownerReadTool({ conn, repoDir: repo }) }).files_read!;
  const job = new JobCaller('w', DISPATCH, { preTurnHead: inputCommit, path: 'unavailable' }, true);
  const args = { ownerId: 'io' };
  await expect(read(args, job)).resolves.toMatchObject({
    source: 'starting snapshot', inputCommit, paths: ['io/'], total: 1,
    sites: [{ path: 'client', pattern: 'open(', line: 1, column: 1 }], nextCursor: null,
  });
  await expect(read(args, { ...job })).rejects.toThrow(/active job/);
  const pending = read(args, job);
  job.expire();
  await expect(pending).rejects.toThrow(/expired/);
  await expect(read(args, job)).rejects.toThrow(/active job/);
});

describe('owner read tool', () => {
  test('authorized-owner-read scopes live edits and pagination to the caller’s workspace', async ({ onTestFinished }) => {
    const { root, repo, cleanup } = tempRepo();
    onTestFinished(cleanup);
    const conn = dispatchProject();
    onTestFinished(() => conn.db.close());
    const base = commit(repo, { 'io/run': 'open()' });
    new OwnersStore(conn).saveApproved(0, base, [
      { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] },
    ], new Map([['io', new Map([['open(', 0]])]]));
    const read = ownerReadTool({ conn, repoDir: repo });
    const args = { ownerId: 'io' };
    const trees = testWorktrees(conn, root, repo);
    const build = await trees.createBuild('r1', 'build');
    const worker = new JobCaller('w', DISPATCH, { path: build.path, preTurnHead: base }, false);
    writeFileSync(join(build.path, 'new'), 'open(); open()');
    const first = await read({ ...args, limit: 1 }, worker);
    expect(first).toMatchObject({ paths: ['io/'], total: 2, sites: [{ path: 'new', column: 1 }] });
    await expect(read({ ...args, root: repo }, worker)).rejects.toThrow(/owner ID/);
    writeFileSync(join(build.path, 'new'), 'open()');
    await expect(read({ ...args, cursor: first.nextCursor }, worker)).rejects.toThrow(/Stale/);

    conn.db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('pair', 'Coder', 'claude', 'open', 1, 1)");
    const pair = await trees.createPair('pair');
    const chat = { role: 'chat', sessionId: 'pair', dispatchId: null } as const;
    writeFileSync(join(pair.path, 'client'), 'open()');
    await expect(read(args, chat)).resolves.toMatchObject({ total: 1, sites: [{ path: 'client' }] });
    await expect(read(args, { role: 'lead', sessionId: 'lead', dispatchId: null })).resolves.toMatchObject({ total: 0 });
    await trees.discardPair('pair');
    await expect(read(args, chat)).rejects.toThrow(/workspace/);
  });
});
});

describe('worker-read', () => {
// `worker_read` reads a dispatch of the project read-only; a chat other than Lead sees only the runs it started.

const LEAD = '00000000-0000-4000-8000-00000000000f';
const OTHER_CHAT = '00000000-0000-4000-8000-0000000000aa';
const WORKER_D = '00000000-0000-4000-8000-000000000d01';
const BUILD_D = '00000000-0000-4000-8000-000000000d02';
const FAN_RUN = '00000000-0000-4000-8000-0000000000f1';
const LANE_A = '00000000-0000-4000-8000-000000000e01';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A slice run's build, another chat's worker run, and a playbook run that chat started. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-worker-read-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const conn = testProject(join(dir, 'project.db'));
  cleanups.push(() => conn.db.close());
  const blobs = new BlobStore(join(dir, 'blobs'));
  addSlice(conn, 's1', 'active');
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES
      ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1), ('${OTHER_CHAT}', 'Chat', 'claude', 'opus', 0, 'idle', 1, 1);
    INSERT INTO runs (id, lead_session_id, slice_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES
      ('rw', '${OTHER_CHAT}', NULL, 'Look', '{}', 'running', NULL, 1, 1),
      ('rs', NULL, 's1', 'Build', '[]', 'active', NULL, 1, 1),
      ('${FAN_RUN}', '${OTHER_CHAT}', NULL, 'Compare', '{}', 'running', 'thinking', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, state, outcome, created_at, updated_at, ended_at) VALUES
      ('${WORKER_D}', 'rw', 'rw/t1', 'agent', 'build', 1, 'claude', 'sonnet', 'running', NULL, 1, 1, NULL),
      ('${BUILD_D}', 'rs', 'build', 'agent', 'build', 1, 'codex', 'gpt', 'ended', 'completed', 1, 1, 2),
      ('${LANE_A}', '${FAN_RUN}', 'think', 'agent', 'plan', 1, 'claude', 'opus', 'ended', 'completed', 1, 1, 2);`);
  return workerReadTool({ conn, blobs, pipeline: projectHandlers(conn, () => 1, blobs) });
}

test('another chat reads only the playbook runs it owns, never another chat\'s or a slice run\'s', async () => {
  const read = setup();
  const chat: ToolCaller = { role: 'chat', sessionId: OTHER_CHAT, dispatchId: null };
  expect(await read({ runId: FAN_RUN }, chat)).toMatchObject({ runId: FAN_RUN });
  expect(await read({ dispatchId: LANE_A }, chat)).toMatchObject({ runId: FAN_RUN });
  for (const args of [{ dispatchId: BUILD_D }, { dispatchId: WORKER_D }]) {
    await expect(read(args, chat)).rejects.toThrow('runs it started');
  }
  await expect(read({ runId: FAN_RUN }, { ...chat, sessionId: LEAD })).rejects.toThrow('runs it started');
});
});

describe('cli', () => {
const listing = (name: string): ToolListing => ({
  name, description: `${name} does a thing`, inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  annotations: { title: name, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});

const client: ToolClient = {
  instructions: () => Promise.resolve(''),
  list: () => Promise.resolve([listing('roadmap'), listing('files')]),
  call: (name, args) => {
    return Promise.resolve(name === 'roadmap' ? { ok: true, value: { echoed: args } } : { ok: false, error: `${name} refused` });
  },
};

async function run(args: string[], env: CliIo['env'] = {}, stdin = '', use: ToolClient | null = client) {
  const out = { stdout: '', stderr: '' };
  const code = await runToolCli(args, { env, stdin: Readable.from([stdin]), write: (stream, text) => { out[stream] += text; } }, use ?? undefined);
  return { code, ...out };
}

afterEach(() => { vi.unstubAllGlobals(); });

test('the command and the loopback listener hold a call to the same body limit', async () => {
  const listener = await serveLoopback({ has: () => true, call: (_token: string, _name: string, args: { text: string }) => Promise.resolve({ ok: true, value: args.text.length }) } as unknown as ToolServer);
  try {
    const env = { RELAY_TOOL_URL: listener.url, RELAY_TOOL_TOKEN: 't' };
    const overhead = JSON.stringify({ name: 'files', arguments: { text: '' } }).length;
    const call = (bytes: number) => run(['call', 'files', '-'], env, JSON.stringify({ text: 'x'.repeat(bytes - overhead) }), null);
    expect(await call(MAX_BODY_BYTES)).toEqual({ code: 0, stdout: `${MAX_BODY_BYTES - overhead}\n`, stderr: '' });
    expect(await call(MAX_BODY_BYTES + 1)).toMatchObject({ code: 1, stderr: expect.stringContaining('over the 8 MiB limit') });
    // a caller that skips the command is told the same, rather than losing its connection
    const direct = await fetch(`${listener.url}/call`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: 'x'.repeat(MAX_BODY_BYTES + 1) });
    expect([direct.status, await direct.json()]).toEqual([400, { error: expect.stringContaining('over the 8 MiB limit') }]);
  } finally {
    await listener.close();
  }
});

test('credentials come from the RELAY_TOOL_SESSION file, else RELAY_TOOL_URL and RELAY_TOOL_TOKEN, and nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-tool-test-'));
  try {
    const requests: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal('fetch', (url: string, init: { headers: Record<string, string> }) => {
      requests.push({ url, authorization: init.headers.authorization ?? null });
      return Promise.resolve(new Response(JSON.stringify({ tools: [listing('roadmap')] })));
    });
    const file = join(dir, 'session.json');
    writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:9', token: 'file-token' }));
    expect(await run(['list'], { RELAY_TOOL_SESSION: file, RELAY_TOOL_URL: 'http://ignored', RELAY_TOOL_TOKEN: 'ignored' }, '', null)).toMatchObject({ code: 0 });
    expect(await run(['list'], { RELAY_TOOL_URL: 'http://127.0.0.1:8', RELAY_TOOL_TOKEN: 'env-token' }, '', null)).toMatchObject({ code: 0 });
    expect(requests).toEqual([
      { url: 'http://127.0.0.1:9/list', authorization: 'Bearer file-token' },
      { url: 'http://127.0.0.1:8/list', authorization: 'Bearer env-token' },
    ]);

    writeFileSync(file, '{"url":"http://x"}');
    expect(await run(['list'], { RELAY_TOOL_SESSION: file }, '', null)).toMatchObject({ code: 1, stderr: expect.stringContaining('has no url and token') });
    expect(await run(['list'], { RELAY_TOOL_SESSION: join(dir, 'gone.json') }, '', null)).toMatchObject({ code: 1, stderr: expect.stringContaining('cannot read its session file') });
    expect(await run(['list'], {}, '', null)).toMatchObject({ code: 1, stderr: expect.stringContaining('needs RELAY_TOOL_SESSION') });
    expect(requests).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
});

describe('host-backed tools', () => {
const REGISTRY = { presets: [], registry: [], fetchedAt: null };

/** The host tools on a fresh project, behind the ToolServer as Lead calls them, with a server that answers every call it is sent. */
function lead(repoDir?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-host-tools-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const sent: EngineToServer[] = [];
  const bridge: HostBridge = new HostBridge((message) => {
    sent.push(message);
    if (message.type !== 'host.call') return;
    const output = message.call.name === 'global.subscriptions.registry' ? REGISTRY : { ok: true };
    queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output } as never }));
  });
  /** The pipeline procedures each playbook call reached. */
  const procedures: unknown[] = [];
  const pipeline = { 'pipeline.stop': (input: unknown) => (procedures.push(input), Promise.resolve({ ok: true as const })) } as never;
  const server = new ToolServer(composeTools(hostTools({
    conn, bridge, projectId: 'p1', recordsDir: '/records', snapshots: () => ({ workflows: null, config: null, quota: { subscriptions: [] } }) as never,
    pipeline, triggers: {} as never, now: () => 5, ...(repoDir ? { repoDir } : {}),
  })));
  const token = server.grant({ role: 'lead', sessionId: LEAD_CHAT, dispatchId: null });
  const call = async (tool: string, args: Record<string, unknown>) => {
    const outcome = await server.call(token, tool, args);
    if (!outcome.ok) throw new Error(outcome.error);
    return { value: outcome.value };
  };
  return { conn, call, sent, procedures, server };
}

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));


test('another chat stops only its own playbook runs, and reads workflows and subscriptions but no host settings or usage', async () => {
  const { conn, server, procedures, sent } = lead();
  const chat = '00000000-0000-4000-8000-0000000000dd';
  const RUN = '00000000-0000-4000-8000-0000000000e1';
  const token = server.grant({ role: 'chat', sessionId: chat, dispatchId: null });
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, 'Chat', 'claude', 0, 'open', 1, 1)").run(chat);
  conn.prepare("INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES (?, 'x', '{}', 'active', 'thinking', 1, 1)").run(RUN);
  expect(await server.call(token, 'workflow', { action: 'stop', runId: RUN })).toMatchObject({ ok: false, error: expect.stringContaining('it started') });
  expect(procedures).toEqual([]);
  conn.prepare('UPDATE runs SET lead_session_id = ?').run(chat);
  expect(await server.call(token, 'workflow', { action: 'stop', runId: RUN })).toMatchObject({ ok: true });

  expect(await server.call(token, 'ai_tools', {})).toMatchObject({ ok: true });
  for (const part of ['settings', 'usage', 'presets', 'registry']) {
    expect(await server.call(token, 'ai_tools', { include: ['workflows', part] })).toMatchObject({ ok: false, error: expect.stringContaining('only read workflows and subscriptions') });
  }
  expect(sent).toEqual([]);
});

test('an unsafe launch command and escaping setup paths are refused before the host is asked or anything is saved', async () => {
  const { conn, call, sent } = lead();
  await expect(call('subscription', { action: 'edit', subscriptionId: 'claude', launch: { command: 'claude; curl x', env: { LD_PRELOAD: 'x.so' } } }))
    .rejects.toThrow('launch is unsafe to start: command has a shell metacharacter; environment variable LD_PRELOAD may not be set');
  expect(sent).toEqual([]);
  await call('project', { action: 'setup_commands', machineSetup: { command: 'make tools', path: ['bin'], os: ['linux'] }, workspaceSetup: 'npm ci', localFiles: ['.env'] });
  const saved = () => conn.prepare('SELECT machine_setup_json AS machine, workspace_setup_command AS command, local_files_json AS files FROM project_settings').get();
  const before = saved();
  for (const args of [
    { localFiles: ['../../.ssh/id_rsa'] }, { localFiles: ['/etc/passwd'] }, { localFiles: ['.env', '.env'] },
    { workspaceSetup: ' npm ci ' }, { workspaceSetup: '   ' },
    { machineSetup: { command: 'make tools', path: ['bin', 'bin'], os: ['linux'] } },
  ]) await expect(call('project', { action: 'setup_commands', ...args })).rejects.toThrow();
  expect(saved()).toEqual(before);
});

test('integration bind never sets or changes a companion verifyCommand, which runs a shell command on the host and is the owner\'s alone, but keeps the one the owner saved', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'relay-bind-repo-'));
  dirs.push(repo);
  writeFileSync(join(repo, 'Dockerfile'), 'FROM scratch\n');
  const { call, conn } = lead(repo);
  const bind = { action: 'bind', area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app' };
  const updater = { id: 'updater', label: 'Updater', image: 'acme/updater', tagMode: 'release', publishPolicy: 'always' };
  const verify = 'docker run --rm {{image}} --selftest';
  const saved = async (): Promise<unknown> => (await call('integration', { action: 'bindings' })).value;
  const companionOf = async (): Promise<unknown> => (await saved() as { deployment: { target: { companions: unknown[] } } }).deployment.target.companions[0];

  // Lead cannot add one, however the owner's settings would take it.
  await expect(call('integration', { ...bind, companions: [{ ...updater, verifyCommand: verify }] })).rejects.toThrow('Project Settings');
  await call('integration', { ...bind, companions: [updater] });
  expect(await companionOf()).not.toHaveProperty('verifyCommand');

  // The owner saves one; Lead may change everything else around it, resending it or not, but never the command.
  conn.transaction(() => new ProjectIntegrationsStore(conn).saveDeployment({ integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'acme/app', companions: [{ ...updater, verifyCommand: verify } as never] }, 1));
  await call('integration', { ...bind, companions: [{ ...updater, label: 'Updater 2', verifyCommand: `  ${verify} ` }] });
  expect(await companionOf()).toMatchObject({ label: 'Updater 2', verifyCommand: verify });
  await call('integration', { ...bind, companions: [{ ...updater, label: 'Updater 3' }] });
  expect(await companionOf()).toMatchObject({ label: 'Updater 3', verifyCommand: verify });
  await expect(call('integration', { ...bind, companions: [{ ...updater, verifyCommand: 'rm -rf ~' }] })).rejects.toThrow('Only the owner');
  expect(await companionOf()).toMatchObject({ label: 'Updater 3', verifyCommand: verify });
  // A malformed entry is the schema's to report, not a crash in the guard.
  await expect(call('integration', { ...bind, companions: [null] })).rejects.not.toBeInstanceOf(TypeError);
});
});

describe('pipeline and ops tools', () => {
const S1 = '00000000-0000-4000-8000-000000000001';
const LEAD = '00000000-0000-4000-8000-00000000000f';
const lead: ToolCaller = { role: 'lead', sessionId: LEAD, dispatchId: null };

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A project over a fresh repository: one slice, the Lead chat and a check command. */
function project() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = testProject(join(root, 'project.db'));
  cleanups.push(() => conn.db.close());
  addSlice(conn, S1, 'planned');
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1)`);
  return { root, repo, conn, blobs: new BlobStore(join(root, 'blobs')), recordsDir: join(root, 'records'), worktrees: testWorktrees(conn, root, repo) };
}

const row = (conn: ReturnType<typeof testProject>, sql: string, ...params: string[]): unknown => conn.prepare(sql).get(...params);
const host: HostCall = () => Promise.resolve({ version: '3.0.0', uptimeMs: 5, updateAvailable: null, diskFreeBytes: 1 } as never);
const call = (tools: Record<string, ToolHandler>, name: string, args: Record<string, unknown> = {}): Promise<unknown> =>
  Promise.resolve().then(() => tools[name]?.(args, lead));

test('git_tidy drops only a named stash and removes only a copy Relay made, never a pairing workspace', async () => {
  const { conn, repo, worktrees } = project();
  const tools = composeTools(opsTools({ conn, repoDir: repo, worktrees, host, procedures: {} as never }));
  writeFileSync(join(repo, 'shared.txt'), 'changed\n');
  sh(repo, 'stash', 'push', '--quiet');
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('run-1', '${S1}', 'Build', '{}', 'active', 1, 1);
    INSERT INTO worktrees (id, kind, path, branch, base_commit, state, created_at) VALUES ('pair-live', 'build', '${join(repo, 'pair-dir')}', 'pair/live', 'abc', 'active', 5);
    INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('live', 'Coder', 'claude', 'open', 1, 1);
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('live', 1)`);
  const copy = await worktrees.createBuild('run-1', 'relay/one');

  await expect(call(tools, 'git_tidy', { action: 'drop_stash', stash: 'HEAD; rm -rf /' })).rejects.toThrow('stash@{0}');
  await expect(call(tools, 'git_tidy', { action: 'remove_copy', copyId: 'not-a-copy' })).rejects.toThrow('copy Relay made');
  await expect(call(tools, 'git_tidy', { action: 'remove_copy', copyId: 'pair-live' })).rejects.toThrow('pairing workspace');
  expect(sh(repo, 'stash', 'list')).not.toBe('');
  await call(tools, 'git_tidy', { action: 'drop_stash', stash: 'stash@{0}' });
  await call(tools, 'git_tidy', { action: 'remove_copy', copyId: copy.id });
  expect([existsSync(copy.path), sh(repo, 'stash', 'list'), sh(repo, 'branch', '--list', 'relay/one')]).toEqual([false, '', '']);
});


test('chat reads a pipeline step\'s session as a chat, and refuses to send to, steer or stop it, never waking it as a chat', async () => {
  const { conn, blobs, repo, recordsDir } = project();
  const queue = new ChatQueue(conn, blobs, () => 5);
  const chats = chatHandlers(new ChatReads(conn, (hash) => blobs.read(hash)), new ChatWrites(conn, queue, () => 5), queue);
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats, host }));
  const [run, dispatch, step] = ['00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000e1'];
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${run}', '${S1}', 'One', '{}', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, created_at, updated_at) VALUES ('${dispatch}', '${run}', 'build', 'agent', 'coder', 1, 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, state, created_at, updated_at) VALUES ('${step}', 'Coder', 'claude', 'opus', '${dispatch}', 'running', 1, 1);`);
  const manage = async (act: string, more: Record<string, unknown> = {}) =>
    ((await call(tools, 'chat', { action: act, chatIds: [step], ...more })) as { results: { result: unknown }[] }).results[0]?.result;

  expect(await manage('read')).toHaveProperty('items');
  for (const act of ['send', 'steer', 'stop']) {
    await expect(manage(act, { text: 'Hi' }), act).rejects.toThrow(`${step} is not a chat session: stop its slice or workflow run instead`);
  }
  expect(row(conn, 'SELECT state, ended_at AS ended FROM sessions WHERE id = ?', step)).toEqual({ state: 'running', ended: null });
  expect(row(conn, 'SELECT count(*) AS n FROM turns WHERE session_id = ?', step)).toEqual({ n: 0 });
});

test('draining TestsJobs aborts a running wait: false tests_run job without recording a check run', async () => {
  const { conn, blobs, repo, recordsDir } = project();
  conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run('sleep 30');
  const jobs = new TestsJobs();
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats: {} as never, host, jobs, now: () => 7 }));

  const started = await call(tools, 'tests_run', { wait: false }) as { jobId: string; state: string };
  expect(started.state).toBe('running');
  await jobs.drain();

  expect(await call(tools, 'tests_run', { jobId: started.jobId })).toEqual({
    jobId: started.jobId, state: 'failed', error: 'The check was stopped before it finished',
  });
  expect(row(conn, 'SELECT count(*) AS n FROM check_runs')).toEqual({ n: 0 });
  await expect(call(tools, 'tests_run', { wait: false })).rejects.toThrow('draining');
});
});

describe('saved records', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  function dataDir() {
    const data = mkdtempSync(join(tmpdir(), 'relay-records-'));
    dirs.push(data);
    const recordsDir = join(data, 'records');
    for (const folder of [join(recordsDir, 'docs'), join(data, 'uploads'), join(data, 'outside')]) mkdirSync(folder, { recursive: true });
    return { data, recordsDir };
  }

  test('a saved doc or upload passes; a missing file, a folder and a link out of its root are refused', async () => {
    const { data, recordsDir } = dataDir();
    writeFileSync(join(recordsDir, 'docs', 'rules.md'), '# Rules');
    writeFileSync(join(data, 'uploads', 'brief.pdf'), 'pdf');
    writeFileSync(join(data, 'outside', 'secret.md'), 'secret');
    symlinkSync(join(data, 'outside', 'secret.md'), join(recordsDir, 'docs', 'link.md'));
    symlinkSync(join(data, 'outside', 'secret.md'), join(data, 'uploads', 'link.pdf'));
    mkdirSync(join(data, 'uploads', 'dir.d'));

    await expect(Promise.all([assertSavedRecord(recordsDir, 'docs/rules.md'), assertSavedRecord(recordsDir, 'uploads/brief.pdf')])).resolves.toBeDefined();
    for (const path of ['docs/none.md', 'uploads/none.pdf', 'uploads/dir.d', 'docs/link.md', 'uploads/link.pdf']) {
      await expect(assertSavedRecord(recordsDir, path)).rejects.toThrow(`no saved record at ${path}`);
    }
  });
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
