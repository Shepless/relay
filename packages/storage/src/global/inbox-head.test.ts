import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { GLOBAL_MIGRATIONS, migrate } from '../index';
import { migratedGlobalDb, plainConnection, storeAt } from './fixture';

type Item = Parameters<ReturnType<typeof storeAt>['inboxHead']['replace']>[1][number];

const item = (entityId: string, over: Partial<Item> = {}): Item => ({
  kind: 'question', entityId, bucket: 'activity', occurrence: '1', occurredAt: 1, title: entityId, subtitle: '',
  readAt: null, snoozedUntil: null, metaJson: null, ...over,
});
// Home reads every project's head at once; the cap keeps both tables to a few rows per project.
const allowScans = { inbox_head: 'every head, capped per project', inbox_head_meta: 'one row per project' };
const counts = { needs: 2, ready: 1, unread: 3 };
const addProject = (store: ReturnType<typeof storeAt>, id: string, position = 0): void =>
  store.projects.add({ id, name: id, path: `/w/${id}`, position });

test('039 adds the inbox head to a populated database without touching its projects', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 38));
  db.exec("INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES ('p1', 'A', '/w/a', 0, 1, 'A', 1)");
  const before = db.prepare('SELECT * FROM projects').all();

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(db.prepare('SELECT * FROM projects').all()).toEqual(before);
  expect(storeAt(db, { now: 0 }).inboxHead.listAll(0)).toEqual([]); // not reported yet, not an empty inbox
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('replace swaps one project\'s head whole, keeps the most important rows, and removal cascades', async () => {
  const db = migratedGlobalDb();
  const announced: (readonly [string, string | number])[] = [];

  await withinBudget(db, { maxQueries: 700, allowScans }, (counted) => {
    const store = storeAt(counted, { now: 0 }, announced);
    addProject(store, 'p1');
    addProject(store, 'p2', 1);
    store.inboxHead.replace('p2', [item('other')], counts, 5);

    const activity = Array.from({ length: 51 }, (_, i) => item(`a${i}`, { occurredAt: 100 + i }));
    const question = item('old-question', { bucket: 'needs_you', snoozedUntil: 900 });
    const card = item('card', { priority: 'high', badge: 'Question', canDismiss: false, canSnooze: true, alertKey: 'highQuestion', actions: [{ verb: 'open', label: 'Open' }] });
    expect(store.inboxHead.itemsOf('p1')).toEqual({ synced: false, items: [] });
    expect(store.inboxHead.replace('p1', [...activity, question, card], { ...counts, high: 1 }, 10)).toBe(true);
    const head = (now: number) => store.inboxHead.listAll(now).find((row) => row.projectId === 'p1')!;
    const ids = (now: number): string[] => head(now).items.map((row) => row.entityId);
    expect(ids(899)).toHaveLength(51); // High rows sit beside the cap of the rest
    expect(ids(899)).not.toContain('a0');
    expect(ids(900)).toContain('old-question');
    expect(head(0).counts).toEqual({ ...counts, high: 1 });
    expect(head(0).items.find((row) => row.entityId === 'card')).toEqual(card);
    expect(store.inboxHead.itemsOf('p1').items.filter((row) => row.priority === 'high').map((row) => row.entityId).sort()).toEqual(['card', 'old-question']);
    expect(store.inboxHead.dueItems(899)).toEqual([]);
    expect(store.inboxHead.dueItems(900)).toMatchObject([{ projectId: 'p1', entityId: 'old-question' }]);

    // the High rows have their own cap
    const many = Array.from({ length: 201 }, (_, i) => item(`h${i}`, { priority: 'high', occurredAt: i }));
    store.inboxHead.replace('p1', [...many, ...activity], counts, 11);
    expect(store.inboxHead.itemsOf('p1').items.filter((row) => row.priority === 'high')).toHaveLength(200);
    expect(ids(0)).toHaveLength(250);
    store.inboxHead.replace('p1', [...activity, question], counts, 12);

    // a failing replace leaves the last head standing
    expect(() => store.inboxHead.replace('p1', [item('x'), item('x')], { needs: 0, ready: 0, unread: 0 }, 20)).toThrow(/UNIQUE/);
    expect(ids(900)).toHaveLength(51);

    expect(store.inboxHead.replace('p1', [], { needs: 0, ready: 0, unread: 0 }, 30)).toBe(true);
    expect(ids(900)).toEqual([]);
    expect(store.inboxHead.replace('gone', [item('x')], counts, 30)).toBe(false);

    announced.length = 0;
    expect(store.projects.remove('p2')).toBe(true);
    expect(store.inboxHead.listAll(0).map((head) => head.projectId)).toEqual(['p1']);
  });
  expect(announced).toEqual([['projects', 'p2']]);
  expect(db.prepare("SELECT count(*) AS n FROM inbox_head WHERE project_id = 'p2'").get()).toEqual({ n: 0 });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('a stale mark keeps the rows until the next sync, and the earliest future wake time is found by its index', () => {
  const db = migratedGlobalDb();
  const announced: (readonly [string, string | number])[] = [];
  const store = storeAt(db, { now: 0 }, announced);
  addProject(store, 'p1');
  addProject(store, 'p2', 1);
  store.inboxHead.replace('p1', [item('a', { snoozedUntil: 300 }), item('b', { snoozedUntil: 200 }), item('c')], counts, 10);
  announced.length = 0;

  store.inboxHead.markStale('p1');
  store.inboxHead.markStale('p1');
  store.inboxHead.markStale('p2'); // crashed before it ever synced
  store.inboxHead.markStale('gone');
  expect(announced).toEqual([['inbox_head', 'p1'], ['inbox_head', 'p2']]);
  expect(store.inboxHead.listAll(0)).toEqual([
    { projectId: 'p1', syncedAt: 10, stale: true, counts, items: [item('c', { priority: 'low' })] },
    { projectId: 'p2', syncedAt: null, stale: true, counts: { needs: 0, ready: 0, unread: 0 }, items: [] },
  ]);
  store.inboxHead.replace('p1', [item('a', { snoozedUntil: 300 }), item('b', { snoozedUntil: 200 })], counts, 20);
  expect(store.inboxHead.listAll(0)[0]).toMatchObject({ syncedAt: 20, stale: false });

  expect(store.inboxHead.earliestSnooze(0)).toBe(200);
  expect(store.inboxHead.earliestSnooze(200)).toBe(300);
  expect(store.inboxHead.earliestSnooze(300)).toBeNull();
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT MIN(snoozed_until) FROM inbox_head WHERE snoozed_until IS NOT NULL AND snoozed_until > 0').all() as { detail: string }[];
  expect(plan.map(({ detail }) => detail)).toEqual([expect.stringMatching(/USING COVERING INDEX inbox_head_snoozed/)]);
});
