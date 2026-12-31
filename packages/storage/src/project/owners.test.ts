import { expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import { OwnersStore } from '../index';
import { withinBudget } from '../testing';
import { primaryLeadDb } from './fixture';

test('owners-store requires first approval and preserves rule lows through replacement and final removal', async () => {
  const db = primaryLeadDb();
  const store = new OwnersStore(plainConnection(db));
  const io = { id: 'io', job: 'Storage', paths: ['db/', 'files/'], protectedPatterns: ['open(', 'write('],
    pureRoots: [{ path: 'core/', forbiddenPatterns: ['fetch('] }] };
  const git = { id: 'git', job: 'Git', paths: ['git/'], protectedPatterns: ['open('], pureRoots: [] };
  const scan = (open: number, id = io.id) => new Map([
    [id, new Map([['open(', open], ['write(', 2]])], [git.id, new Map([['open(', 4]])],
  ]);
  const injected = { ...io, counts: [{ pattern: 'open(', current: 99, ceiling: 99 }] };
  expect(() => store.saveApproved(0, 'a', [], new Map())).toThrow(/at least one/);
  expect(() => store.saveApproved(0, 'a', [injected], scan(1))).toThrow(/unknown key/);
  expect(() => store.saveApproved(0, 'a', [io], new Map())).toThrow(/count/);
  expect(store.read()).toEqual({ configured: false, rev: 0, base: null, rows: [] });

  const saved = store.saveApproved(0, 'a', [io, git], scan(1));
  expect(saved.rows[0]).toEqual({ ...io, counts: [
    { pattern: 'open(', current: 1, ceiling: 1 }, { pattern: 'write(', current: 2, ceiling: 2 },
  ] });
  expect(() => store.saveApproved(0, 'a', [], new Map())).toThrow(/changed/);
  store.advance(1, 'a', 'b', scan(0));
  const increased = store.advance(1, 'b', 'c', scan(3));
  expect(store.advance(1, 'b', 'c', scan(0))).toEqual(increased);
  expect(() => store.advance(1, 'b', 'd', scan(0))).toThrow(/target changed/);
  expect(() => store.saveApproved(1, 'b', [], new Map())).toThrow(/changed/);

  const edited = { ...io, job: git.job, protectedPatterns: io.protectedPatterns.toReversed() };
  const rows = [{ ...git, job: io.job }, edited];
  db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON code_owners
    WHEN NEW.position = 1 BEGIN SELECT RAISE(ABORT, 'insert failed'); END`);
  expect(() => store.saveApproved(1, 'c', rows, scan(3))).toThrow('insert failed');
  expect(store.read()).toEqual(increased);
  db.exec('DROP TRIGGER fail_second');
  store.saveApproved(1, 'c', rows, scan(3));
  const snapshot = await withinBudget(db, { maxQueries: 1 }, conn => new OwnersStore(plainConnection(conn)).read());
  expect(snapshot.rows).toEqual([
    { ...rows[0], counts: [{ pattern: 'open(', current: 4, ceiling: 4 }] },
    { ...edited, counts: [{ pattern: 'write(', current: 2, ceiling: 2 }, { pattern: 'open(', current: 3, ceiling: 0 }] },
  ]);
  const replaced = store.saveApproved(2, 'c', [{ ...io, id: 'new', paths: io.paths.toReversed() }], scan(3, 'new'));
  expect(replaced.rows[0]?.counts[0]?.ceiling).toBe(0);
  expect(store.saveApproved(3, 'c', [], new Map())).toEqual({ configured: true, rev: 4, base: 'c', rows: [] });
});
