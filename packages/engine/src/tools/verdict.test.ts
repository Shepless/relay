import { expect, test } from 'vitest';
import { DISPATCH, dispatchProject } from '../acp/fixture';
import { ToolServer, verdictTool } from '../index';

const LOOKS = [{ file: 'src/a.ts', line: 3, note: 'new branch' }, { file: 'src/b.ts', note: 'moved' }];

test('verdict keeps up to 5 lookClosely hunks on the dispatch, replaces them on a later verdict, and refuses a malformed or sixth one', async () => {
  const conn = dispatchProject('review');
  const server = new ToolServer({ verdict: verdictTool(conn, () => 7) });
  const token = server.grant({ role: 'worker', sessionId: 'w', dispatchId: DISPATCH });
  const stored = (): unknown => conn.prepare("SELECT json_extract(config_json, '$.lookClosely') AS looks FROM step_dispatches WHERE id = ?").get(DISPATCH);

  expect(await server.call(token, 'verdict', { verdict: 'approve', lookClosely: LOOKS })).toMatchObject({ ok: true });
  expect(JSON.parse((stored() as { looks: string }).looks)).toEqual(LOOKS);

  expect(await server.call(token, 'verdict', { verdict: 'approve' })).toMatchObject({ ok: true });
  expect(stored()).toEqual({ looks: null });

  const sixth = Array.from({ length: 6 }, (_, at) => ({ file: `f${at}.ts`, note: 'n' }));
  for (const lookClosely of [sixth, [{ file: 'a.ts' }], [{ file: 'a.ts', note: 'n', line: 0 }]]) {
    expect(await server.call(token, 'verdict', { verdict: 'approve', lookClosely })).toMatchObject({ ok: false });
  }
});
