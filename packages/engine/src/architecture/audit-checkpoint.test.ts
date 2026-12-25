import { expect, test } from 'vitest';
import { planIdOf, slotKey, type AuditHeader } from './audit-checkpoint';


test('names a plan and its slots by what they are given, never by place or the order objects were built in', () => {
  const route = { runner: 'work', model: 'opus' } as const;
  const own = (path: string, digest = 'd') => ({ kind: 'reader' as const, partId: null, files: [{ path, digest }] });
  const header: AuditHeader = {
    commitSha: 'a'.repeat(40), windowDays: 30, versions: { scanner: 1, blueprint: 1, planner: 1, prompt: 1, verifier: 1 },
    routes: { architect: route, reader: route }, profile: { sourceBytes: 1, promptBytes: 2 },
    passes: [own('a.ts'), own('b.ts'), { kind: 'structure' }], baseline: { findings: [], patterns: [] },
    priorIds: [], changedPaths: [], candidates: [],
  };
  expect(planIdOf({ ...header, routes: { reader: { model: 'opus', runner: 'work' }, architect: route } })).toBe(planIdOf(header));
  expect(planIdOf({ ...header, priorIds: ['k'] })).not.toBe(planIdOf(header));
  const key = slotKey(header, 0, []);
  expect(slotKey({ ...header, passes: [own('b.ts'), own('a.ts')] }, 1, [])).toBe(key);
  expect(slotKey({ ...header, passes: [own('a.ts', 'changed')] }, 0, [])).not.toBe(key);
  expect(slotKey({ ...header, versions: { ...header.versions, prompt: 2 } }, 0, [])).not.toBe(key);
  const reply = (why: string) => ({ route, reply: { findings: [], approaches: [], receipts: [why] } });
  expect(slotKey(header, 2, [reply('a')])).toBeNull();
  expect(slotKey(header, 2, [reply('a'), reply('b')])).not.toBe(slotKey(header, 2, [reply('a'), reply('c')]));
});
