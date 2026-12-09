import { REVIEW_VERDICTS, type EngineToServer } from '@relay-v3/contract';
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
