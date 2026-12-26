import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, expect, test } from 'vitest';
import { rpc, testEngine } from './fixture';
import { searchRoadmap } from './roadmap-search';

const made: ReturnType<typeof testEngine>[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

const id = (kind: string, n: number): string => `00000000-0000-4000-8${kind}-${String(n).padStart(12, '0')}`;
const [LIVE, NO_CODE, ARCHIVED] = [1, 2, 3].map((n) => id('003', n));
const slice = (n: number): string => id('001', n);
/** A title substring match walks the live roadmap: its milestones by their partial index, never the archived ones. */
const allowScans = {
  milestones: 'live milestones only, in order, through the partial milestones_active_position index',
  found: 'the live candidates just numbered, filtered once',
  slices: 'standalone quick tasks only, through the partial slices_standalone index',
};

/** `LIVE` (M36) holds 30 slices; `NO_CODE` (a blank code), ahead of it, one; `ARCHIVED` (M35) one titled like the live ones. */
function seeded(): ReturnType<typeof testEngine> {
  const engine = testEngine();
  made.push(engine);
  const slices = Array.from({ length: 30 }, (_, i) => `('${slice(i + 1)}', '${LIVE}', 'Mention ${i + 1}', ${i + 1}, 'x', 1, 1)`);
  engine.conn.db.exec(`INSERT INTO milestones (id, code, title, position, archived_at, created_at, updated_at) VALUES
      ('${LIVE}', 'M36', 'Chat mentions', 2, NULL, 1, 1), ('${NO_CODE}', '', 'Follow M36/30 up 100%', 0, NULL, 1, 1), ('${ARCHIVED}', 'M35', 'Old mentions', 1, 5, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, spec_markdown, created_at, updated_at) VALUES ${slices.join(', ')},
      ('${slice(99)}', '${NO_CODE}', 'Unnumbered', 1, 'x', 1, 1), ('${slice(98)}', '${ARCHIVED}', 'Mention gone', 1, 'x', 1, 1);`);
  return engine;
}

test('code prefix hits rank first, archived milestones and their slices never show, and LIKE wildcards are literal', async () => {
  const engine = seeded();
  const { candidates } = await rpc(engine, 'roadmap.search', { query: ' m36/0 ' });
  expect(candidates.map((c) => c.code)).toEqual(['M36/01', 'M36/02', 'M36/03', 'M36/04', 'M36/05', 'M36/06', 'M36/07', 'M36/08', 'M36/09']);
  expect(candidates[6]).toEqual({ kind: 'slice', sliceId: slice(7), milestoneId: LIVE, code: 'M36/07', title: 'Mention 7' });

  // A title hit follows the code hits though its milestone comes first; the archived M35 and its slice are never offered.
  expect((await rpc(engine, 'roadmap.search', { query: 'M36/3' })).candidates).toEqual([
    { kind: 'slice', sliceId: slice(30), milestoneId: LIVE, code: 'M36/30', title: 'Mention 30' },
    { kind: 'milestone', milestoneId: NO_CODE, code: null, title: 'Follow M36/30 up 100%' },
  ]);
  expect((await rpc(engine, 'roadmap.search', { query: 'M35' })).candidates).toEqual([]);
  expect((await rpc(engine, 'roadmap.search', { query: 'gone' })).candidates).toEqual([]);
  expect((await rpc(engine, 'roadmap.search', { query: '0%' })).candidates.map((c) => c.milestoneId)).toEqual([NO_CODE]);
});

test('a search answers at most 20 rows in one statement through milestones_active_position, never reading plans', async () => {
  const engine = seeded();
  const { candidates } = await withinBudget(engine.conn.db, { maxQueries: 1, allowScans }, (db) =>
    searchRoadmap({ prepare: (sql) => db.prepare(sql) }, { query: '', limit: 500 }));
  expect(candidates).toHaveLength(20);
  // An empty query is plain roadmap order: the uncoded milestone and its slice lead, with no code made from a blank one.
  expect(candidates.slice(0, 3).map((c) => [c.milestoneId, c.code])).toEqual([[NO_CODE, null], [NO_CODE, null], [LIVE, 'M36']]);

  const statements: string[] = [];
  searchRoadmap({ prepare: (text) => { statements.push(text); return engine.conn.db.prepare(text); } }, { query: 'x' });
  expect(statements.join()).not.toContain('spec_markdown');
  const plan = engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${statements[0] ?? ''}`).all('x%', '%x%', 20) as { detail: string }[];
  expect(plan.map((row) => row.detail).join('\n')).toMatch(/USING INDEX milestones_active_position/);
});

test('standalone quick tasks are found by title with no milestone or code, after the roadmap, newest first', async () => {
  const engine = seeded();
  engine.conn.db.exec(`INSERT INTO slices (id, title, position, spec_markdown, created_at, updated_at) VALUES
    ('${slice(70)}', 'Mention older task', 0, 'x', 1, 2), ('${slice(71)}', 'Mention newer task', 0, 'x', 1, 3);`);
  const { candidates } = await rpc(engine, 'roadmap.search', { query: 'task' });
  expect(candidates).toEqual([
    { kind: 'slice', sliceId: slice(71), milestoneId: null, code: null, title: 'Mention newer task' },
    { kind: 'slice', sliceId: slice(70), milestoneId: null, code: null, title: 'Mention older task' },
  ]);
  const mixed = (await rpc(engine, 'roadmap.search', { query: 'Mention 1' })).candidates;
  expect(mixed.every((c) => c.milestoneId === LIVE)).toBe(true);
});
