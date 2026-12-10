import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
// Imported the way engine and server tests will import it.
import { buildSliceFixture, withinBudget } from '@relay-v3/storage/testing';

const SCHEMA = readFileSync(new URL('./standin-schema.sql', import.meta.url), 'utf8');

/** Holds the event loop for `ms` with work, not a timer. */
function blockFor(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) { /* busy */ }
}

test('the 300-slice fixture builds and a budgeted read over it runs in well under 2 seconds', async () => {
  const started = performance.now();
  const db = buildSliceFixture(SCHEMA);
  const rows = await withinBudget(db, { maxQueries: 1, maxLagP99Ms: 1000 }, (counted) =>
    counted.prepare('SELECT id FROM slices WHERE milestone_id = ? ORDER BY position').all('m03'));
  expect(rows).toHaveLength(30);
  expect(db.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 300 });
  expect(performance.now() - started).toBeLessThan(2000);
});

test('a read that scans a whole table fails until the table has its index', async () => {
  const db = buildSliceFixture(SCHEMA);
  const read = (counted: typeof db) => counted.prepare('SELECT id FROM slices WHERE title = ?').get('Slice 7');
  await expect(withinBudget(db, { maxQueries: 1 }, read)).rejects.toThrow(/full SCAN of slices/);
  await expect(withinBudget(db, { maxQueries: 1, allowScans: { slices: 'one-off report' } }, read)).resolves.toEqual({ id: 's007' });
  // A later statement of one exec, behind a comment, is checked as well.
  const batch = (counted: typeof db) => counted.exec("BEGIN; -- touch\nUPDATE slices SET position = position WHERE title = 'x'; COMMIT");
  await expect(withinBudget(db, { maxQueries: 1 }, batch)).rejects.toThrow(/full SCAN of slices in: -- touch/);
  db.exec('CREATE INDEX slices_title ON slices(title)');
  await expect(withinBudget(db, { maxQueries: 1 }, read)).resolves.toEqual({ id: 's007' });
});

test('work that runs more queries than its ceiling fails, naming the count and the ceiling', async () => {
  const db = buildSliceFixture(SCHEMA);
  const nPlusOne = (counted: typeof db) => {
    const milestones = counted.prepare('SELECT id FROM milestones WHERE id <= ? ORDER BY id').all('m03');
    const { all } = counted.prepare('SELECT id FROM slices WHERE milestone_id = ?'); // each call counts, not the read
    for (const { id } of milestones) all(id ?? null);
  };
  await expect(withinBudget(db, { maxQueries: 2 }, nPlusOne)).rejects.toThrow(/ran 4 queries, ceiling is 2/);
  await expect(withinBudget(db, { maxQueries: 4 }, nPlusOne)).resolves.toBeUndefined();
});

test('work that holds the event loop past its lag p99 limit fails, and work within it passes', async () => {
  const db = buildSliceFixture(SCHEMA);
  await expect(withinBudget(db, { maxQueries: 0, maxLagP99Ms: 20 }, () => blockFor(60))).rejects.toThrow(
    /event-loop lag p99 was \d+\.\d ms, limit is 20 ms/,
  );
  const yieldsThenBlock = async () => {
    for (let i = 0; i < 200; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    blockFor(60);
  };
  await expect(withinBudget(db, { maxQueries: 0, maxLagP99Ms: 20 }, yieldsThenBlock)).rejects.toThrow(/limit is 20 ms/);
  await expect(withinBudget(db, { maxQueries: 0, maxLagP99Ms: 1000 }, () => blockFor(5))).resolves.toBeUndefined();
});
