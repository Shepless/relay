import { ALWAYS_LOAD_META, mcpInstructions, REVIEW_VERDICTS, TOOL_REGISTRY } from '@relay-v3/contract';
import { BlobStore, OwnersStore } from '@relay-v3/storage';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DISPATCH, dispatchProject } from '../_helpers/acp';
import { commit, tempRepo, testWorktrees } from '../_helpers/git';
import { addSlice, testProject } from '../_helpers/pipeline';
import { JsonRpcPeer } from '../../src/acp/rpc';
import { serveLoopback, type ToolCaller, ToolServer, verdictTool } from '../../src/index';
import { JobCaller } from '../../src/pipeline/remote';
import { recordDispatchHandoff, RuntimeStore } from '../../src/pipeline/runtime';
import { composeTools } from '../../src/tools/actions';
import { httpToolClient, runBridge, type ToolClient } from '../../src/tools/bridge';
import { type CliIo, runToolCli } from '../../src/tools/cli';
import { MAX_BODY_BYTES } from '../../src/tools/http';
import { assembleLeadTools } from '../../src/tools/lead-tools';
import { ownerReadTool } from '../../src/tools/owner-read';
import { hideFromRemoteSteps } from '../../src/tools/remote-bridge';
import type { ToolHandler, ToolListing } from '../../src/tools/server';
import { taskDoneTool } from '../../src/tools/task-done';
import { workerReadTool } from '../../src/tools/worker-read';
import { ENGINE_VERSION } from '../../src/version';
import { projectHandlers } from '../../src/views/project-handlers';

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

test('verdict accepts all four review verdicts, needs_decision included, on the caller\'s running review dispatch', async () => {
  const conn = dispatchProject('review');
  const server = new ToolServer({ verdict: verdictTool(conn, () => 7) });
  const token = server.grant(worker());
  const stored = (): unknown => conn.prepare('SELECT verdict FROM step_dispatches WHERE id = ?').get(DISPATCH);

  for (const verdict of REVIEW_VERDICTS) {
    expect(await server.call(token, 'verdict', { verdict })).toEqual({ ok: true, value: { verdict } });
    expect(stored()).toEqual({ verdict });
  }
  expect(await server.call(token, 'verdict', { verdict: 'lgtm' })).toMatchObject({ ok: false, error: expect.stringContaining('needs_decision') });
  const elsewhere = server.grant({ ...worker(), dispatchId: null });
  expect(await server.call(elsewhere, 'verdict', { verdict: 'approve' })).toMatchObject({ ok: false });
  expect(stored()).toEqual({ verdict: 'needs_decision' });
});

test('a verdict on a review with no slice keeps its summary and findings, and rules no check', async () => {
  const conn = dispatchProject('review');
  conn.db.exec(`INSERT INTO acceptance_checks (slice_id, check_key, position, text) VALUES ('s1', 'seen', 0, 'Seen');
    UPDATE runs SET slice_id = NULL WHERE id = 'r1'`);
  const server = new ToolServer({ verdict: verdictTool(conn, () => 7) });
  const outcome = await server.call(server.grant(worker()), 'verdict', {
    verdict: 'changes_needed', summary: 'Nearly', findings: [{ text: 'Name it', file: 'a.ts', line: 3 }], checks: [{ checkId: 'seen', met: false, reason: 'No button' }],
  });

  expect(outcome).toEqual({ ok: true, value: { verdict: 'changes_needed' } });
  expect(conn.prepare('SELECT verdict, summary, findings_json AS findings FROM step_dispatches WHERE id = ?').get(DISPATCH))
    .toEqual({ verdict: 'changes_needed', summary: 'Nearly', findings: JSON.stringify(['a.ts:3 Name it', 'Acceptance check seen is not met: No button']) });
  expect(conn.prepare('SELECT met, ruled_reason AS reason, ruled_at AS at FROM acceptance_checks').all()).toEqual([{ met: 0, reason: null, at: null }]);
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
});

test('the listing carries each tool\'s title and MCP hints and leaves out the top-level oneOf, which every call is still held to', async () => {
  const server = new ToolServer({ workflow: answer, task_done: answer });
  const token = server.grant(lead());
  const [listed] = server.list(token) ?? [];
  const { title, annotations, inputSchema } = TOOL_REGISTRY.workflow!;
  expect(listed).toEqual({
    name: 'workflow', description: expect.any(String), annotations: { title, ...annotations },
    inputSchema: { type: 'object', properties: inputSchema.properties, required: ['action'], additionalProperties: false },
  });
  expect(await server.call(token, 'workflow', { action: 'save' })).toMatchObject({ ok: false, error: expect.stringContaining('expected exactly one of action "save" with workflow') });
});

test('a session is given its role\'s instructions, and only its role\'s core tools are listed with the alwaysLoad _meta', () => {
  const server = new ToolServer({ ask_user: answer, task_done: answer, preview_read: answer, slice: answer, artifact: answer });
  const metaOf = (token: string) => Object.fromEntries((server.list(token) ?? []).map((tool) => [tool.name, tool._meta]));
  const asLead = server.grant(lead());
  const builder = server.grant(worker());

  expect(server.instructions(asLead)).toBe(mcpInstructions({ role: 'lead' }));
  expect(server.instructions(builder)).toBe(mcpInstructions({ role: 'worker' }));
  expect(server.instructions('forged')).toBeNull();
  // artifact is core to a worker but secondary to Lead; ask_user the other way round
  expect(metaOf(asLead)).toEqual({ ask_user: ALWAYS_LOAD_META, preview_read: undefined, slice: ALWAYS_LOAD_META, artifact: undefined });
  expect(metaOf(builder)).toEqual({ ask_user: undefined, task_done: ALWAYS_LOAD_META, preview_read: undefined, artifact: ALWAYS_LOAD_META });
  expect(server.list(builder)?.find((tool) => tool.name === 'preview_read')).not.toHaveProperty('_meta');
});

describe('composeTools', () => {
  const lead: ToolCaller = { role: 'lead', sessionId: 'l', dispatchId: null };

  test('a tool\'s actions from several modules are served as one handler, each given its arguments without the action; a doubled tool or action throws', async () => {
    const tools = composeTools(
      { slice: { save: (args) => ({ saved: args }) }, tests_run: () => 'ran' },
      { slice: { remove: (args) => ({ removed: args }) } },
    );
    expect(Object.keys(tools).sort()).toEqual(['slice', 'tests_run']);
    expect(await tools.slice?.({ action: 'remove', sliceId: 's-1' }, lead)).toEqual({ removed: { sliceId: 's-1' } });
    expect(await tools.tests_run?.({ wait: false }, lead)).toBe('ran');
    expect(() => tools.slice?.({ action: 'move' }, lead)).toThrow('slice has no action "move" in this engine: give one of save, remove');

    expect(() => composeTools({ slice: { save: () => 1 } }, { slice: { save: () => 2 } })).toThrow('slice save is served twice');
    expect(() => composeTools({ tests_run: () => 1 }, { tests_run: { now: () => 2 } })).toThrow('tests_run is served twice');
  });
});

describe('verdict tool', () => {
  const LOOKS = [{ file: 'src/a.ts', line: 3, note: 'new branch' }, { file: 'src/b.ts', note: 'moved' }];

  test('verdict replaces blocker keys and up to 5 valid callouts while keeping historical findings readable', async () => {
    const conn = dispatchProject('review');
    const server = new ToolServer({ verdict: verdictTool(conn, () => 7) });
    const token = server.grant({ role: 'worker', sessionId: 'w', dispatchId: DISPATCH });
    const stored = () => conn.prepare("SELECT config_json AS config FROM step_dispatches WHERE id = ?").get(DISPATCH) as { config: string };
    const runtime = new RuntimeStore(conn);
    conn.db.exec(`INSERT INTO acceptance_checks (slice_id, check_key, position, text) VALUES ('s1', 'fresh', 0, 'Reads are fresh');
    UPDATE step_dispatches SET verdict = 'changes_needed', findings_json = '["[must] Old finding"]' WHERE id = 'd1'`);
    expect(runtime.recordedVerdict(DISPATCH)?.findings).toEqual(['[must] Old finding']);

    const blocker = { severity: 'must', text: 'Stale read', defectClass: 'stale-cache-read' };
    const findings = [blocker, { ...blocker, text: 'Same bug', file: 'b.ts' }, { severity: 'small', text: 'Rename', defectClass: 'naming' }];
    const review = { verdict: 'changes_needed', findings, lookClosely: LOOKS };
    expect(await server.call(token, 'verdict', review)).toMatchObject({ ok: true });
    expect(JSON.parse(stored().config)).toEqual({ lookClosely: LOOKS, defectKeys: ['class:stale-cache-read'] });
    expect(runtime.recordedVerdict(DISPATCH)?.findings).toEqual(['[must] Stale read', '[must] b.ts Same bug', '[small] Rename']);

    for (const fields of [{}, { defectClass: 'a.ts:4' }, { defectClass: 'a'.repeat(65) }]) {
      const invalid = { severity: 'must', text: 'Invalid key', ...fields };
      expect(await server.call(token, 'verdict', { ...review, findings: [invalid] })).toMatchObject({ ok: false, error: expect.stringContaining('defectClass') });
    }
    expect(JSON.parse(stored().config).defectKeys).toEqual(['class:stale-cache-read']);
    const checks = [{ checkId: 'fresh', met: false }];
    expect(await server.call(token, 'verdict', { ...review, checks })).toMatchObject({ ok: true });
    expect(JSON.parse(stored().config)).toMatchObject({ defectKeys: ['check:fresh'] });

    const many = Array.from({ length: 40 }, (_, at) => ({ severity: 'must', text: 'Broken', defectClass: `defect-${at}` }));
    expect(await server.call(token, 'verdict', { verdict: 'changes_needed', findings: many })).toMatchObject({ ok: true });
    expect(JSON.parse(stored().config).defectKeys).toHaveLength(40);

    expect(await server.call(token, 'verdict', { verdict: 'approve' })).toMatchObject({ ok: true });
    expect(JSON.parse(stored().config)).toEqual({});

    const sixth = Array.from({ length: 6 }, (_, at) => ({ file: `f${at}.ts`, note: 'n' }));
    for (const lookClosely of [sixth, [{ file: 'a.ts' }], [{ file: 'a.ts', note: 'n', line: 0 }]]) {
      expect(await server.call(token, 'verdict', { verdict: 'approve', lookClosely })).toMatchObject({ ok: false });
    }
  });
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

test('a review on a worker gives its verdict as a local one does', async () => {
  const { conn, server, token } = toolsOn('review');
  conn.db.exec("UPDATE step_dispatches SET worker_id = 'box'");

  expect(await server.call(token, 'verdict', { verdict: 'approve' })).toEqual({ ok: true, value: { verdict: 'approve' } });
  expect(conn.prepare('SELECT verdict FROM step_dispatches').get()).toEqual({ verdict: 'approve' });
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
// `worker_read` reads any dispatch of the project read-only (a worker of any chat, a pipeline model, command or merge
// step); `task_done` ticks a slice's plan for its builder only.

const LEAD = '00000000-0000-4000-8000-00000000000f';
const OTHER_CHAT = '00000000-0000-4000-8000-0000000000aa';
const WORKER_D = '00000000-0000-4000-8000-000000000d01';
const BUILD_D = '00000000-0000-4000-8000-000000000d02';
const TEST_D = '00000000-0000-4000-8000-000000000d03';
const MERGE_D = '00000000-0000-4000-8000-000000000d04';
const FAN_RUN = '00000000-0000-4000-8000-0000000000f1';
const LANE_A = '00000000-0000-4000-8000-000000000e01';
const LANE_B = '00000000-0000-4000-8000-000000000e02';
const lead: ToolCaller = { role: 'lead', sessionId: LEAD, dispatchId: null };
const builder = (dispatchId: string): ToolCaller => ({ role: 'worker', sessionId: 'sb', dispatchId: dispatchId as ToolCaller['dispatchId'] });

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A project with a worker of another chat's, and a slice run's build (model), test (`command`) and merge dispatches. */
function setup() {
  const { root, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = testProject(join(root, 'project.db'));
  cleanups.push(() => conn.db.close());
  const blobs = new BlobStore(join(root, 'blobs'));
  addSlice(conn, 's1', 'active');
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES
      ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1), ('${OTHER_CHAT}', 'Chat', 'claude', 'opus', 0, 'idle', 1, 1);
    INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('rw', '${OTHER_CHAT}', 'Look', '{}', 'running', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('rs', 's1', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, created_at, updated_at) VALUES
      ('${WORKER_D}', 'rw', 'rw/t1', 'agent', 'build', 1, 'claude', 'sonnet', 'high', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, outcome, verdict,
      failure_kind, last_error, summary, findings_json, created_at, updated_at, ended_at) VALUES
      ('${BUILD_D}', 'rs', 'build', 'agent', 'build', 2, 'codex', 'gpt', 'medium', 'ended', 'failed', NULL, 'runner_error', 'Runner died', 'Half done', '[{"title":"x"}]', 1, 1, 2),
      ('${TEST_D}', 'rs', 'test', 'command', NULL, 1, NULL, NULL, NULL, 'ended', 'failed', NULL, 'tests_failed', 'Tests failed', NULL, NULL, 3, 3, 4),
      ('${MERGE_D}', 'rs', 'merge', 'merge', NULL, 1, NULL, NULL, NULL, 'ended', 'completed', NULL, NULL, NULL, NULL, NULL, 5, 5, 6);
    INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${FAN_RUN}', '${OTHER_CHAT}', 'Compare', '{}', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, config_json, state, outcome, created_at, updated_at, ended_at) VALUES
      ('${LANE_A}', '${FAN_RUN}', 'think', 'agent', 'plan', 1, 'claude', 'opus', '{"round":1,"lane":0}', 'ended', 'completed', 1, 1, 2),
      ('${LANE_B}', '${FAN_RUN}', 'think', 'agent', 'plan', 2, 'codex', 'gpt', '{"round":1,"lane":1}', 'running', NULL, 1, 1, NULL);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, parent_session_id, state, created_at, updated_at) VALUES
      ('sw', 'Coder', 'claude', 'sonnet', '${WORKER_D}', '${OTHER_CHAT}', 'open', 1, 1), ('sb', 'Coder', 'codex', 'gpt', '${BUILD_D}', NULL, 'closed', 1, 1);
    INSERT INTO slice_checklist (slice_id, position, text, done) VALUES ('s1', 1, 'First', 0), ('s1', 2, 'Second', 0);`);
  const item = conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?1, ?2, ?3, 'assistant_message', ?4, 1, 1)`);
  for (let n = 1; n <= 260; n += 1) item.run('sb', `m${n}`, n, JSON.stringify({ text: `line ${n}` }));
  item.run('sw', 'm1', 1, JSON.stringify({ text: 'worker says hi' }));
  const big = blobs.put(`${'x'.repeat(10_000)}TAIL`).hash;
  const check = conn.prepare(`INSERT INTO check_runs (slice_id, dispatch_id, command, cwd, outcome, passed, failed, duration_ms, output_hash, cpu_ms, peak_rss_mb, lease_wait_ms, created_at)
    VALUES ('s1', ?, ?, ?, ?, 1, ?, 100, ?, 50, 300, 7, ?)`);
  for (let n = 1; n <= 22; n += 1) check.run(TEST_D, `npm test #${n}`, n === 22 ? 'ticket fetcher' : '.', 'failed', n, n === 22 ? big : null, 10 + n);
  check.run(MERGE_D, 'npm run check', '.', 'passed', 0, null, 40);
  return { conn, blobs, read: workerReadTool({ conn, blobs, pipeline: projectHandlers(conn, () => 1, blobs) }), taskDone: taskDoneTool(conn, () => 50) };
}

type Read = { kind: string; stepType: string; state: string; items: { ordinal: number }[]; more: { before: number } | null; checkRuns: Record<string, unknown>[] } & Record<string, unknown>;

test('worker_read reads a coordinated worker, even one another chat started', async () => {
  const { read } = setup();
  const worker = await read({ dispatchId: WORKER_D }, lead) as Read;
  expect(worker).toMatchObject({ kind: 'worker', runId: 'rw', sliceId: null, stepName: 'rw/t1', role: 'build', attempt: 1, state: 'running',
    route: { runner: 'claude', model: 'sonnet', effort: 'high' }, sessionId: 'sw', more: null, checkRuns: [] });
  expect(worker.items).toMatchObject([{ kind: 'assistant_message' }]);
});

test('worker_read reads a pipeline model step: its outcome, findings and a bounded page of its transcript', async () => {
  const { read } = setup();
  const step = await read({ dispatchId: BUILD_D }, lead) as Read;
  expect(step).toMatchObject({ kind: 'pipeline', runId: 'rs', sliceId: 's1', stepName: 'build', stepType: 'agent', attempt: 2, state: 'failed',
    route: { runner: 'codex', model: 'gpt', effort: 'medium' }, verdict: null, failureKind: 'runner_error', lastError: 'Runner died',
    summary: 'Half done', findings: [{ title: 'x' }], checkRuns: [] });
  expect(step.items.map((each) => each.ordinal)).toEqual(Array.from({ length: 50 }, (_, n) => 211 + n));
  expect(step.more).toEqual({ before: 211 });
});

test('worker_read caps limit at 200 and pages back through before', async () => {
  const { read } = setup();
  const capped = await read({ dispatchId: BUILD_D, limit: 1000 }, lead) as Read;
  expect(capped.items).toHaveLength(200);
  expect(capped.items[0]?.ordinal).toBe(61);
  expect(capped.more).toEqual({ before: 61 });
  const older = await read({ dispatchId: BUILD_D, limit: 200, before: 61 }, lead) as Read;
  expect(older.items.map((each) => each.ordinal)).toEqual(Array.from({ length: 60 }, (_, n) => n + 1));
  expect(older.more).toBeNull();
  await expect(read({ dispatchId: BUILD_D, limit: 0 }, lead)).rejects.toThrow('limit');
});

test('worker_read reads a command step\'s newest 20 check runs, each with its folder, and a 4 KB output tail, and a merge step\'s', async () => {
  const { read } = setup();
  const step = await read({ dispatchId: TEST_D }, lead) as Read;
  expect(step).toMatchObject({ kind: 'pipeline', stepType: 'command', route: null, failureKind: 'tests_failed', items: [], more: null });
  expect(step.checkRuns.map((run) => run.command)).toEqual(Array.from({ length: 20 }, (_, n) => `npm test #${22 - n}`));
  const [newest] = step.checkRuns;
  expect(newest).toMatchObject({ cwd: 'ticket fetcher', outcome: 'failed', failed: 22, durationMs: 100, cpuMs: 50, peakRssMb: 300, leaseWaitMs: 7, countsKnown: false });
  expect(newest?.outputTail).toHaveLength(4096);
  expect(String(newest?.outputTail).endsWith('TAIL')).toBe(true);
  expect(step.checkRuns[1]?.outputTail).toBeNull();
  expect(await read({ dispatchId: MERGE_D }, lead)).toMatchObject({ stepType: 'merge', state: 'completed', checkRuns: [{ command: 'npm run check', outcome: 'passed' }] });
  await expect(read({ dispatchId: '00000000-0000-4000-8000-000000000dff' }, lead)).rejects.toThrow('No dispatch');
});

test('worker_read adds the full handoff only when asked: inline, from its blob, or empty for a step from before handoffs', async () => {
  const { conn, blobs, read } = setup();
  const long = 'é'.repeat(1500);
  recordDispatchHandoff(conn, blobs, WORKER_D, { kind: 'plan', text: 'Do it', fromStep: null });
  recordDispatchHandoff(conn, blobs, BUILD_D, { kind: 'review_to_repair', text: long, fromStep: 'review' });
  expect(await read({ dispatchId: BUILD_D }, lead)).not.toHaveProperty('handoff');
  expect(await read({ dispatchId: WORKER_D, includeHandoff: true }, lead)).toMatchObject({ handoff: { kind: 'plan', text: 'Do it', fromStep: null } });
  expect(await read({ dispatchId: BUILD_D, includeHandoff: true }, lead)).toMatchObject({ handoff: { kind: 'review_to_repair', text: long, tokens: 375, fromStep: 'review' } });
  expect(await read({ dispatchId: TEST_D, includeHandoff: true }, lead)).toMatchObject({ handoff: { kind: null, text: '', tokens: 0 } });
});

test('task_done is shown to a slice\'s builder only, and ticks the task of the slice it builds', () => {
  const { conn, taskDone } = setup();
  expect(taskDone.shownTo?.(builder(WORKER_D))).toBe(false);
  expect(taskDone.shownTo?.(builder(BUILD_D))).toBe(true);
  expect(() => taskDone({ task: 1 }, builder(WORKER_D))).toThrow('This session builds no slice');
  expect(() => taskDone({ task: 9 }, builder(BUILD_D))).toThrow('no task 9');

  expect(taskDone({ task: 2 }, builder(BUILD_D))).toEqual({ ticked: 2 });
  expect(conn.prepare('SELECT position, done FROM slice_checklist ORDER BY position').all()).toEqual([{ position: 1, done: 0 }, { position: 2, done: 1 }]);
});

test('worker_read lists every lane of a run, and refuses a run id given with a dispatch id or an unknown run', async () => {
  const { read } = setup();
  expect(await read({ runId: FAN_RUN }, lead)).toEqual({ runId: FAN_RUN, dispatches: [
    { dispatchId: LANE_A, step: 'think', lane: 1, runner: 'claude', model: 'opus', state: 'completed' },
    { dispatchId: LANE_B, step: 'think', lane: 2, runner: 'codex', model: 'gpt', state: 'running' },
  ] });
  await expect(read({ runId: FAN_RUN, dispatchId: LANE_A }, lead)).rejects.toThrow('not both');
  await expect(read({}, lead)).rejects.toThrow('dispatchId is needed');
  await expect(read({ runId: '00000000-0000-4000-8000-0000000000f2' }, lead)).rejects.toThrow('That run has no dispatches');
});

test('another chat reads only the playbook runs it owns, never another chat\'s or a slice run\'s', async () => {
  const { conn, read } = setup();
  const chat: ToolCaller = { role: 'chat', sessionId: OTHER_CHAT, dispatchId: null };
  conn.db.exec(`UPDATE runs SET workflow_kind = 'thinking' WHERE id = '${FAN_RUN}'`);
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

const calls: { name: string; args: unknown }[] = [];
const client: ToolClient = {
  instructions: () => Promise.resolve(''),
  list: () => Promise.resolve([listing('roadmap'), listing('files')]),
  call: (name, args) => {
    calls.push({ name, args });
    return Promise.resolve(name === 'roadmap' ? { ok: true, value: { echoed: args } } : { ok: false, error: `${name} refused` });
  },
};

async function run(args: string[], env: CliIo['env'] = {}, stdin = '', use: ToolClient | null = client) {
  const out = { stdout: '', stderr: '' };
  const code = await runToolCli(args, { env, stdin: Readable.from([stdin]), write: (stream, text) => { out[stream] += text; } }, use ?? undefined);
  return { code, ...out };
}

afterEach(() => { calls.length = 0; vi.unstubAllGlobals(); });

test('list, schema and call print JSON on stdout with exit 0, and a refusal or bad use prints a reason on stderr with exit 1', async () => {
  expect(await run(['list'])).toEqual({ code: 0, stdout: '[{"name":"roadmap","description":"roadmap does a thing"},{"name":"files","description":"files does a thing"}]\n', stderr: '' });
  expect(JSON.parse((await run(['schema', 'files'])).stdout)).toEqual({ name: 'files', description: 'files does a thing', inputSchema: listing('files').inputSchema });
  expect(await run(['schema', 'nope'])).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('no tool nope is available') });

  expect(await run(['call', 'roadmap', '{"id":"s1"}'])).toEqual({ code: 0, stdout: '{"echoed":{"id":"s1"}}\n', stderr: '' });
  expect(await run(['call', 'roadmap'])).toMatchObject({ code: 0, stdout: '{"echoed":{}}\n' });
  expect(calls.map(({ args }) => args)).toEqual([{ id: 's1' }, {}]);
  expect(await run(['call', 'files'])).toEqual({ code: 1, stdout: '', stderr: 'files refused\n' });

  for (const args of [[], ['frobnicate'], ['schema'], ['call']]) expect(await run(args)).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('usage: relay-tool') });
});

test('call takes its JSON from stdin with "-", and refuses arguments that are not a JSON object before calling anything', async () => {
  expect(await run(['call', 'roadmap', '-'], {}, '{"id":"from-stdin"}')).toMatchObject({ code: 0, stdout: '{"echoed":{"id":"from-stdin"}}\n' });
  expect(await run(['call', 'roadmap', '{oops'])).toMatchObject({ code: 1, stderr: expect.stringContaining('not valid JSON') });
  expect(await run(['call', 'roadmap', '[1]'])).toMatchObject({ code: 1, stderr: expect.stringContaining('must be a JSON object') });
  expect(calls).toHaveLength(1);
});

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
