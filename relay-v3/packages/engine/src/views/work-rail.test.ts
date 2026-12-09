import { viewPatch, type EngineToServer, type MilestoneId, type SliceId, type ViewPatch } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, expect, test } from 'vitest';
import { testEngine } from './fixture';
import { workRailSource } from './work-rail';

const made: ReturnType<typeof testEngine>[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

const slice = (n: number) => `00000000-0000-4000-8001-${String(n).padStart(12, '0')}` as SliceId;
const [M1, M2] = [1, 2].map((n) => `00000000-0000-4000-8003-${String(n).padStart(12, '0')}` as MilestoneId) as [MilestoneId, MilestoneId];

type Rail = Extract<ViewPatch['view'], { name: 'workRail' }>['value'];
const settle = (): Promise<void> => new Promise(setImmediate);
const rails = (sent: EngineToServer[]): Rail[] => sent.flatMap((message) => {
  const view = message.type === 'view.patch' ? viewPatch.parse(message).view : null;
  return view?.name === 'workRail' ? [view.value] : [];
});
const ids = (list: readonly { sliceId: SliceId }[]): SliceId[] => list.map((row) => row.sliceId);

interface Row { n: number; state: string; updatedAt: number; queuedSeq?: number; hold?: string; milestone?: MilestoneId }

function engineWith(rows: readonly Row[]): ReturnType<typeof testEngine> {
  const engine = testEngine();
  made.push(engine);
  engine.conn.db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES
    ('${M1}', 'M1', 'Rail', 1, 1, 1), ('${M2}', NULL, 'Later', 2, 1, 1);`);
  const insert = engine.conn.db.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, workflow_slug, queued_seq,
    hold_code, hold_message, hold_since, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'feature', ?, ?, ?, ?, 1, ?)`);
  engine.conn.db.exec('BEGIN');
  for (const { n, state, updatedAt, queuedSeq, hold, milestone } of rows) {
    insert.run(slice(n), milestone ?? M1, `Slice ${n}`, n, state, queuedSeq ?? null, hold ?? null, hold ? 'held' : null, hold ? 5 : null, updatedAt);
  }
  engine.conn.db.exec('COMMIT');
  return engine;
}

test('the rail lists running and held slices, the queue in queue order and the 4 last finished, each with its milestone', () => {
  const engine = engineWith([
    { n: 1, state: 'active', updatedAt: 30 },
    { n: 2, state: 'active', updatedAt: 20, hold: 'waiting_owner', milestone: M2 },
    { n: 3, state: 'queued', updatedAt: 10, hold: 'stopped' },
    { n: 4, state: 'planned', updatedAt: 40, hold: 'stopped' },
    { n: 5, state: 'planned', updatedAt: 50 },
    { n: 6, state: 'queued', updatedAt: 60, queuedSeq: 2 },
    { n: 7, state: 'queued', updatedAt: 70, queuedSeq: 1 },
    ...[8, 9, 10, 11, 12].map((n) => ({ n, state: n % 2 ? 'completed' : 'released', updatedAt: n })),
  ]);
  const rail = workRailSource(engine.conn).load();
  expect(ids(rail.active)).toEqual([slice(3), slice(2), slice(1), slice(4)]);
  expect(ids(rail.queued)).toEqual([slice(7), slice(6)]);
  expect(ids(rail.recent)).toEqual([slice(12), slice(11), slice(10), slice(9)]);
  expect(rail.active[1]).toEqual({
    sliceId: slice(2), milestoneId: M2, milestoneCode: null, milestoneTitle: 'Later', title: 'Slice 2', state: 'active',
    hold: { code: 'waiting_owner', reason: 'held', since: 5 }, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', queuedSeq: null, updatedAt: 20,
  });
});

test('at 100x history the rail loads in 1 indexed statement under 5 ms, at most 50 queued and 4 finished', async () => {
  const rows: Row[] = Array.from({ length: 10_000 }, (_, i) => {
    const n = i + 1;
    if (n <= 3) return { n, state: 'active', updatedAt: n };
    if (n <= 200) return { n, state: 'queued', updatedAt: n, queuedSeq: n };
    if (n <= 2_000) return { n, state: 'planned', updatedAt: n };
    return { n, state: n % 2 ? 'completed' : 'released', updatedAt: n };
  });
  const engine = engineWith(rows);
  const allowScans = { s: 'only the finished arm walks slices_done_recent in order, stopping at its LIMIT (asserted below)' };
  const statements: string[] = [];
  const rail = await withinBudget(engine.conn.db, { maxQueries: 1, allowScans }, (db) => workRailSource({
    prepare: (sql) => {
      statements.push(sql);
      return db.prepare(sql);
    },
  }).load());
  const plan = statements.flatMap((sql) => (engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail));
  expect(plan.filter((detail) => /^SCAN s\b/.test(detail))).toEqual(['SCAN s USING INDEX slices_done_recent']);
  expect(plan.filter((detail) => detail.includes('TEMP B-TREE'))).toEqual([]);
  expect([rail.active.length, rail.queued.length, rail.recent.length]).toEqual([3, 50, 4]);
  expect(ids(rail.recent)).toEqual([slice(10_000), slice(9_999), slice(9_998), slice(9_997)]);

  const source = workRailSource(engine.conn);
  let best = Infinity;
  for (let run = 0; run < 5; run++) {
    const started = performance.now();
    source.load();
    best = Math.min(best, performance.now() - started);
  }
  expect(best).toBeLessThan(5);
});

test('editing a planned slice pushes nothing; a shown slice changing pushes the rail once', async () => {
  const engine = engineWith([{ n: 1, state: 'active', updatedAt: 1 }, { n: 2, state: 'planned', updatedAt: 2 }]);
  await engine.session.receive({ type: 'view.sub', subId: 'rail', view: { name: 'workRail', projectId: 'p' } });
  expect(rails(engine.sent)).toHaveLength(1);

  const { conn } = engine;
  const edit = (sql: string): void => conn.transaction(() => {
    conn.prepare(sql).run(slice(2));
    conn.changed('slices', slice(2));
  });
  edit(`UPDATE slices SET title = 'Renamed', updated_at = 3 WHERE id = ?`);
  await settle();
  expect(rails(engine.sent)).toHaveLength(1);

  edit(`UPDATE slices SET state = 'queued', queued_seq = 1, updated_at = 4 WHERE id = ?`);
  await settle();
  const pushed = rails(engine.sent);
  expect(pushed).toHaveLength(2);
  expect(ids(pushed[1]?.queued ?? [])).toEqual([slice(2)]);
});
