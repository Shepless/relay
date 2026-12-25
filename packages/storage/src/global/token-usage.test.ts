import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

const NOW = Date.UTC(2026, 11, 14, 12);
const DAY = '2026-12-14';

function bucket(over: Partial<Record<string, string | number>> = {}) {
  return {
    dayUtc: DAY, subscriptionId: 's1', runner: 'claude', model: 'opus', role: 'lead' as const, turns: 1, inputTokens: 100,
    cacheReadTokens: 300, cacheWriteTokens: 0, cacheDenomTokens: 400, outputTokens: 50, costUsd: 0.5, partialTurns: 0, ...over,
  };
}

function setup() {
  const db = migratedGlobalDb();
  db.prepare("INSERT INTO projects (id, name, title, path, position, created_at, updated_at) VALUES ('p1', 'Alpha', 'Alpha', '/w/a', 1, 1, 1)").run();
  return { db, store: storeAt(db, { now: NOW }) };
}

const inflight = (db: ReturnType<typeof setup>['db']) => db.prepare('SELECT COUNT(*) AS n FROM token_usage_inflight_turns').get();

test('out-of-order, replayed and backfilled turns are each counted exactly once and leave no inflight rows', () => {
  const { db, store } = setup();
  expect(store.tokenUsage.recordTurn('p1', { turnId: 102, minActiveTurnId: 101, bucket: bucket() })).toBe(true);
  expect(store.tokenUsage.watermark('p1')).toEqual({ lastTurnId: 100, alreadyCountedTurnIds: [102] });
  expect(store.tokenUsage.recordTurn('p1', { turnId: 102, minActiveTurnId: 101, bucket: bucket() })).toBe(false);
  expect(store.tokenUsage.recordTurn('p1', { turnId: 101, minActiveTurnId: null, bucket: bucket() })).toBe(true);
  expect(store.tokenUsage.watermark('p1')).toEqual({ lastTurnId: 102, alreadyCountedTurnIds: [] });
  expect(store.tokenUsage.recordTurn('p1', { turnId: 101, minActiveTurnId: null, bucket: bucket() })).toBe(false);

  // A crash-recovery backfill: a chunk below the watermark is ignored, each newer one lands once and moves it.
  expect(store.tokenUsage.applyBackfill('p1', { upToTurnId: 102, buckets: [bucket()] })).toBe(false);
  expect(store.tokenUsage.applyBackfill('p1', { upToTurnId: 105, buckets: [bucket({ turns: 2 })] })).toBe(true);
  expect(store.tokenUsage.watermark('p1').lastTurnId).toBe(105);
  expect(store.tokenUsage.applyBackfill('p1', { upToTurnId: 110, buckets: [bucket()] })).toBe(true);
  // the same chunks again, as after a backfill cut short and sent anew from its start
  expect(store.tokenUsage.applyBackfill('p1', { upToTurnId: 105, buckets: [bucket({ turns: 2 })] })).toBe(false);
  expect(store.tokenUsage.applyBackfill('p1', { upToTurnId: 110, buckets: [bucket()] })).toBe(false);

  expect(store.tokenUsage.summary(7).totals).toMatchObject({ turns: 5, inputTokens: 400, outputTokens: 200, costUsd: 2 });
  expect(inflight(db)).toEqual({ n: 0 });
});

test('resetWatermark forgets a project\'s ledger, watermark and inflight turns, and only its own', () => {
  const { db, store } = setup();
  db.prepare("INSERT INTO projects (id, name, title, path, position, created_at, updated_at) VALUES ('p2', 'Beta', 'Beta', '/w/b', 2, 1, 1)").run();
  store.tokenUsage.recordTurn('p1', { turnId: 5, minActiveTurnId: 3, bucket: bucket() });
  store.tokenUsage.recordTurn('p2', { turnId: 5, minActiveTurnId: null, bucket: bucket() });
  store.tokenUsage.resetWatermark('p1');
  expect(store.tokenUsage.watermark('p1')).toEqual({ lastTurnId: 0, alreadyCountedTurnIds: [] });
  expect(store.tokenUsage.summary(7).byProject).toMatchObject([{ projectId: 'p2', turns: 1 }]);
  expect(store.tokenUsage.watermark('p2').lastTurnId).toBe(5);
  // a restored database whose turn ids restart below the old watermark is counted again from the start
  expect(store.tokenUsage.recordTurn('p1', { turnId: 2, minActiveTurnId: null, bucket: bucket() })).toBe(true);
});

test('summary groups by subscription, model, project, role and zero-filled day, with an honest cache hit rate', async () => {
  const { db, store } = setup();
  db.prepare("INSERT INTO subscriptions (id, label, provider_key, launch_command) VALUES ('s1', 'Claude Max', 'claude', 'claude')").run();
  store.tokenUsage.recordTurn('p1', { turnId: 1, minActiveTurnId: null, bucket: bucket() });
  store.tokenUsage.recordTurn('p1', { turnId: 2, minActiveTurnId: null, bucket: bucket({ role: 'delivery', model: '', cacheReadTokens: 0, cacheDenomTokens: 0, partialTurns: 1 }) });
  store.tokenUsage.recordTurn('p1', { turnId: 3, minActiveTurnId: null, bucket: bucket({ dayUtc: '2026-12-01' }) });

  const week = store.tokenUsage.summary(7);
  expect(week.sinceDayUtc).toBe('2026-12-08');
  expect(week.daily.map((d) => d.dayUtc)).toEqual(['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', DAY]);
  expect(week.daily[0]).toMatchObject({ turns: 0, cacheHitRate: null, bySubscription: [] });
  expect(week.totals).toMatchObject({ turns: 2, partialTurns: 1, cacheHitRate: 0.75 });
  expect(week.byRole.map((r) => [r.role, r.cacheHitRate])).toEqual([['delivery', null], ['lead', 0.75]]);
  expect(week.byProject).toMatchObject([{ projectId: 'p1', projectName: 'Alpha', turns: 2 }]);
  expect(week.bySubscription[0]).toMatchObject({ label: 'Claude Max', providerKey: 'claude', byModel: [{ model: null }, { model: 'opus' }] });
  expect(store.tokenUsage.summary(30).totals.turns).toBe(3);

  const noCache = setup();
  noCache.store.tokenUsage.recordTurn('p1', { turnId: 1, minActiveTurnId: null, bucket: bucket({ cacheReadTokens: 0, cacheDenomTokens: 0 }) });
  expect(noCache.store.tokenUsage.summary(7).totals.cacheHitRate).toBeNull();

  // a day's per-subscription split carries cache writes, so a stacked chart of it sums to the whole prompt
  const written = setup();
  written.store.tokenUsage.recordTurn('p1', { turnId: 1, minActiveTurnId: null, bucket: bucket({ cacheWriteTokens: 25 }) });
  expect(written.store.tokenUsage.summary(7).daily.at(-1)?.bySubscription).toEqual([{ subscriptionId: 's1', inputTokens: 100, outputTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 25 }]);

  // Reads and the retention prune stay on the primary-key index.
  await withinBudget(db, { maxQueries: 4 }, (counted) => {
    const counting = storeAt(counted, { now: NOW });
    counting.tokenUsage.summary(90);
    expect(counting.tokenUsage.prune()).toBe(0);
  });
});

test('a summary read for one project folds every other into one anonymous row, summed from the raw counts', () => {
  const { db, store } = setup();
  for (const [id, position] of [['p2', 2], ['p3', 3]] as const) {
    db.prepare('INSERT INTO projects (id, name, title, path, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)').run(id, id, id, `/w/${id}`, position);
  }
  store.tokenUsage.recordTurn('p1', { turnId: 1, minActiveTurnId: null, bucket: bucket() });
  // a zero hit rate with cache figures, and a turn that reported none
  store.tokenUsage.recordTurn('p2', { turnId: 1, minActiveTurnId: null, bucket: bucket({ cacheReadTokens: 0, cacheDenomTokens: 100 }) });
  store.tokenUsage.recordTurn('p2', { turnId: 2, minActiveTurnId: null, bucket: bucket({ dayUtc: '2026-12-13', cacheReadTokens: 0, cacheDenomTokens: 0, partialTurns: 1 }) });
  store.tokenUsage.recordTurn('p3', { turnId: 1, minActiveTurnId: null, bucket: bucket() });

  expect(store.tokenUsage.summary(7, 'p1').byProject).toEqual([
    expect.objectContaining({ projectId: 'p1', projectName: 'Alpha', turns: 1 }),
    { projectId: '__other__', projectName: 'Other projects', turns: 3, inputTokens: 300, cacheReadTokens: 300, cacheWriteTokens: 0, outputTokens: 150, costUsd: 1.5, partialTurns: 1, cacheHitRate: 0.6 },
  ]);
});

test('prune drops days older than 95 days and removing a project cascades its ledger without a scan', async () => {
  const { db, store } = setup();
  store.tokenUsage.recordTurn('p1', { turnId: 1, minActiveTurnId: 1, bucket: bucket({ dayUtc: '2026-09-01' }) });
  store.tokenUsage.recordTurn('p1', { turnId: 2, minActiveTurnId: 1, bucket: bucket() });
  expect(store.tokenUsage.prune()).toBe(1);
  expect(db.prepare('SELECT COUNT(*) AS n FROM token_usage_daily').get()).toEqual({ n: 1 });

  await withinBudget(db, { maxQueries: 3 }, (counted) => {
    expect(storeAt(counted, { now: NOW }).projects.remove('p1')).toBe(true);
  });
  for (const table of ['token_usage_daily', 'token_usage_watermarks', 'token_usage_inflight_turns']) {
    expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  }
});
