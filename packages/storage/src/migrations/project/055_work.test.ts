import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';
import { createLocalItem, editLocalItem, listOpenLocalItems, readLocalItem, setLocalItemClosed } from '../../project/local-items';
import { insertWorkLink, linkForOwner, linksForItem } from '../../project/work-links';

const plan = (db: ReturnType<typeof migratedProjectDb>, query: string): string => JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${query}`).all());

test('the Local backlog and work links arrive empty on a populated database, link to exactly one owner, follow it when it is deleted, and use indexes', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 54));
  seedProject(db);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  const conn = plainConnection(db);
  expect(db.prepare('SELECT (SELECT count(*) FROM local_items) + (SELECT count(*) FROM work_links) AS n').get()).toEqual({ n: 0 });
  expect(db.prepare('SELECT count(*) AS n FROM milestones').get()).toEqual({ n: 1 });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  createLocalItem(conn, { id: 'a', title: 'First' }, 1);
  createLocalItem(conn, { id: 'b', title: 'Second', body: 'text' }, 2);
  expect(() => createLocalItem(conn, { id: 'c', title: '' }, 3)).toThrow(/CHECK/);
  expect(editLocalItem(conn, 'a', 2, { title: 'x', body: '' }, 4)).toBe(false);
  expect(editLocalItem(conn, 'a', 1, { title: 'First!', body: '' }, 4)).toBe(true);
  expect(setLocalItemClosed(conn, 'a', true, 5)).toBe(true);
  expect(setLocalItemClosed(conn, 'a', true, 6)).toBe(false);
  expect(readLocalItem(conn, 'a')).toMatchObject({ title: 'First!', rev: 3, closedAt: 5 });
  expect(listOpenLocalItems(conn, 10).map((i) => i.id)).toEqual(['b']);
  expect(plan(db, 'SELECT id FROM local_items WHERE closed_at IS NULL ORDER BY created_at, id')).toContain('local_items_open');

  db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('c1', 'Pair', 'claude', 'open', 1, 1)");
  db.exec("INSERT INTO worktree_sessions (session_id, created_at) VALUES ('c1', 1)");
  const base = { source: 'local', namespace: '', remoteId: 'b', kind: 'plan', requestDigest: 'd' };
  insertWorkLink(conn, { ...base, id: 'l1', requestId: 'r1', owner: { sliceId: 's2' } }, 7);
  insertWorkLink(conn, { ...base, id: 'l2', requestId: 'r2', kind: 'pairing', owner: { sessionId: 'c1' } }, 8);
  expect(() => insertWorkLink(conn, { ...base, id: 'l3', requestId: 'r1', owner: { milestoneId: 'm1' } }, 9)).toThrow(/UNIQUE/);
  expect(() => insertWorkLink(conn, { ...base, id: 'l4', requestId: 'r4', owner: { sliceId: 'nope' } }, 9)).toThrow(/FOREIGN KEY/);
  const insert = "INSERT INTO work_links (id, kind, source, namespace, remote_id, request_id, request_digest, created_at, slice_id, milestone_id) VALUES ('x', 'plan', 'local', '', 'b', 'rx', 'd', 1, ?, ?)";
  expect(() => db.prepare(insert).run(null, null)).toThrow(/CHECK/);
  expect(() => db.prepare(insert).run('s2', 'm1')).toThrow(/CHECK/);

  expect(linksForItem(conn, { source: 'local', namespace: '', remoteId: 'b' }).map((l) => l.id)).toEqual(['l2', 'l1']);
  expect(linkForOwner(conn, { sessionId: 'c1' })?.id).toBe('l2');
  expect(plan(db, "SELECT 1 FROM work_links WHERE source = 'local' AND namespace = '' AND remote_id = 'b'")).toContain('work_links_key');
  for (const [column, index] of [['slice_id', 'work_links_slice'], ['session_id', 'work_links_session'], ['milestone_id', 'work_links_milestone']] as const) {
    expect(plan(db, `SELECT 1 FROM work_links WHERE ${column} = 'v'`)).toContain(index);
  }

  db.exec("DELETE FROM sessions WHERE id = 'c1'; DELETE FROM slice_dependencies; DELETE FROM slices WHERE id = 's2'");
  expect(db.prepare('SELECT count(*) AS n FROM work_links').get()).toEqual({ n: 0 });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  db.close();
});
