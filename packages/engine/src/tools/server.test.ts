import { ALWAYS_LOAD_META, mcpInstructions, REVIEW_VERDICTS, TOOL_REGISTRY } from '@relay-v3/contract';
import { expect, test, describe } from 'vitest';
import { DISPATCH, dispatchProject } from '../acp/fixture';
import { ToolServer, verdictTool, type ToolCaller, serveLoopback } from '../index';
import type { ToolHandler } from './server';
import { composeTools } from './actions';
import { RuntimeStore } from '../pipeline/runtime';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { JsonRpcPeer } from '../acp/rpc';
import { ENGINE_VERSION } from '../version';
import { httpToolClient, runBridge, type ToolClient } from './bridge';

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
