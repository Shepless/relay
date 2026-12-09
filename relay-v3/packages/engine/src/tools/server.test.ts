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
const REPORT = { outcome: 'succeeded', summary: 'Done.' };

test('default-deny: a worker is listed and runs its role\'s tools served here, and audience, unknown tools and tokens are refused', async () => {
  const server = new ToolServer({ report_done: answer, knowledge_read: answer, workers: answer });
  const token = server.grant(worker());

  expect(server.list(token)?.map(({ name }) => name).sort()).toEqual(['knowledge_read', 'report_done']);
  expect(await server.call(token, 'report_done', REPORT)).toEqual({ ok: true, value: 'done' });
  expect(await server.call(token, 'knowledge_read', { action: 'pack', pack: 'v3' })).toEqual({ ok: true, value: 'done' });
  expect(await server.call(token, 'workers', { action: 'create_run', objective: 'x' })).toEqual({ ok: false, error: 'workers is not given to a worker', unknownTool: true });
  expect(await server.call(token, 'shell', {})).toEqual({ ok: false, error: 'there is no tool named shell', unknownTool: true });

  server.revoke(token);
  expect(await server.call(token, 'report_done', REPORT)).toMatchObject({ ok: false });
  expect(server.list('forged')).toBeNull();
  expect(() => new ToolServer({ shell: answer })).toThrow(/shell/);
});

test('a legacy tool name is called as the domain tool it became, with its arguments translated, though never listed; investigation_save is gone', async () => {
  const server = new ToolServer({ knowledge_read: echo, slice_run: echo, preview: echo, git_tidy: echo });
  const token = server.grant(lead());

  expect(server.list(token)?.map(({ name }) => name).sort()).toEqual(['git_tidy', 'knowledge_read', 'preview', 'slice_run']);
  expect(await server.call(token, 'knowledge_get', { pack: 'v3' })).toEqual({ ok: true, value: { action: 'pack', pack: 'v3' } });
  expect(await server.call(token, 'failure_settle', { action: 'switch', sliceId: 's-1' })).toEqual({ ok: true, value: { action: 'settle', decision: 'switch', sliceId: 's-1' } });
  expect(await server.call(token, 'slice_mark', { sliceId: 's-1', as: 'not_done', reason: 'Plan changed' }))
    .toEqual({ ok: true, value: { action: 'put_back', sliceId: 's-1', reason: 'Plan changed' } });
  expect(await server.call(token, 'backup_restore', { backup: 'b1' })).toEqual({ ok: true, value: { action: 'restore', backupId: 'b1' } });
  // git_tidy kept its name: its old `do` call and its new `action` call are both taken
  expect(await server.call(token, 'git_tidy', { do: 'remove_copy', copy: 'w1' })).toEqual({ ok: true, value: { action: 'remove_copy', copyId: 'w1' } });
  expect(await server.call(token, 'git_tidy', { action: 'commit_first' })).toEqual({ ok: true, value: { action: 'commit_first' } });
  // a legacy name of a tool not served here is refused as the new tool's
  expect(await server.call(token, 'slice_save', { title: 'A', plan: 'B' })).toEqual({ ok: false, error: 'slice is not available in this engine', unknownTool: true });
  expect(await server.call(token, 'investigation_save', { milestoneId: 'm-1' })).toEqual({ ok: false, error: 'there is no tool named investigation_save', unknownTool: true });
});

test('a role is shown, and held to, only the actions it may call, with the fields they use; Lead is shown them all', async () => {
  const server = new ToolServer({ preview: echo, artifact: echo });
  const [asLead, asWorker] = [server.grant(lead()), server.grant(worker())];
  const listed = (token: string, name: string) => server.list(token)?.find((tool) => tool.name === name)?.inputSchema;

  expect(listed(asLead, 'preview')).toEqual({ ...TOOL_REGISTRY.preview?.inputSchema, oneOf: undefined });
  expect(listed(asWorker, 'preview')).toMatchObject({ properties: { action: { enum: ['exec'] } }, required: ['action'] });
  expect(Object.keys(listed(asWorker, 'preview')?.properties ?? {}).sort()).toEqual(['action', 'command', 'service']);
  expect((listed(asWorker, 'artifact')?.properties?.action?.enum ?? []).slice().sort()).toEqual(['save_design', 'write_report']);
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

test('the listing carries each tool\'s title and MCP hints and leaves out the top-level oneOf, which every call is still held to', async () => {
  const server = new ToolServer({ workflow: answer, report_done: answer });
  const token = server.grant(lead());
  const [listed] = server.list(token) ?? [];
  const { title, annotations, inputSchema } = TOOL_REGISTRY.workflow!;
  expect(listed).toEqual({
    name: 'workflow', description: expect.any(String), annotations: { title, ...annotations },
    inputSchema: { type: 'object', properties: inputSchema.properties, required: ['action'], additionalProperties: false },
  });
  expect(await server.call(token, 'workflow', { action: 'save' })).toMatchObject({ ok: false, error: expect.stringContaining('expected exactly one of action "save" with workflow') });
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
  const server = new ToolServer({ ask_user: answer, report_done: answer, knowledge_read: answer, slice: answer, artifact: answer });
  const metaOf = (token: string) => Object.fromEntries((server.list(token) ?? []).map((tool) => [tool.name, tool._meta]));
  const asLead = server.grant(lead());
  const builder = server.grant(worker());

  expect(server.instructions(asLead)).toBe(mcpInstructions({ role: 'lead' }));
  expect(server.instructions(builder)).toBe(mcpInstructions({ role: 'worker' }));
  expect(server.instructions('forged')).toBeNull();
  // artifact is core to a worker but secondary to Lead; ask_user the other way round
  expect(metaOf(asLead)).toEqual({ ask_user: ALWAYS_LOAD_META, knowledge_read: undefined, slice: ALWAYS_LOAD_META, artifact: undefined });
  expect(metaOf(builder)).toEqual({ ask_user: undefined, report_done: ALWAYS_LOAD_META, knowledge_read: undefined, artifact: ALWAYS_LOAD_META });
  expect(server.list(builder)?.find((tool) => tool.name === 'knowledge_read')).not.toHaveProperty('_meta');
});
