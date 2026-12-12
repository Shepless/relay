import { ALWAYS_LOAD_META, mcpInstructions, REVIEW_VERDICTS, TOOL_REGISTRY } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { DISPATCH, dispatchProject } from '../acp/fixture';
import { ToolServer, verdictTool, type ToolCaller } from '../index';
import type { ToolHandler } from './server';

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
