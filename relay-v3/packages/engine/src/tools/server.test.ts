import { ALWAYS_LOAD_META, mcpInstructions, REVIEW_VERDICTS, TOOL_REGISTRY, type EngineToServer } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { DISPATCH, dispatchProject } from '../acp/fixture';
import { PreviewForwarder, ToolServer, verdictTool, type ToolCaller } from '../index';

const worker = (): ToolCaller => ({ role: 'worker', sessionId: 'w', dispatchId: DISPATCH });
const answer = (): string => 'done';
const REPORT = { outcome: 'succeeded', summary: 'Done.' };

test('default-deny: a worker is listed and runs its role\'s tools served here, and audience, unknown tools and tokens are refused', async () => {
  const server = new ToolServer({ report_done: answer, knowledge_get: answer, run_create: answer });
  const token = server.grant(worker());

  expect(server.list(token)?.map(({ name }) => name).sort()).toEqual(['knowledge_get', 'report_done']);
  expect(await server.call(token, 'report_done', REPORT)).toEqual({ ok: true, value: 'done' });
  expect(await server.call(token, 'knowledge_get', { pack: 'v3' })).toEqual({ ok: true, value: 'done' });
  expect(await server.call(token, 'run_create', {})).toEqual({ ok: false, error: 'run_create is not given to a worker', unknownTool: true });
  expect(await server.call(token, 'shell', {})).toEqual({ ok: false, error: 'there is no tool named shell', unknownTool: true });

  server.revoke(token);
  expect(await server.call(token, 'report_done', REPORT)).toMatchObject({ ok: false });
  expect(server.list('forged')).toBeNull();
  expect(() => new ToolServer({ shell: answer })).toThrow(/shell/);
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

test('preview_* tools are forwarded over IPC and answered by the server\'s reply', async () => {
  const sent: EngineToServer[] = [];
  const preview = new PreviewForwarder((message) => sent.push(message));
  const server = new ToolServer(preview.handlers());
  const token = server.grant(worker());

  const call = server.call(token, 'preview_logs', { service: 'web', lines: 5 });
  expect(sent).toEqual([{ type: 'preview.command', callId: 1, command: { tool: 'logs', input: { service: 'web', lines: 5 } } }]);
  preview.receive({ type: 'preview.answer', callId: 1, answer: { tool: 'logs', output: { lines: ['ready'] } } });
  expect(await call).toEqual({ ok: true, value: { lines: ['ready'] } });

  expect(await server.call(token, 'preview_logs', { lines: 0 })).toMatchObject({ ok: false });
  expect(sent).toHaveLength(1);
});

test('the listing carries each tool\'s title and MCP hints and leaves out the top-level oneOf, which every call is still held to', async () => {
  const server = new ToolServer({ workflow_save: answer, report_done: answer });
  const lead = server.grant({ role: 'lead', sessionId: 'l', dispatchId: null });
  const [listed] = server.list(lead) ?? [];
  const { title, annotations, inputSchema } = TOOL_REGISTRY.workflow_save!;
  expect(listed).toEqual({
    name: 'workflow_save', description: expect.any(String), annotations: { title, ...annotations },
    inputSchema: { type: 'object', properties: inputSchema.properties, additionalProperties: false },
  });
  expect(await server.call(lead, 'workflow_save', {})).toMatchObject({ ok: false, error: expect.stringContaining('expected exactly one of workflow | reset') });
});

test('a call is held to the schema its session is shown: a builder\'s report_done refuses a review\'s fields with the fields it takes', async () => {
  const server = new ToolServer({ report_done: answer });
  const outcome = await server.call(server.grant(worker()), 'report_done', { ...REPORT, verdict: 'approved', file: ['a.ts'] });
  expect(outcome).toEqual({ ok: false, error: [
    'report_done was called with invalid arguments:',
    '- verdict: unknown field',
    '- file: unknown field (did you mean "files"?)',
    'report_done takes these fields:',
    '  outcome (required): "succeeded" | "failed"',
    '  summary (required): string',
    '  files: array of string',
    '  changes: array of object',
    '  doesNow: string',
  ].join('\n') });
});

test('a session is given its role\'s instructions, and only its role\'s core tools are listed with the alwaysLoad _meta', () => {
  const server = new ToolServer({ ask_user: answer, report_done: answer, knowledge_get: answer, slice_save: answer, write_report: answer });
  const metaOf = (token: string) => Object.fromEntries((server.list(token) ?? []).map((tool) => [tool.name, tool._meta]));
  const lead = server.grant({ role: 'lead', sessionId: 'l', dispatchId: null });
  const builder = server.grant(worker());

  expect(server.instructions(lead)).toBe(mcpInstructions({ role: 'lead' }));
  expect(server.instructions(builder)).toBe(mcpInstructions({ role: 'worker' }));
  expect(server.instructions('forged')).toBeNull();
  // write_report is core to a worker but secondary to Lead; ask_user the other way round
  expect(metaOf(lead)).toEqual({ ask_user: ALWAYS_LOAD_META, knowledge_get: undefined, slice_save: ALWAYS_LOAD_META, write_report: undefined });
  expect(metaOf(builder)).toEqual({ ask_user: undefined, report_done: ALWAYS_LOAD_META, knowledge_get: undefined, write_report: ALWAYS_LOAD_META });
  expect(server.list(builder)?.find((tool) => tool.name === 'knowledge_get')).not.toHaveProperty('_meta');
});
