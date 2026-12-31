import { withinBudget } from '@relay-v3/storage/testing';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import { GlobalStore, openConnection } from '../index';
import { migratedGlobalDb, plainConnection, storeAt } from './fixture';

const DAY = 86_400_000;
const pull = (prNumber: number, title = `PR ${prNumber}`) => ({ repo: 'o/r', prNumber, prKind: 'slice', localId: `s${prNumber}`, title, url: `https://github.com/o/r/pull/${prNumber}`, branch: `relay/s${prNumber}` }) as const;
const seen = (over: Partial<{ ci: string | null; review: string | null; conflict: string | null; nextAt: number }> = {}) => ({ headSha: 'abc', ci: null, review: null, conflict: null, summary: { checks: 1 }, nextAt: 100, ...over });

const dir = mkdtempSync(join(tmpdir(), 'github-pulls-'));
const template = join(dir, 'template.db');
beforeAll(() => {
  const db = migratedGlobalDb();
  db.prepare('VACUUM INTO ?').run(template);
  db.close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function setup() {
  const path = join(mkdtempSync(join(dir, 'case-')), 'global.db');
  copyFileSync(template, path);
  const conn = openConnection(path);
  const { db } = conn;
  onTestFinished(() => db.close());
  const clock = { now: 1000 };
  const announced: (readonly [string, string | number])[] = [];
  conn.onChange(({ table, entityId }) => announced.push([table, entityId]));
  const store = new GlobalStore(conn, () => clock.now);
  for (const id of ['p1', 'p2']) store.projects.add({ id, name: id, path: `/w/${id}`, position: 1 });
  announced.length = 0;
  /** What was announced as `github_pulls` since the last look, then forgets it. */
  const told = () => announced.splice(0).filter(([table]) => table === 'github_pulls').map(([, id]) => id);
  return { db, clock, pulls: store.githubPulls, store, told, announced };
}

function measurePlans(db: ReturnType<typeof setup>['db'], clock: { now: number }) {
  const plans: string[] = [];
  const measured = new GlobalStore({
    ...plainConnection(db),
    prepare(sql) {
      plans.push(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join('\n'));
      return db.prepare(sql);
    },
  }, () => clock.now).githubPulls;
  return { plans, measured };
}

test('sync links each project\'s reported set, unlinks what is no longer reported, reopens returned ones and prunes resolved rows after fourteen days, announcing only a change', () => {
  const { clock, pulls, db, told } = setup();
  pulls.syncProjectPulls('p1', [pull(1), pull(2)]);
  pulls.syncProjectPulls('p2', [pull(1)]);
  expect(told()).toEqual(['p1', 'p2']);
  pulls.syncProjectPulls('p1', [pull(1), pull(2)]);
  expect(told()).toEqual([]);
  // Two frames with the same identity cannot prove a two-link generation or move the watch.
  pulls.syncProjectPulls('p1', [pull(2)], { generation: 1, offset: 0, total: 2 }, 'new/repo');
  pulls.syncProjectPulls('p1', [pull(2)], { generation: 1, offset: 1, total: 2 }, 'new/repo');
  expect(pulls.watchedRepos()).toEqual([]);
  expect(pulls.listDue(clock.now, 3).every(row => row.linked)).toBe(true);
  expect(told()).toEqual([]);
  clock.now = 2000;
  pulls.syncProjectPulls('p1', [pull(2, 'Renamed')], { generation: 2, offset: 0, total: 1 });
  expect(told()).toEqual(['p1']);
  const rows = () => db.prepare('SELECT project_id AS p, pr_number AS n, title, pr_kind AS kind, next_at AS next, resolved_at AS r FROM github_pulls ORDER BY project_id, pr_number').all();
  expect(rows()).toEqual([
    { p: 'p1', n: 1, title: 'PR 1', kind: null, next: 0, r: null },
    { p: 'p1', n: 2, title: 'Renamed', kind: 'slice', next: 0, r: null },
    { p: 'p2', n: 1, title: 'PR 1', kind: 'slice', next: 0, r: null },
  ]);

  pulls.syncProjectPulls('p1', [pull(1), pull(2)]);
  expect(rows()[0]).toMatchObject({ n: 1, kind: 'slice' });

  pulls.resolve('p1', 1);
  expect(rows()[0]).toMatchObject({ r: 2000 });
  pulls.syncProjectPulls('p1', [pull(1), pull(2)]);
  expect(rows()[0]).toMatchObject({ r: null });

  pulls.resolve('p1', 1);
  clock.now = 2000 + 14 * DAY + 1;
  pulls.syncProjectPulls('p1', [pull(2)]);
  expect(rows().map((r) => `${r.p}#${r.n}`)).toEqual(['p1#2', 'p2#1']);
});

test('due checks respect failure backoff and commit terminal observations with their pending sync generation', async () => {
  const { clock, pulls, db, told } = setup();
  pulls.syncProjectPulls('p1', [pull(1), pull(2), pull(3)]);
  pulls.recordObservation('p1', 1, seen({ nextAt: 500 }));
  const second = pulls.listDue(0, 1)[0]!;
  told();
  pulls.recordFailure(second, 300);
  pulls.recordFailure(second, 400);
  expect(told()).toEqual(['p1#2']);
  expect(pulls.listDue(1000, 10).map((d) => [d.prNumber, d.failures])).toEqual([[3, 0], [2, 2], [1, 0]]);
  expect(pulls.listDue(1000, 1)).toHaveLength(1);
  expect(pulls.listDue(450, 10).map((d) => d.prNumber)).toEqual([3, 2]);

  pulls.recordObservation('p1', 2, seen({ nextAt: 9000 }), second);
  expect(told()).toEqual(['p1#2']);
  expect(db.prepare('SELECT failures, last_checked_at AS at, head_sha AS sha, summary_json AS s FROM github_pulls WHERE pr_number = 2').get()).toEqual({ failures: 0, at: 1000, sha: 'abc', s: '{"checks":1}' });

  const terminal = { ...seen(), summary: { state: 'CLOSED' } };
  db.exec(`CREATE TEMP TRIGGER reject_sync BEFORE UPDATE OF sync_generation ON github_pulls
    BEGIN SELECT RAISE(ABORT, 'sync failed'); END`);
  expect(() => pulls.recordObservation('p1', 2, terminal)).toThrow('sync failed');
  expect(pulls.listDue(9000, 3).at(-1)).toMatchObject({ prNumber: 2, summaryJson: '{"checks":1}' });
  db.exec('DROP TRIGGER reject_sync');

  clock.now = 2000;
  pulls.syncProjectPulls('p1', [pull(1)]);
  expect(pulls.listDue(10_000, 10).map((d) => d.prNumber)).toEqual([2, 3, 1]); // 2 and 3 were unlinked, so due now

  pulls.recordObservation('p1', 2, terminal, second);
  pulls.recordFailure(second, 9999);
  expect(pulls.listDue(0, 1)[0]).toMatchObject({ prNumber: 2, failures: 0 });
  pulls.recordObservation('p1', 2, terminal); // no longer linked
  pulls.recordObservation('p1', 1, terminal, { repo: 'old/repo' });
  expect(storeAt(db, clock).pendingHandoffs.claimPulls()).toEqual([]);
  pulls.recordObservation('p1', 1, terminal);
  pulls.recordObservation('p1', 1, terminal);
  // A new connection must recover the committed sync even if the watcher never delivered its callback.
  const restart = openConnection(db.location()!);
  onTestFinished(() => restart.db.close());
  const recovered = new GlobalStore(restart, () => clock.now).pendingHandoffs;
  const identity = { projectId: 'p1', repo: 'o/r', prNumber: 1 };
  expect(recovered.claimPulls()).toEqual([{ ...identity, generation: 1 }]);
  pulls.recordObservation('p1', 1, { ...seen(), summary: { state: 'OPEN' } });
  pulls.recordObservation('p1', 1, terminal);
  expect(recovered.claimPulls()).toEqual([{ ...identity, generation: 2 }]);

  await withinBudget(db, { maxQueries: 1 }, (counted) => {
    storeAt(counted, clock).githubPulls.listDue(10_000, 10);
  });
});

test('a dismissed alert stays hidden until its fingerprint changes, can be restored, each announced, and a resolved one is not listed', async () => {
  const { pulls, told, db, clock } = setup();
  pulls.syncProjectPulls('p1', [pull(1), pull(2)]);
  pulls.syncProjectPulls('p2', [pull(1)]);
  pulls.recordObservation('p1', 1, seen({ ci: 'red-1', conflict: 'c-1' }));
  pulls.recordObservation('p1', 2, seen({ review: 'r-1' }));
  pulls.recordObservation('p2', 1, seen({ ci: 'red-9' }));
  const summary = (id?: string) => pulls.listActiveAlerts(id).map((a) => `${a.projectId}#${a.prNumber}:${a.kind}=${a.fingerprint}`);
  db.exec(`WITH RECURSIVE numbers(n) AS (VALUES(3) UNION ALL SELECT n+1 FROM numbers WHERE n < 3002)
    INSERT INTO github_pulls (project_id, repo, pr_number, title, url, branch, resolved_at, ci_fingerprint, ci_dismissed)
    SELECT 'p1', 'o/r', n, '', '', '', CASE WHEN n%3 = 0 THEN 1 END,
      CASE WHEN n%3 <> 1 THEN 'red' END, CASE WHEN n%3 = 2 THEN 'red' END FROM numbers`);
  const { plans, measured } = measurePlans(db, clock);
  expect(measured.listActiveAlerts()).toHaveLength(4);
  expect(measured.listActiveAlerts('p1').map(a => a.kind)).toEqual(['ci', 'conflict', 'review']);
  expect(measured.dismissAlert('p1', 1, 'ci', 'stale')).toBe(false);
  expect(plans).toEqual([
    expect.stringContaining('SCAN github_pulls USING INDEX github_pulls_active'),
    expect.stringContaining('SEARCH github_pulls USING INDEX github_pulls_active'),
    expect.stringMatching(/SEARCH github_pulls .*project_id=\? AND pr_number=\?/),
  ]);
  const page = await withinBudget(db, { maxQueries: 2 }, counted =>
    storeAt(counted, clock).githubPulls.alertPage('p1', 1, { occurredAt: 1000, kind: 'github_ci', entityId: 'p1#1', occurrence: 'red-1' }));
  expect(page).toMatchObject({ total: 3, alerts: [{ kind: 'conflict', prNumber: 1 }] });
  expect(pulls.listActiveAlerts('p1')[0]).toMatchObject({ summaryJson: '{"checks":1}', occurredAt: 1000 });
  told();

  pulls.dismissAlert('p1', 1, 'ci', 'red-1');
  expect(summary('p1')).toEqual(['p1#1:conflict=c-1', 'p1#2:review=r-1']);
  clock.now++;
  const same = seen({ ci: 'red-1', conflict: 'c-1', nextAt: 5000 });
  pulls.recordObservation('p1', 1, { ...same, summary: { checks: 1, finalAt: 4000 } });
  expect(summary('p1')).not.toContain('p1#1:ci=red-1');
  expect(told()).toEqual(['p1#1']);
  pulls.recordObservation('p1', 1, { ...same, summary: { checks: 2 } });
  expect(told()).toEqual(['p1#1']);
  clock.now = 2000;
  pulls.recordObservation('p1', 1, seen({ ci: 'red-2', conflict: 'c-1' }));
  expect(pulls.listActiveAlerts('p1').map(a => [a.kind, a.occurredAt])).toEqual([
    ['ci', 2000], ['conflict', 1000], ['review', 1000],
  ]);
  pulls.recordObservation('p1', 1, seen({ ci: 'red-2', conflict: null }));
  expect(summary('p1')).toEqual(['p1#1:ci=red-2', 'p1#2:review=r-1']);
  expect(pulls.dismissAlert('p1', 1, 'ci', 'red-1')).toBe(false);
  expect(pulls.undismissAlert('p1', 1, 'ci', 'red-1')).toBe(false);
  expect(pulls.dismissAlert('p1', 1, 'ci', 'red-2')).toBe(true);
  expect(pulls.undismissAlert('p1', 1, 'ci', 'red-1')).toBe(false);
  expect(summary('p1')).toEqual(['p1#2:review=r-1']);
  expect(pulls.undismissAlert('p1', 1, 'ci', 'red-2')).toBe(true);
  expect(summary('p1')).toContain('p1#1:ci=red-2');
  expect(told()).toEqual(['p1#1', 'p1#1', 'p1#1', 'p1#1']);

  // closed or merged: nothing left to do, so nothing is listed
  pulls.resolve('p1', 1);
  expect(summary('p1')).toEqual(['p1#2:review=r-1']);
  expect(pulls.dismissAlert('p1', 1, 'ci', 'red-2')).toBe(false);
  expect(told()).toEqual(['p1']);
});

const claim = (prNumber: number, repo = 'o/r') => ({ repo, prNumber, title: `PR ${prNumber}`, url: `https://github.com/${repo}/pull/${prNumber}`, branch: `b${prNumber}` });
const held = (db: ReturnType<typeof setup>['db']) =>
  db.prepare('SELECT project_id AS p, pr_number AS n, pr_kind AS kind, adopted_at AS adopted, resolved_at AS r FROM github_pulls ORDER BY project_id, pr_number').all();

test('a pull request is claimed for one project when two watch the same repository, and the report of a repository in any letter case is the same', () => {
  const { clock, pulls, db, told } = setup();
  pulls.setProjectRepo('p2', 'O/R');
  clock.now = 2000;
  pulls.setProjectRepo('p1', 'o/r');
  expect(pulls.watchedRepos()).toEqual([
    { projectId: 'p2', repo: 'o/r', watchedSince: 1000 },
    { projectId: 'p1', repo: 'o/r', watchedSince: 2000 },
  ]);
  told();
  pulls.claimAuthored([claim(5, 'O/R'), claim(6, 'x/unwatched')]);
  expect(held(db)).toEqual([{ p: 'p2', n: 5, kind: null, adopted: null, r: null }]);
  expect(told()).toEqual(['p2']);
  pulls.claimAuthored([claim(5)]);
  expect(told()).toEqual([]);
});

test('an engine\'s own pull request takes over a claim made in another project and an unchanged report in another letter case writes nothing', () => {
  const { pulls, db, told } = setup();
  pulls.setProjectRepo('p1', 'o/r');
  pulls.claimAuthored([claim(5)]);
  told();
  db.exec(`CREATE TEMP TRIGGER reject_transfer BEFORE INSERT ON github_pulls
    BEGIN SELECT RAISE(ABORT, 'transfer failed'); END`);
  expect(() => pulls.syncProjectPulls('p2', [pull(5)], undefined, 'o/r')).toThrow('transfer failed');
  expect(pulls.watchedRepos().map(row => row.projectId)).toEqual(['p1']);
  expect(held(db)).toMatchObject([{ p: 'p1' }]);
  expect(told()).toEqual([]);
  db.exec('DROP TRIGGER reject_transfer');
  pulls.syncProjectPulls('p2', [{ ...pull(5), repo: 'O/R' }], undefined, 'o/r');
  expect(held(db)).toEqual([{ p: 'p2', n: 5, kind: 'slice', adopted: null, r: null }]);
  expect(told()).toEqual(['p1', 'p2']);
  pulls.syncProjectPulls('p2', [{ ...pull(5), repo: 'o/R' }]);
  expect(told()).toEqual([]);
});

test('owning revives a resolved row with its dismissals, refuses one watched elsewhere, and is idempotent', () => {
  const { clock, pulls, db, told } = setup();
  pulls.setProjectRepo('p1', 'o/r');
  pulls.claimAuthored([claim(5)]);
  pulls.recordObservation('p1', 5, seen({ ci: 'red' }));
  pulls.dismissAlert('p1', 5, 'ci', 'red');
  pulls.resolve('p1', 5);
  clock.now = 3000;
  expect(pulls.adopt('p1', claim(5, 'O/R'))).toEqual({ ok: true });
  expect(held(db)).toEqual([{ p: 'p1', n: 5, kind: null, adopted: 3000, r: null }]);
  expect(db.prepare('SELECT ci_dismissed AS d FROM github_pulls').get()).toEqual({ d: 'red' });
  told();
  clock.now = 4000;
  expect(pulls.adopt('p1', claim(5))).toEqual({ ok: true });
  expect(told()).toEqual([]);
  expect(held(db)).toMatchObject([{ adopted: 3000 }]);

  expect(pulls.adopt('p2', claim(5))).toEqual({ ok: false, elsewhere: 'p1' });
  expect(pulls.adopt('p2', claim(9))).toEqual({ ok: true });
  expect(held(db)).toHaveLength(2);
});

test('explicit disconnect clears even reported links and announces removal once', () => {
  const { pulls, db, told } = setup();
  pulls.setProjectRepo('p1', 'o/r');
  pulls.syncProjectPulls('p1', [pull(1)]);
  pulls.adopt('p1', claim(2));
  pulls.setProjectRepo('p1', 'o/r');
  expect(held(db).map((r) => r.r)).toEqual([null, null]);
  told();
  pulls.syncProjectPulls('p1', [pull(1)], undefined, null);
  expect(told()).toEqual(['p1']);
  expect(held(db)).toEqual([]);
  expect(pulls.watchedRepos()).toEqual([]);
  // A project can report links before the remote is readable.
  pulls.syncProjectPulls('p2', [pull(3)]);
  pulls.setProjectRepo('p2', null);
  expect(held(db)).toEqual([]);
  pulls.syncProjectPulls('p2', [pull(3)]);
  const beforeWatch = pulls.listDue(0, 1)[0]!;
  pulls.setProjectRepo('p2', 'O/R');
  pulls.recordObservation('p2', 3, seen(), beforeWatch);
  expect(pulls.listDue(0, 1)).toMatchObject([{ projectId: 'p2', prNumber: 3, firstCheck: true }]);
});

test('same-number replacement drops old ownership, dismissals and pending work and rejects late results', () => {
  const { pulls, store, told, db, clock } = setup();
  pulls.setProjectRepo('p1', 'o/r');
  pulls.adopt('p1', claim(1));
  pulls.syncProjectPulls('p1', [pull(1)]);
  const old = pulls.listDue(0, 1)[0]!;
  pulls.recordObservation('p1', 1, { ...seen({ ci: 'red' }), summary: { state: 'MERGED' } }, old);
  pulls.dismissAlert('p1', 1, 'ci', 'red');
  pulls.recordFailure(old, 9999);
  told();

  const repo = 'other/repo';
  const replacement = { ...pull(1), ...claim(1, repo) };
  pulls.syncProjectPulls('p1', [replacement, pull(2), { ...pull(3), repo }], undefined, repo);
  expect(told()).toEqual(['p1']);
  for (const state of ['OPEN', 'GONE', 'CLOSED']) {
    pulls.recordObservation('p1', 1, { ...seen({ review: 'late' }), summary: { state } }, { identity: old.identity });
  }
  pulls.recordFailure(old, 9999);
  expect(told()).toEqual([]);
  expect(store.pendingHandoffs.claimPulls()).toEqual([]);
  expect(pulls.listDue(0, 10)).toMatchObject([{
    repo, prNumber: 1, linked: true, adopted: false, failures: 0, firstCheck: true, ci: null, summaryJson: '{}',
  }]);
  pulls.recordObservation('p1', 1, seen({ ci: 'red' }));
  expect(pulls.listActiveAlerts()).toMatchObject([{ url: replacement.url, fingerprint: 'red' }]);

  // Older snapshots could reinsert the previous repository's link after switching the watch.
  pulls.syncProjectPulls('p2', [pull(2)], undefined, 'o/r');
  pulls.recordObservation('p2', 2, seen({ ci: 'old' }));
  db.prepare("UPDATE github_project_repos SET repo = ? WHERE project_id = 'p2'").run(repo);
  expect(pulls.pullStatus('p2', 'o/r', 2)).toBeUndefined();
  expect(pulls.pullStatus('p2', repo, 2)).toBeUndefined();
  expect(pulls.linkedSummary('p2').pulls).toEqual([]);
  clock.now++;
  told();
  expect(pulls.listDue(clock.now, 10).map(row => row.projectId)).toEqual(['p1']);
  pulls.recordObservation('p2', 2, seen({ ci: 'late' }), { repo: 'o/r' });
  expect(told()).toEqual([]);
  pulls.syncProjectPulls('p2', [pull(2)], undefined, repo);
  expect(told()).toEqual(['p2']);
  expect(pulls.ownersOf('o/r', [2])).toEqual([]);
  expect(pulls.listActiveAlerts('p2')).toEqual([]);
  expect(pulls.watchedRepos()).toContainEqual({ projectId: 'p2', repo, watchedSince: 1000 });
});

test('a pull request the engine stops reporting is looked at now with its first-look and takeover facts, and a baseline review is dismissed in the same write', () => {
  const { clock, pulls } = setup();
  pulls.setProjectRepo('p1', 'o/r');
  clock.now = 2000;
  pulls.syncProjectPulls('p1', [pull(1)]);
  pulls.adopt('p1', claim(2));
  expect(pulls.listDue(2000, 10)).toMatchObject([
    { prNumber: 1, linked: true, adopted: false, firstCheck: true, watchedSince: 1000 },
    { prNumber: 2, linked: false, adopted: true, firstCheck: true, watchedSince: 1000 },
  ]);
  pulls.recordObservation('p1', 1, seen({ review: 'old', nextAt: 9000 }), { baselineReview: true });
  expect(pulls.listActiveAlerts('p1')).toEqual([]);
  pulls.recordObservation('p1', 1, seen({ review: 'new', nextAt: 9000 }));
  expect(pulls.listActiveAlerts('p1').map((a) => a.fingerprint)).toEqual(['new']);
  pulls.syncProjectPulls('p1', []);
  expect(pulls.listDue(2000, 10).map((d) => [d.prNumber, d.linked, d.firstCheck])).toEqual([[1, false, false], [2, false, true]]);
});

test('owners of a page of pull requests are read in one query without a scan, and more than a hundred are refused', async () => {
  const { clock, pulls, db } = setup();
  pulls.setProjectRepo('p1', 'o/r');
  pulls.syncProjectPulls('p1', [pull(1)]);
  pulls.adopt('p1', claim(2));
  expect(pulls.ownersOf('O/R', [1, 2, 3])).toEqual([
    { projectId: 'p1', prNumber: 1, linked: true, adopted: false },
    { projectId: 'p1', prNumber: 2, linked: false, adopted: true },
  ]);
  expect(() => pulls.ownersOf('o/r', Array.from({ length: 101 }, (_, i) => i))).toThrow(RangeError);
  await withinBudget(db, { maxQueries: 1, allowScans: { json_each: 'the page of at most 100 numbers being looked up' } }, (counted) => {
    storeAt(counted, clock).githubPulls.ownersOf('o/r', [1, 2]);
  });
  const plan = db
    .prepare("EXPLAIN QUERY PLAN SELECT project_id FROM github_pulls WHERE repo = 'o/r' AND resolved_at IS NULL AND pr_number IN (SELECT value FROM json_each('[1,2]'))")
    .all()
    .map((row) => String(row.detail));
  expect(plan.join('\n')).toContain('USING INDEX github_pulls_repo');
  expect(plan.join('\n')).not.toMatch(/SCAN github_pulls/);
});

test('linked-pr-summary-query and point-pr-lookup keep the linked window compact and overflow detail reachable', () => {
  const { pulls, db, clock } = setup();
  pulls.syncProjectPulls('p1', Array.from({ length: 101 }, (_, i) => pull(3001 + i)), undefined, 'o/r');
  pulls.syncProjectPulls('p2', [pull(3101, 'Other project')], undefined, 'o/r');
  db.exec(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n < 3000)
    INSERT INTO github_pulls (project_id, repo, pr_number, title, url, branch, pr_kind, local_id, resolved_at)
    SELECT 'p1', 'o/r', n, '', '', '', 'slice', 'old', 1 FROM numbers
    UNION ALL SELECT 'p2', 'o/r', n, '', '', '', 'slice', 's' || n, NULL FROM numbers WHERE n > 1
    UNION ALL SELECT 'p1', 'o/r', 4000 + n, '', '', '', NULL, NULL, NULL FROM numbers`);
  pulls.adopt('p1', claim(1));
  const observe = (body: string, conflictCertain = true) => pulls.recordObservation('p1', 3001, {
    ...seen({ review: 'same' }), summary: {
      state: 'OPEN', conflicting: false, conflictCertain, checks: 'SUCCESS', review: 'APPROVED', openThreads: 0,
      detail: { items: [{ body }] }, finalAt: clock.now,
    },
  });
  observe('first');
  const { plans, measured } = measurePlans(db, clock);
  const page = measured.linkedSummary('p1');
  expect(page.partial).toBe(true);
  expect(page.pulls.map(row => row.prNumber)).toEqual(Array.from({ length: 100 }, (_, i) => 3001 + i));
  expect(page.pulls[0]).toEqual({
    repo: 'o/r', prNumber: 3001, prKind: 'slice', localId: 's3001', state: 'OPEN', headSha: 'abc',
    checks: 'SUCCESS', review: 'APPROVED', openThreads: 0, threadsPartial: false, activityPartial: false, checksPartial: false,
    stale: false, conflicting: false, ciFailed: false, reviewActivity: true, evidenceRevision: expect.any(String),
  });
  expect(measured.pullStatus('p1', 'O/R', 3101)).toMatchObject({ title: 'PR 3101', prNumber: 3101 });
  expect(plans).toEqual([
    expect.stringContaining('SEARCH g USING INDEX github_pulls_linked (project_id=? AND repo=?)'),
    expect.stringMatching(/SEARCH g .*project_id=\? AND pr_number=\?/),
  ]);
  expect(plans.join('\n')).not.toMatch(/SCAN|TEMP B-TREE/);
  expect(pulls.pullStatus('p1', 'other/repo', 3101)).toBeUndefined();
  expect(pulls.pullStatus('p1', 'o/r', 2)).toBeUndefined();
  clock.now++;
  observe('first');
  expect(pulls.linkedSummary('p1')).toEqual(page);
  observe('edited');
  expect(pulls.linkedSummary('p1').pulls[0]?.evidenceRevision).not.toBe(page.pulls[0]?.evidenceRevision);
  expect(pulls.pullStatus('p1', 'o/r', 3001)?.summaryJson).toContain('edited');
  observe('edited', false);
  expect(pulls.linkedSummary('p1').pulls[0]?.conflicting).toBeNull();
  pulls.resolve('p1', 3101);
  expect(pulls.linkedSummary('p1').partial).toBe(false);
});

test('a nudge makes matching open pull requests due now by number, head commit or whole repository, skips rows in backoff, announces nothing and uses the repository index', () => {
  const { pulls, db, told } = setup();
  pulls.syncProjectPulls('p1', [pull(1), pull(2), pull(3), pull(4)]);
  for (const n of [1, 2, 3, 4]) pulls.recordObservation('p1', n, { ...seen({ nextAt: 5000 }), headSha: n === 3 ? 'sha3' : `h${n}` });
  pulls.recordFailure(pulls.listDue(5000, 4)[3]!, 6000);
  pulls.syncProjectPulls('p2', [{ ...pull(1), ...claim(1, 'x/y') }]);
  pulls.recordObservation('p2', 1, seen({ nextAt: 5000 }));
  told();
  const dueAt = () => db.prepare('SELECT pr_number AS n, next_at AS at FROM github_pulls WHERE project_id = ? ORDER BY pr_number').all('p1').map((r) => `${r.n}:${r.at}`);

  expect(pulls.nudge('O/R', { prNumbers: [1] })).toBe(1);
  expect(pulls.nudge('o/r', { headSha: 'sha3' })).toBe(1);
  expect(dueAt()).toEqual(['1:0', '2:5000', '3:0', '4:6000']);
  expect(pulls.listDue(1, 10).map((d) => [d.prNumber, d.nudged])).toEqual([[1, true], [3, true]]);
  expect(pulls.nudge('o/r', { wholeRepo: true })).toBe(1); // 1 and 3 are already due, 4 is backing off
  expect(dueAt()).toEqual(['1:0', '2:0', '3:0', '4:6000']);
  expect(db.prepare("SELECT next_at AS at FROM github_pulls WHERE repo = 'x/y'").get()).toEqual({ at: 5000 });
  expect(told()).toEqual([]);

  const plan = db
    .prepare("EXPLAIN QUERY PLAN UPDATE github_pulls SET next_at = 0 WHERE repo = 'o/r' AND resolved_at IS NULL AND failures = 0 AND next_at > 0 AND (0 = 1 OR head_sha = 'a' OR pr_number IN (SELECT value FROM json_each('[1]')))")
    .all()
    .map((row) => String(row.detail))
    .join('\n');
  expect(plan).toContain('USING INDEX github_pulls_repo');
  expect(plan).not.toMatch(/SCAN github_pulls/);
});

test('adding, changing or clearing a watched repository announces a watch change, and an unchanged one does not', () => {
  const { announced, pulls } = setup();
  const watch = () => announced.splice(0).filter(([table]) => table === 'github_project_repos');
  pulls.setProjectRepo('p1', 'o/r');
  expect(watch()).toEqual([['github_project_repos', 'p1']]);
  pulls.setProjectRepo('p1', 'O/R');
  expect(watch()).toEqual([]);
  pulls.setProjectRepo('p1', 'o/other');
  expect(watch()).toEqual([['github_project_repos', 'p1']]);
  pulls.setProjectRepo('p1', null);
  expect(watch()).toEqual([['github_project_repos', 'p1']]);
  pulls.setProjectRepo('p1', null);
  expect(watch()).toEqual([]);
});
