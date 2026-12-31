import { GITHUB_PR_DETAIL_QUERY, GITHUB_VIEWER_PULLS_QUERY, githubWebhookTarget, type ServerToEngine } from '@relay-v3/contract';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';
import { controlStore, testGovernor } from '../control/fixture';
import { EngineSupervisor, LeaseArbiter, type EngineChild } from '../index';
import { Handoffs } from '../supervisor/handoffs';
import { GithubWatcher, type GithubWatcherOptions, type RunGh } from './github-watcher';

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../../contract/src/fixtures/github/${name}.json`, import.meta.url), 'utf8'));
interface StatusFixture {
  headRefOid: string;
  commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: unknown[] } } } }[] };
}
const BATCH = fixture('pr-status-batch') as { data: { repository: Record<string, StatusFixture | null> } };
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
    calls.push(query === GITHUB_PR_DETAIL_QUERY ? 'detail' : 'status');
    if (limited) return reply(RATE_LIMITED, limited.headers);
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
  expect(t.calls).toEqual(['status']); // the limit holds the rest back
  const nextAt = () => t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 10).map((d) => d.failures);
  expect(nextAt()).toEqual([1, 1]);
  expect(t.store.githubPulls.listDue(t.clock.now + 9 * MIN, 10)).toEqual([]);

  t.clock.now += 9 * MIN;
  await t.watcher.tick();
  expect(t.calls).toEqual(['status']); // still inside the wait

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
  for (let i = 0; i < 3; i++) t.store.githubPulls.setProjectRepo(`w${i}`, null); // what an engine reports with alerts off
  t.calls.length = 0;
  t.clock.now += 10 * MIN;
  await t.watcher.tick();
  expect(t.calls).toEqual([]);
  expect(t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 10)).toEqual([]);
});

const VIEWER = fixture('viewer-pulls') as { data: { rateLimit: { remaining: number; resetAt: string }; viewer: { login: string; pullRequests: { nodes: { number: number; repository: { nameWithOwner: string }; isCrossRepository: boolean }[] } } } };

/** One project watching `cli/cli`; the user's own pull requests are 15247 (opened from a fork) and one in a repository nobody watches. */
function discovery(startAt = 1_000_000, extra: Partial<GithubWatcherOptions> = {}) {
  const clock = { now: startAt };
  const store = controlStore(clock);
  store.projects.add({ id: 'w0', name: 'w0', path: '/w/w0', position: 2 });
  store.githubPulls.setProjectRepo('w0', 'cli/cli');
  const viewer = structuredClone(VIEWER);
  viewer.data.viewer.pullRequests.nodes[1] = { ...viewer.data.viewer.pullRequests.nodes[1]!, number: 15247, isCrossRepository: true };
  const calls: string[] = [];
  let status: unknown = BATCH;
  const run: RunGh = async (_args, query) => {
    const kind = query === GITHUB_PR_DETAIL_QUERY ? 'detail' : query === GITHUB_VIEWER_PULLS_QUERY ? 'discover' : 'status';
    calls.push(kind);
    return reply(kind === 'discover' ? viewer : kind === 'detail' ? detail : status);
  };
  let detail: unknown = DETAIL;
  const watcher = new GithubWatcher({ store, run, now: () => clock.now, ...extra });
  return { clock, store, viewer, calls, watcher, setStatus: (next: unknown) => { status = next; }, setDetail: (next: unknown) => { detail = next; } };
}

test('only the signed-in user\'s pull requests in watched repositories are discovered, a fork\'s included, and raise alerts', async () => {
  const t = discovery();
  await t.watcher.tick();
  expect(t.calls).toEqual(['discover', 'status', 'detail']); // teammates' 15422 and 15453 are never asked for
  expect(t.store.githubPulls.listActiveAlerts().map((a) => [a.prNumber, a.kind])).toEqual([[15247, 'ci'], [15247, 'review']]);
  expect(t.store.githubPulls.ownersOf('cli/cli', [15247, 15422])).toEqual([{ projectId: 'w0', prNumber: 15247, linked: false, adopted: false }]);
  t.calls.length = 0;
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  expect(t.calls).toEqual(['status']); // discovery waits five minutes between looks
  t.calls.length = 0;
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  expect(t.calls[0]).toBe('discover');
});

test('activity from before watching started is quiet on the first look, and anything newer alerts at once', async () => {
  const before = discovery(Date.parse('2027-01-01T00:00:00Z'));
  await before.watcher.tick();
  expect(before.store.githubPulls.listActiveAlerts().map((a) => a.kind)).toEqual(['ci']);

  // the owner's own review, submitted after watching started, alerts on the next look
  const reviewed = structuredClone(BATCH) as unknown as { data: { repository: { pr15247: { reviews: { nodes: unknown[] } } } } };
  const login = VIEWER.data.viewer.login;
  reviewed.data.repository.pr15247.reviews.nodes.push({
    id: 'PRR_own', author: { login, __typename: 'User' }, authorAssociation: 'MEMBER', state: 'COMMENTED', body: 'Ready for another look.',
    createdAt: '2027-01-01T00:01:00Z', submittedAt: '2027-01-01T00:01:00Z', lastEditedAt: null,
  });
  before.setStatus(reviewed);
  before.clock.now += 3 * MIN;
  await before.watcher.tick();
  expect(before.store.githubPulls.listActiveAlerts().map((a) => a.kind)).toEqual(['ci', 'review']);

  const after = discovery(Date.parse('2020-01-01T00:00:00Z'));
  await after.watcher.tick();
  expect(after.store.githubPulls.listActiveAlerts().map((a) => a.kind)).toEqual(['ci', 'review']);
});

test('a closed taken-over pull request resolves, a merged linked one waits for its project, and low GitHub budget defers only discovery', async () => {
  const t = discovery();
  t.store.githubPulls.syncProjectPulls('w0', [{ repo: 'cli/cli', prNumber: 15453, prKind: 'slice', localId: 's', title: 'T', url: 'https://github.com/cli/cli/pull/15453', branch: 'relay/s' }]);
  expect(t.store.githubPulls.adopt('w0', { repo: 'cli/cli', prNumber: 15422, title: 'T', url: 'https://github.com/cli/cli/pull/15422', branch: 'teammate/b' })).toEqual({ ok: true });
  await t.watcher.tick();

  const done = structuredClone(BATCH);
  done.data.repository.pr15422 = { ...done.data.repository.pr15422!, state: 'CLOSED' } as never;
  done.data.repository.pr15453 = { ...done.data.repository.pr15453!, state: 'MERGED' } as never;
  t.setStatus(done);
  t.viewer.data.rateLimit = { remaining: 100, resetAt: new Date(t.clock.now + 36 * MIN).toISOString() };
  t.clock.now += 6 * MIN;
  t.calls.length = 0;
  await t.watcher.tick();
  expect(t.calls).toEqual(['discover', 'status']);
  expect(t.store.githubPulls.ownersOf('cli/cli', [15247, 15422, 15453])).toEqual([
    { projectId: 'w0', prNumber: 15247, linked: false, adopted: false },
    { projectId: 'w0', prNumber: 15453, linked: true, adopted: false },
  ]);

  t.clock.now += 10 * MIN;
  t.calls.length = 0;
  await t.watcher.tick();
  expect(t.calls).toEqual(['status']); // the open owned pull request is still checked while discovery waits for GitHub's reset

  t.clock.now += 30 * MIN;
  t.calls.length = 0;
  await t.watcher.tick();
  expect(t.calls[0]).toBe('discover');
});

/** A manual timer on the test clock: `advance` moves the clock, runs what is due and lets the looks it started finish, so no test waits on real time. */
function manualTimers(clock: { now: number }) {
  const pending: { fn: () => void; at: number; live: boolean }[] = [];
  return {
    schedule: (fn: () => void, ms: number) => { const t = { fn, at: clock.now + ms, live: true }; pending.push(t); return () => { t.live = false; }; },
    advance: async (ms: number) => {
      clock.now += ms;
      for (const t of pending.filter((p) => p.live && p.at <= clock.now)) { t.live = false; t.fn(); }
      await new Promise<void>((resolve) => setImmediate(resolve)); // the fake `gh` answers in microtasks, all drained before this
    },
  };
}

const TARGET = { repo: 'cli/cli', hookId: 1, ping: false, prNumbers: [15247], headSha: null, wholeRepo: false, discover: false };

function nudging(instant: string[] = [], onPendingPulls: () => void = () => undefined) {
  const late: { timers?: ReturnType<typeof manualTimers> } = {}; // the timers run on the clock `discovery` makes
  const t = discovery(1_000_000, { schedule: (fn, ms) => late.timers!.schedule(fn, ms), instantRepos: () => new Set(instant), onPendingPulls });
  const timers = (late.timers = manualTimers(t.clock));
  return { ...t, timers, statuses: () => t.calls.filter((c) => c === 'status').length };
}

test('a burst of webhooks is read once after a quiet second or at most five seconds, then catches delayed CI at five seconds and checks once more at twenty', async () => {
  const t = nudging();
  await t.watcher.tick(); // first sight is also a nudged read, so its own follow-up is pending
  await t.timers.advance(20_000);
  t.calls.length = 0;
  const stale = structuredClone(BATCH);
  stale.data.repository.pr15247!.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes.length = 0;
  t.setStatus(stale);
  for (let i = 0; i < 6; i++) { t.watcher.nudge(TARGET); await t.timers.advance(400); }
  expect(t.statuses()).toBe(0);
  await t.timers.advance(600); // the quiet window ends: one read for all six
  expect(t.statuses()).toBe(1);
  const failed = () => t.store.githubPulls.listActiveAlerts().some((alert) => alert.kind === 'ci');
  expect(failed()).toBe(false);
  t.setStatus(BATCH);
  await t.timers.advance(4_999);
  expect(t.statuses()).toBe(1);
  await t.timers.advance(1); // the follow-up timer itself reads again
  expect(t.statuses()).toBe(2);
  expect(failed()).toBe(true);
  await t.timers.advance(15_000);
  expect(t.statuses()).toBe(3);
  expect(t.store.githubPulls.listDue(t.clock.now + 2 * MIN - 1, 10)).toEqual([]);

  // nudges every 0.9s never leave a quiet second, so the cap reads them 5s after the first
  for (let i = 0; i < 6; i++) { t.watcher.nudge(TARGET); await t.timers.advance(i === 5 ? 499 : 900); }
  expect(t.statuses()).toBe(3);
  await t.timers.advance(1);
  expect(t.statuses()).toBe(4);
});

test('overlapping nudged checks each get their own 20-second follow-up', async () => {
  const t = nudging();
  t.store.githubPulls.syncProjectPulls('w0', [{ repo: 'cli/cli', prNumber: 15453, prKind: 'slice', localId: 's', title: 'T', url: 'https://github.com/cli/cli/pull/15453', branch: 'relay/s' }]);
  await t.watcher.tick();
  await t.timers.advance(20_000);
  t.calls.length = 0;
  t.watcher.nudge(TARGET);
  await t.timers.advance(1_000); // 15247 read; its follow-up is due 20s on
  await t.timers.advance(10_000);
  t.watcher.nudge({ ...TARGET, prNumbers: [15453] });
  await t.timers.advance(1_000); // 15453 read 11s later
  expect(t.statuses()).toBe(3);
  await t.timers.advance(5_000);
  expect(t.statuses()).toBe(4);
  await t.timers.advance(4_000);
  expect(t.statuses()).toBe(5); // 15247's follow-up
  await t.timers.advance(11_000);
  expect(t.statuses()).toBe(6); // 15453's follow-up, on time rather than at the next 30-second tick
});

test('a nudge that lands while a read is under way makes one more read', async () => {
  const t = nudging();
  await t.watcher.tick();
  t.calls.length = 0;
  t.watcher.nudge(TARGET);
  const first = t.watcher.tick();
  t.watcher.nudge(TARGET); // arrives mid-read
  t.watcher.nudge(TARGET);
  await first;
  await t.watcher.tick(); // joins the re-run, which records its read
  expect(t.statuses()).toBe(2);
  expect(t.store.githubPulls.listDue(t.clock.now + 20_000, 10)).toHaveLength(1); // the re-run's nudged read has its follow-up
});

test('a verified repository is next checked in 10 minutes and any other in 2, and discovery slows when all are verified', async () => {
  const slow = nudging(['cli/cli']);
  await slow.watcher.tick();
  slow.clock.now += 20_000; // first sight is read again after the follow-up
  await slow.watcher.tick();
  expect(slow.store.githubPulls.listDue(slow.clock.now + 9 * MIN, 10)).toEqual([]);
  expect(slow.store.githubPulls.listDue(slow.clock.now + 10 * MIN, 10)).toHaveLength(1);
  slow.clock.now += 10 * MIN; slow.calls.length = 0;
  await slow.watcher.tick();
  expect(slow.calls).toEqual(['status']); // discovery waits 30 minutes
  slow.clock.now += 21 * MIN; slow.calls.length = 0;
  await slow.watcher.tick();
  expect(slow.calls[0]).toBe('discover');

  const plain = nudging();
  await plain.watcher.tick();
  plain.clock.now += 20_000;
  await plain.watcher.tick();
  expect(plain.store.githubPulls.listDue(plain.clock.now + 2 * MIN, 10)).toHaveLength(1);
});

test('only an announced new pull request triggers discovery, and at most once per 15 seconds', async () => {
  const t = nudging();
  await t.watcher.tick();
  t.watcher.nudge({ ...TARGET, prNumbers: [999] }); // opened by someone else: nothing new for us to find
  t.clock.now += 1_000; t.calls.length = 0;
  await t.watcher.tick();
  expect(t.calls).not.toContain('discover');
  t.watcher.nudge({ ...TARGET, discover: true });
  t.watcher.nudge({ ...TARGET, discover: true });
  t.clock.now += 1_000; t.calls.length = 0;
  await t.watcher.tick();
  expect(t.calls.filter((c) => c === 'discover')).toHaveLength(1);
});

test('a linked pull request turning merged or closed wakes its sleeping engine to settle it once, while check, review and conflict alerts leave engines cold', async () => {
  const deliveries: Promise<void>[] = [];
  const t = nudging([], () => deliveries.push(handoffs.sweep()));
  const engines = new Map<string, { sent: ServerToEngine[]; child: EventEmitter }>();
  const spawn = vi.fn((project: { id: string }) => {
    const child = new EventEmitter();
    const sent: ServerToEngine[] = [];
    const kill = (): boolean => (child.emit('exit', 1, null), child.emit('disconnect'), true);
    engines.set(project.id, { sent, child });
    return Object.assign(child, { connected: true, kill, send: (message: ServerToEngine) => (message.type === 'lifecycle.shutdown' ? kill() : sent.push(message) > 0) }) as unknown as EngineChild;
  });
  const leases = new LeaseArbiter(t.store, { governor: testGovernor().governor, ttlMs: 60_000, send: () => undefined, now: () => t.clock.now });
  const supervisor = new EngineSupervisor({ store: t.store, leases, spawn, route: vi.fn(), catalog: () => [], subscriptions: () => [], maxParallelSlices: () => 1 });
  const handoffs = new Handoffs({ pending: t.store.pendingHandoffs, engines: supervisor, diagnose: vi.fn() });
  t.store.projects.add({ id: 'w1', name: 'w1', path: '/w/w1', position: 3 });
  const link = (projectId: string, prNumbers: number[]) => t.store.githubPulls.syncProjectPulls(projectId, prNumbers.map((prNumber) =>
    ({ repo: 'cli/cli', prNumber, prKind: 'slice' as const, localId: `s${prNumber}`, title: 'T', url: `https://github.com/cli/cli/pull/${prNumber}`, branch: `relay/s${prNumber}` })));
  link('w0', [15247, 15422]);
  link('w1', [15453]);

  await t.watcher.tick();
  expect(t.store.githubPulls.listActiveAlerts().map((a) => [a.prNumber, a.kind])).toEqual(expect.arrayContaining([[15247, 'ci'], [15247, 'review'], [15422, 'conflict']]));
  const { closed } = fixture('webhook-pull-request') as { closed: unknown };
  const target = githubWebhookTarget('pull_request', closed)!;
  t.watcher.nudge({ ...target, repo: TARGET.repo, prNumbers: [15422] });
  expect(t.store.pendingHandoffs.claimPulls()).toEqual([]);
  await t.watcher.tick(); // GitHub still reports OPEN despite the closed event
  expect(t.store.pendingHandoffs.claimPulls()).toEqual([]);
  expect(deliveries).toHaveLength(0);
  expect(spawn).not.toHaveBeenCalled();
  expect(['w0', 'w1'].map((id) => supervisor.state(id))).toEqual(['cold', 'cold']);

  const done = structuredClone(BATCH);
  done.data.repository.pr15422 = { ...done.data.repository.pr15422!, state: 'CLOSED' } as never;
  done.data.repository.pr15453 = { ...done.data.repository.pr15453!, state: 'MERGED' } as never;
  t.setStatus(done);
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  expect(deliveries).toHaveLength(1);
  expect(spawn.mock.calls.map(([project]) => project.id).toSorted()).toEqual(['w0', 'w1']);
  for (const { child } of engines.values()) child.emit('message', { type: 'lifecycle.ready', version: '3.0.0' });
  await Promise.all(deliveries);
  for (const [id, prNumber] of [['w0', 15422], ['w1', 15453]] as const) {
    expect(engines.get(id)!.sent.filter((m) => m.type === 'handoff.pull')).toEqual([
      { type: 'handoff.pull', repo: 'cli/cli', prNumber, generation: 1 },
    ]);
  }

  t.clock.now += 61 * MIN;
  await t.watcher.tick();
  expect(deliveries).toHaveLength(1);
  expect(t.store.pendingHandoffs.claimPulls().map(p => p.generation)).toEqual([1, 1]); // no acknowledgement
  await supervisor.shutdown();
});

test('captured pull-request detail stores a versioned bounded summary with locations, replies, failure annotations, and trusted URLs', async () => {
  const t = discovery();
  await t.watcher.tick();
  expect(t.calls).toEqual(['discover', 'status', 'detail']);

  const [row] = t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 1);
  expect(Buffer.byteLength(row!.summaryJson, 'utf8')).toBeLessThanOrEqual(4_096);
  const summary = JSON.parse(row!.summaryJson) as Record<string, unknown>;
  expect(summary).toMatchObject({
    v: 1,
    state: 'OPEN',
    conflicting: false,
    conflictCertain: true,
    prUrl: 'https://github.com/cli/cli/pull/15247',
  });
  const detail = summary.detail as {
    focusId: string;
    failedChecks: { name: string; checkId?: number; url?: string; annotations: { path?: string; line?: number; level: string; message: string }[] }[];
    groups: { kind: string; threadId?: string; path?: string }[];
    items: { id: string; g: number; author: { login: string; role?: string }; body: string }[];
  };
  expect(detail.failedChecks).toEqual([{
    name: 'govulncheck',
    checkId: 150194853719,
    url: 'https://github.com/cli/cli/actions/runs/48845001529/job/150194853719',
    annotations: [
      { path: '.github', line: 25, level: 'FAILURE', message: 'Process completed with exit code 1.' },
      { path: '.github', line: 353, level: 'FAILURE', message: 'api.telemetryDisablerTransport.RoundTrip calls http.Transport.RoundTrip, which eventually calls idna.Profile.ToASCII' },
    ],
  }]);
  expect(detail.groups.length).toBeGreaterThan(0);
  expect(detail.groups.length).toBeLessThanOrEqual(3);
  expect(detail.items.length).toBeGreaterThan(0);
  expect(detail.items.length).toBeLessThanOrEqual(5);
  expect(detail.items.at(-1)?.id).toBe(detail.focusId);
  expect(detail.items.every((item) => item.g >= 0 && item.g < detail.groups.length)).toBe(true);
});

test('escaped Unicode summaries stay within 4,096 bytes, retain the triggering item and first failure, sanitize text, and reject unsafe URLs', async () => {
  const t = discovery();
  const heavyBody = `${'quote " slash \\ nl \n 🔥'.repeat(60)}<!-- hidden -->`;
  const statusCopy = structuredClone(BATCH) as unknown as {
    data: { repository: { pr15247: {
      commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: Record<string, unknown>[] } } } }[] };
      reviews: { nodes: Record<string, unknown>[] };
      comments: { nodes: Record<string, unknown>[] };
      reviewThreads: { nodes: Record<string, unknown>[] };
    } } };
  };
  const detailCopy = structuredClone(DETAIL) as unknown as {
    data: { repository: { pullRequest: {
      title: string; url: string;
      commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: Record<string, unknown>[] } } } }[] };
      reviews: { nodes: Record<string, unknown>[] };
      comments: { nodes: Record<string, unknown>[] };
      reviewThreads: { nodes: Record<string, unknown>[] };
    } } };
  };
  const pr = detailCopy.data.repository.pullRequest;
  pr.url = 'https://evil.example/cli/cli/pull/15247';
  pr.title = `Title <!-- secret --> ${'🔥"\\'.repeat(40)}`;

  // Build 4 failed checks with unsafe URLs and NOTICE ahead of FAILURE annotations.
  const makeCheck = (name: string, databaseId: number, detailsUrl: string | null) => ({
    __typename: 'CheckRun', name, databaseId, status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl,
    annotations: { nodes: [
      { path: 'a\\b\nc.ts', message: `notice ${heavyBody}`, annotationLevel: 'NOTICE', location: { start: { line: 1 } } },
      { path: 'src\\err.ts', message: `first failure ${heavyBody}`, annotationLevel: 'FAILURE', location: { start: { line: 42 } } },
      { path: 'src\\err2.ts', message: `second failure ${heavyBody}`, annotationLevel: 'FAILURE', location: { start: { line: 99 } } },
    ] },
  });
  const checks = [
    makeCheck('alpha-fail', 101, 'http://github.com/cli/cli/actions/runs/100/job/101'),
    makeCheck('beta-fail', 102, 'https://github.com/other/repo/actions/runs/100/job/102'),
    makeCheck('gamma-fail', 103, 'https://github.com/cli/cli/runs/103'),
    makeCheck('delta-fail', 104, 'https://user:pass@github.com/cli/cli/actions/runs/100?redirect=evil'),
  ];
  pr.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes = checks;
  statusCopy.data.repository.pr15247.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes = checks;

  // Older thread message edited last becomes the triggering item across 4 groups.
  const threads = [
    {
      id: 'PRRT_focus', isResolved: false, isOutdated: true, path: 'pkg\\a.ts', line: null, originalLine: 14, originalStartLine: 10,
      comments: { totalCount: 3, nodes: [
        { id: 'focus-edited', author: { login: 'ana', __typename: 'User' }, authorAssociation: 'MEMBER', body: `trigger ${heavyBody}`, createdAt: '2026-12-01T00:00:00Z', lastEditedAt: '2026-12-30T00:00:00Z', diffHunk: '@@ -1 +1 @@' },
        { id: 'reply-2', author: { login: 'bob', __typename: 'User' }, authorAssociation: 'NONE', body: heavyBody, createdAt: '2026-12-02T00:00:00Z', lastEditedAt: null, diffHunk: '@@ -1 +1 @@' },
        { id: 'reply-3', author: { login: 'carol', __typename: 'User' }, authorAssociation: 'MEMBER', body: heavyBody, createdAt: '2026-12-03T00:00:00Z', lastEditedAt: null, diffHunk: '@@ -1 +1 @@' },
      ] },
    },
    {
      id: 'PRRT_other', isResolved: false, isOutdated: false, path: 'pkg/b.ts', line: 5, startLine: 5,
      comments: { totalCount: 1, nodes: [
        { id: 'other-1', author: { login: 'dan', __typename: 'User' }, authorAssociation: 'MEMBER', body: heavyBody, createdAt: '2026-12-20T00:00:00Z', lastEditedAt: null, diffHunk: '@@ -1 +1 @@' },
      ] },
    },
  ];
  const comments = [
    { id: 'c-new', author: { login: 'eve', __typename: 'User' }, authorAssociation: 'MEMBER', body: heavyBody, createdAt: '2026-12-25T00:00:00Z', lastEditedAt: null },
    { id: 'c-old', author: { login: 'frank', __typename: 'User' }, authorAssociation: 'MEMBER', body: heavyBody, createdAt: '2026-12-10T00:00:00Z', lastEditedAt: null },
  ];
  const reviews: Record<string, unknown>[] = [];
  for (const target of [pr, statusCopy.data.repository.pr15247]) {
    target.reviews.nodes = reviews;
    target.comments.nodes = comments;
    target.reviewThreads.nodes = threads;
  }

  t.setStatus(statusCopy);
  t.setDetail(detailCopy);
  await t.watcher.tick();
  expect(t.calls).toEqual(['discover', 'status', 'detail']);

  const [row] = t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 1);
  expect(Buffer.byteLength(row!.summaryJson, 'utf8')).toBeLessThanOrEqual(4_096);
  // Ensure JSON round-trips cleanly with zero lone UTF-16 surrogates introduced by truncation.
  expect(row!.summaryJson).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);

  const summary = JSON.parse(row!.summaryJson) as {
    v: number;
    prUrl: string;
    latest: { id: string; editedAt?: string };
    detail: {
      title: string;
      focusId: string;
      partial?: boolean;
      totalFailedChecks?: number;
      totalGroups?: number;
      totalItems?: number;
      failedChecks: { name: string; checkId?: number; url?: string; truncated?: boolean; annotations: { path?: string; line?: number; level: string; message: string; excerpted?: boolean }[] }[];
      groups: { kind: string; threadId?: string; path?: string; line?: number; startLine?: number; outdated?: boolean }[];
      items: { id: string; body: string; excerpted?: boolean }[];
    };
  };
  expect(summary.v).toBe(1);
  expect(summary.prUrl).toBe('https://github.com/cli/cli/pull/15247');
  expect(summary.latest).toMatchObject({ id: 'focus-edited', editedAt: '2026-12-30T00:00:00Z' });
  expect(summary.detail.partial).toBe(true);
  expect(summary.detail.title).not.toContain('secret');
  expect(summary.detail.focusId).toBe('focus-edited');
  expect(summary.detail.items.at(-1)?.id).toBe('focus-edited');
  expect(summary.detail.items.at(-1)?.body).not.toContain('hidden');
  expect(summary.detail.groups.length).toBeLessThanOrEqual(3);
  expect(summary.detail.items.length).toBeLessThanOrEqual(5);
  expect(summary.detail.failedChecks.length).toBeGreaterThanOrEqual(1);
  expect(summary.detail.failedChecks.length).toBeLessThanOrEqual(3);
  expect(summary.detail.failedChecks[0]?.name).toBe('alpha-fail');
  expect(summary.detail.failedChecks[0]?.checkId).toBe(101);
  expect(summary.detail.failedChecks.every((c) => c.url === undefined)).toBe(true);
  if (summary.detail.failedChecks[0]?.annotations[0]) {
    expect(summary.detail.failedChecks[0].annotations[0].level).toBe('FAILURE');
    if (summary.detail.failedChecks[0].annotations[0].path) {
      expect(summary.detail.failedChecks[0].annotations[0].path).not.toContain('\\');
    }
  }
});

test('legacy and damaged summaries fall back safely without extra GitHub requests', async () => {
  const t = discovery();
  const cases: { name: string; input: string; expectDetail: 'legacy' | 'null' }[] = [
    { name: 'legacy', input: JSON.stringify({ state: 'OPEN', conflicting: true, detail: { failedChecks: [{ name: 'govulncheck' }], items: [] } }), expectDetail: 'legacy' },
    { name: 'oversized-legacy', input: JSON.stringify({ state: 'OPEN', conflicting: false, detail: { blob: 'x'.repeat(5_000) } }), expectDetail: 'null' },
    { name: 'future-version', input: JSON.stringify({ v: 99, state: 'OPEN', conflicting: false, detail: { bad: true } }), expectDetail: 'null' },
    { name: 'corrupt-v1', input: JSON.stringify({ v: 1, state: 'OPEN', conflicting: false, detail: { failedChecks: 'nope' } }), expectDetail: 'null' },
    { name: 'invalid-json', input: '{not valid', expectDetail: 'null' },
  ];
  let injected: string | null = null;
  const wrappedPulls = new Proxy(t.store.githubPulls, {
    get(target, prop, receiver) {
      if (prop === 'listDue') {
        return (now: number, limit: number) => target.listDue(now, limit).map((row) =>
          injected === null ? row : { ...row, summaryJson: injected },
        );
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
  const watcher = new GithubWatcher({
    store: { githubPulls: wrappedPulls },
    run: async (_args, query) => {
      const kind = query === GITHUB_PR_DETAIL_QUERY ? 'detail' : query === GITHUB_VIEWER_PULLS_QUERY ? 'discover' : 'status';
      t.calls.push(kind);
      return reply(kind === 'discover' ? t.viewer : kind === 'detail' ? DETAIL : BATCH);
    },
    now: () => t.clock.now,
  });
  await watcher.tick();

  // Wait past the 20s follow-up but inside the 5-min discovery window: each tick asks for status only.
  for (const item of cases) {
    injected = item.input;
    t.calls.length = 0;
    t.clock.now += 3 * MIN;
    await watcher.tick();
    expect(t.calls.filter((c) => c !== 'discover'), item.name).toEqual(['status']);
    injected = null;
    const [after] = t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 1);
    expect(Buffer.byteLength(after!.summaryJson, 'utf8'), item.name).toBeLessThanOrEqual(4_096);
    const parsed = JSON.parse(after!.summaryJson) as { v?: number; detail: unknown };
    if (item.expectDetail === 'legacy') {
      expect(parsed.v, item.name).toBeUndefined();
      expect(parsed.detail, item.name).toEqual({ failedChecks: [{ name: 'govulncheck' }], items: [] });
    } else {
      expect(parsed.v, item.name).toBe(1);
      expect(parsed.detail, item.name).toBeNull();
    }
  }
});
