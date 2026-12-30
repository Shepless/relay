import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

const DAY = 86_400_000;
const pull = (prNumber: number, title = `PR ${prNumber}`) => ({ repo: 'o/r', prNumber, prKind: 'slice', localId: `s${prNumber}`, title, url: `https://github.com/o/r/pull/${prNumber}`, branch: `relay/s${prNumber}` }) as const;
const seen = (over: Partial<{ ci: string | null; review: string | null; conflict: string | null; nextAt: number }> = {}) => ({ headSha: 'abc', ci: null, review: null, conflict: null, summary: { checks: 1 }, nextAt: 100, ...over });

function setup() {
  const db = migratedGlobalDb();
  const clock = { now: 1000 };
  const announced: (readonly [string, string | number])[] = [];
  const store = storeAt(db, clock, announced);
  for (const id of ['p1', 'p2']) store.projects.add({ id, name: id, path: `/w/${id}`, position: 1 });
  announced.length = 0;
  /** What was announced as `github_pulls` since the last look, then forgets it. */
  const told = () => announced.splice(0).filter(([table]) => table === 'github_pulls').map(([, id]) => id);
  return { db, clock, pulls: store.githubPulls, store, told };
}

test('sync keeps each project\'s open set, resolves the vanished, reopens returned ones and prunes after fourteen days, announcing only a change', () => {
  const { clock, pulls, db, told } = setup();
  pulls.syncProjectPulls('p1', [pull(1), pull(2)]);
  pulls.syncProjectPulls('p2', [pull(1)]);
  expect(told()).toEqual(['p1', 'p2']);
  pulls.syncProjectPulls('p1', [pull(1), pull(2)]);
  expect(told()).toEqual([]);
  clock.now = 2000;
  pulls.syncProjectPulls('p1', [pull(2, 'Renamed')]);
  expect(told()).toEqual(['p1']);
  const rows = () => db.prepare('SELECT project_id AS p, pr_number AS n, title, resolved_at AS r FROM github_pulls ORDER BY project_id, pr_number').all();
  expect(rows()).toEqual([
    { p: 'p1', n: 1, title: 'PR 1', r: 2000 },
    { p: 'p1', n: 2, title: 'Renamed', r: null },
    { p: 'p2', n: 1, title: 'PR 1', r: null },
  ]);

  pulls.syncProjectPulls('p1', [pull(1), pull(2)]);
  expect(rows()[0]).toMatchObject({ n: 1, r: null });

  pulls.syncProjectPulls('p1', [pull(2)]);
  clock.now = 2000 + 14 * DAY + 1;
  pulls.syncProjectPulls('p1', [pull(2)]);
  expect(rows().map((r) => `${r.p}#${r.n}`)).toEqual(['p1#2', 'p2#1']);
});

test('due checks come soonest first, skip resolved rows, and a failure defers and counts until an observation resets it', async () => {
  const { clock, pulls, db } = setup();
  pulls.syncProjectPulls('p1', [pull(1), pull(2), pull(3)]);
  pulls.recordObservation('p1', 1, seen({ nextAt: 500 }));
  pulls.recordFailure('p1', 2, 300);
  pulls.recordFailure('p1', 2, 400);
  expect(pulls.listDue(1000, 10).map((d) => [d.prNumber, d.failures])).toEqual([[3, 0], [2, 2], [1, 0]]);
  expect(pulls.listDue(1000, 1)).toHaveLength(1);
  expect(pulls.listDue(450, 10).map((d) => d.prNumber)).toEqual([3, 2]);

  pulls.recordObservation('p1', 2, seen({ nextAt: 9000 }));
  expect(db.prepare('SELECT failures, last_checked_at AS at, head_sha AS sha, summary_json AS s FROM github_pulls WHERE pr_number = 2').get()).toEqual({ failures: 0, at: 1000, sha: 'abc', s: '{"checks":1}' });

  clock.now = 2000;
  pulls.syncProjectPulls('p1', [pull(1)]);
  expect(pulls.listDue(10_000, 10).map((d) => d.prNumber)).toEqual([1]);

  await withinBudget(db, { maxQueries: 1 }, (counted) => {
    storeAt(counted, clock).githubPulls.listDue(10_000, 10);
  });
});

test('a dismissed alert stays hidden until its fingerprint changes, can be restored, each announced, and a resolved one is not listed', () => {
  const { pulls, told } = setup();
  pulls.syncProjectPulls('p1', [pull(1), pull(2)]);
  pulls.syncProjectPulls('p2', [pull(1)]);
  pulls.recordObservation('p1', 1, seen({ ci: 'red-1', conflict: 'c-1' }));
  pulls.recordObservation('p1', 2, seen({ review: 'r-1' }));
  pulls.recordObservation('p2', 1, seen({ ci: 'red-9' }));
  const summary = (id?: string) => pulls.listActiveAlerts(id).map((a) => `${a.projectId}#${a.prNumber}:${a.kind}=${a.fingerprint}`);
  expect(summary('p1')).toEqual(['p1#1:ci=red-1', 'p1#1:conflict=c-1', 'p1#2:review=r-1']);
  expect(summary()).toHaveLength(4);
  expect(pulls.listActiveAlerts('p1')[0]).toMatchObject({ summaryJson: '{"checks":1}', lastCheckedAt: 1000 });
  told();

  pulls.dismissAlert('p1', 1, 'ci', 'red-1');
  expect(summary('p1')).toEqual(['p1#1:conflict=c-1', 'p1#2:review=r-1']);
  // a check that found nothing new is not announced, so polling never churns the Inbox
  pulls.recordObservation('p1', 1, seen({ ci: 'red-1', conflict: 'c-1' }));
  expect(summary('p1')).not.toContain('p1#1:ci=red-1');
  expect(told()).toEqual(['p1#1']);
  pulls.recordObservation('p1', 1, seen({ ci: 'red-2', conflict: null }));
  expect(summary('p1')).toEqual(['p1#1:ci=red-2', 'p1#2:review=r-1']);
  pulls.dismissAlert('p1', 1, 'ci', 'red-2');
  pulls.undismissAlert('p1', 1, 'ci');
  expect(summary('p1')).toContain('p1#1:ci=red-2');
  expect(told()).toEqual(['p1#1', 'p1#1', 'p1#1']);

  // closed or merged: nothing left to do, so nothing is listed
  pulls.syncProjectPulls('p1', [pull(2)]);
  expect(summary('p1')).toEqual(['p1#2:review=r-1']);
  expect(told()).toEqual(['p1']);
});
