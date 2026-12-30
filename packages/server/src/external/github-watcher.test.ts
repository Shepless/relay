import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { controlStore, testGovernor } from '../control/fixture';
import { EngineSupervisor, LeaseArbiter } from '../index';
import { GithubWatcher, type RunGh } from './github-watcher';

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../../contract/src/fixtures/github/${name}.json`, import.meta.url), 'utf8'));
const BATCH = fixture('pr-status-batch') as { data: { repository: Record<string, { headRefOid: string } | null> } };
const DETAIL = fixture('pr-detail');
const RATE_LIMITED = fixture('rate-limited');
const MIN = 60_000;

/** What `gh api graphql --include` prints: status line, headers, blank line, body. */
const reply = (body: unknown, headers: string[] = []): { code: number; stdout: string } => ({ code: 0, stdout: `HTTP/2.0 200 OK\r\n${headers.join('\r\n')}\r\n\r\n${JSON.stringify(body)}` });

function setup(projects: number) {
  const clock = { now: 1_000_000 };
  const store = controlStore(clock);
  const spawn = vi.fn(); // an engine is only ever started through the supervisor
  const leases = new LeaseArbiter(store, { governor: testGovernor().governor, ttlMs: 60_000, send: () => undefined, now: () => clock.now });
  const supervisor = new EngineSupervisor({ store, leases, spawn, route: vi.fn(), catalog: () => [], subscriptions: () => [], maxParallelSlices: () => 1 });
  for (let i = 0; i < projects; i++) {
    const id = `w${i}`;
    store.projects.add({ id, name: id, path: `/w/${id}`, position: i + 2 });
    store.githubPulls.syncProjectPulls(id, [{ repo: 'cli/cli', prNumber: 15247, prKind: 'slice', localId: `s${i}`, title: 'T', url: 'https://github.com/cli/cli/pull/15247', branch: `relay/s${i}` }]);
  }
  const calls: string[] = [];
  let status: unknown = BATCH;
  let limited: { headers: string[] } | null = null;
  const run: RunGh = async (_args, query) => {
    calls.push(query.startsWith('query { viewer') ? 'viewer' : query.includes('reviewThreads(last: 20)') ? 'detail' : 'status');
    if (limited) return reply(RATE_LIMITED, limited.headers);
    if (calls.at(-1) === 'viewer') return reply({ data: { viewer: { login: 'BagToad' } } });
    return reply(calls.at(-1) === 'detail' ? DETAIL : status);
  };
  const watcher = new GithubWatcher({ store, run, now: () => clock.now });
  return {
    clock, store, spawn, supervisor, watcher, calls,
    setStatus: (next: unknown) => { status = next; },
    limit: (headers: string[]) => { limited = { headers }; },
    sleeping: () => supervisor.active(),
  };
}

test('twenty sleeping projects are polled in one batch with no engine woken, and detail is fetched only when a fingerprint changes', async () => {
  const t = setup(20);
  await t.watcher.tick();
  expect(t.calls.filter((c) => c === 'status')).toHaveLength(1); // one request for the whole repository
  expect(t.calls.filter((c) => c === 'detail')).toHaveLength(20); // first sight: a failing check is new
  expect(t.store.githubPulls.listActiveAlerts()).toHaveLength(40); // a failing check and an outside review each, per project
  expect(t.spawn).not.toHaveBeenCalled();
  expect(t.sleeping()).toEqual([]);

  t.calls.length = 0;
  await t.watcher.tick();
  expect(t.calls).toEqual([]); // not due yet

  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  expect(t.calls).toEqual(['status']); // same fingerprints: no detail

  const moved = structuredClone(BATCH);
  const pr = moved.data.repository.pr15247!;
  pr.headRefOid = 'e'.repeat(40);
  t.setStatus(moved);
  t.calls.length = 0;
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  expect(t.calls.filter((c) => c === 'detail')).toHaveLength(20); // the head moved, so the failing-check fingerprint changed
  expect(t.store.githubPulls.listActiveAlerts().map((a) => a.kind)).toEqual(Array(20).fill('review')); // the stale failure is gone
  expect(t.spawn).not.toHaveBeenCalled();
});

test('a rate limit in the body backs every request off until the reset GitHub names, and failures back off exponentially up to an hour', async () => {
  const t = setup(2);
  t.limit([`x-ratelimit-reset: ${(t.clock.now + 10 * MIN) / 1000}`]);
  await t.watcher.tick();
  expect(t.calls).toEqual(['viewer']); // the limit holds the rest back
  const nextAt = () => t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 10).map((d) => d.failures);
  expect(nextAt()).toEqual([1, 1]);
  expect(t.store.githubPulls.listDue(t.clock.now + 9 * MIN, 10)).toEqual([]);

  t.clock.now += 9 * MIN;
  await t.watcher.tick();
  expect(t.calls).toEqual(['viewer']); // still inside the wait

  for (let i = 0; i < 8; i++) {
    t.clock.now += 61 * MIN;
    await t.watcher.tick();
  }
  const [due] = t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 1);
  expect(due!.failures).toBe(9);
  expect(t.store.githubPulls.listDue(t.clock.now + 60 * MIN, 1)).toHaveLength(1);
});

test('switching pull-request alerts off clears the watched pull requests, so nothing is requested', async () => {
  const t = setup(3);
  await t.watcher.tick();
  expect(t.store.githubPulls.listActiveAlerts('w0').length).toBeGreaterThan(0);
  for (let i = 0; i < 3; i++) t.store.githubPulls.syncProjectPulls(`w${i}`, []); // what an engine reports with alerts off
  t.calls.length = 0;
  t.clock.now += 10 * MIN;
  await t.watcher.tick();
  expect(t.calls).toEqual([]);
  expect(t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 10)).toEqual([]);
});
