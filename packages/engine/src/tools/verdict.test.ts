import { expect, test } from 'vitest';
import { DISPATCH, dispatchProject } from '../acp/fixture';
import { RuntimeStore } from '../pipeline/runtime';
import { ToolServer, verdictTool } from '../index';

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
