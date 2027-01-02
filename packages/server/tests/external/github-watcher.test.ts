import { GITHUB_PR_DETAIL_QUERY, GITHUB_VIEWER_PULLS_QUERY, githubWebhookTarget, type ServerToEngine } from '@relay-v3/contract';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { expect, test, vi, describe } from 'vitest';
import { createHook, deleteHook, listHooks, patchHook, pingHook, type HookApiOptions, type RunHookGh } from '../../src/external/github-hook-api';
import { GithubWebhooks } from '../../src/external/github-webhooks';
import { SecretBox } from '../../src/control/secret-box';
import { controlStore, testGovernor } from '../control/fixture';
import { EngineSupervisor, LeaseArbiter, type EngineChild } from '../../src/index';
import { Handoffs } from '../../src/supervisor/handoffs';
import { GithubWatcher, type GithubWatcherOptions, type RunGh } from '../../src/external/github-watcher';
import { HostInbox } from '../../src/control/host-inbox';
import { GithubOwnership } from '../../src/external/github-ownership';

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../../contract/src/fixtures/github/${name}.json`, import.meta.url), 'utf8'));
interface StatusFixture {
  headRefOid: string;
  commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: unknown[] } } } }[] };
}
const BATCH = fixture('pr-status-batch') as { data: { repository: Record<string, StatusFixture | null> } };
const DETAIL = fixture('pr-detail') as { data: { repository: { pullRequest: Conversation & {
  title: string; url: string; headRefOid: string;
  commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: CapturedCheck[] } } } }[] };
} } } };

function matchingDetail(status: typeof BATCH, number = 15247) {
  const detail = structuredClone(DETAIL);
  Object.assign(detail.data.repository.pullRequest, status.data.repository[`pr${number}`]);
  return detail;
}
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
  let status = BATCH;
  let limited: { headers: string[] } | null = null;
  const run: RunGh = async (_args, query) => {
    calls.push(query === GITHUB_PR_DETAIL_QUERY ? 'detail' : 'status');
    if (limited) return reply(RATE_LIMITED, limited.headers);
    return reply(calls.at(-1) === 'detail' ? (status === BATCH ? DETAIL : matchingDetail(status)) : status);
  };
  const watcher = new GithubWatcher({ store, run, now: () => clock.now });
  return {
    clock, store, spawn, supervisor, watcher, calls,
    setStatus: (next: typeof BATCH) => { status = next; },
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

  for (let i = 0; i < 20; i++) t.store.githubPulls.setProjectRepo(`w${i}`, null); // what an engine reports with alerts off
  t.calls.length = 0;
  t.clock.now += 10 * MIN;
  await t.watcher.tick();
  expect(t.calls).toEqual([]);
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
  let status = BATCH;
  const run: RunGh = async (args, query) => {
    const kind = query === GITHUB_PR_DETAIL_QUERY ? 'detail' : query === GITHUB_VIEWER_PULLS_QUERY ? 'discover' : 'status';
    calls.push(kind);
    if (kind !== 'detail') return reply(kind === 'discover' ? viewer : status);
    const number = Number(args.find(arg => arg.startsWith('number='))?.slice(7));
    return reply(detail ?? (number === 15247 && status === BATCH ? DETAIL : matchingDetail(status, number)));
  };
  let detail: unknown;
  const watcher = new GithubWatcher({ store, run, now: () => clock.now, ...extra });
  return { clock, store, viewer, calls, watcher, run, setStatus: (next: typeof BATCH) => { status = next; }, setDetail: (next: unknown) => { detail = next; } };
}

test('only the signed-in user\'s pull requests are discovered (forks too), and activity from before watching started stays quiet', async () => {
  const t = discovery();
  await t.watcher.tick();
  expect(t.calls).toEqual(['discover', 'status', 'detail']); // teammates' 15422 and 15453 are never asked for
  expect(t.store.githubPulls.listActiveAlerts().map((a) => [a.prNumber, a.kind])).toEqual([[15247, 'ci'], [15247, 'review']]);
  expect(t.store.githubPulls.ownersOf('cli/cli', [15247, 15422])).toEqual([{ projectId: 'w0', prNumber: 15247, linked: false, adopted: false }]);

  {
    const before = discovery(Date.parse('2027-01-01T00:00:00Z'));
    await before.watcher.tick();
    expect(before.store.githubPulls.listActiveAlerts().map((a) => a.kind)).toEqual(['ci']);

    // the owner's own review, submitted after watching started, alerts on the next look
    const reviewed = structuredClone(BATCH);
    const login = VIEWER.data.viewer.login;
    (reviewed.data.repository.pr15247! as StatusFixture & Conversation).reviews.nodes.push({
      id: 'PRR_own', author: { login, __typename: 'User' }, authorAssociation: 'MEMBER', state: 'COMMENTED', body: 'Ready for another look.',
      createdAt: '2027-01-01T00:01:00Z', submittedAt: '2027-01-01T00:01:00Z', lastEditedAt: null,
    });
    before.setStatus(reviewed);
    before.clock.now += 3 * MIN;
    await before.watcher.tick();
    expect(before.store.githubPulls.listActiveAlerts().map((a) => a.kind)).toEqual(['ci', 'review']);

  }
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

test('a burst of webhooks is read once with follow-ups for delayed CI, and one landing mid-read makes one more read', async () => {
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

  {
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
  }
});

test('a verified repository is checked every 10 minutes, and only an announced new pull request triggers discovery', async () => {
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


  {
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
  }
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

interface CapturedCheck {
  name: string;
  conclusion: string;
  databaseId: number;
  detailsUrl: string;
  annotations: { nodes: { path: string; message: string; annotationLevel: string }[] };
}
interface Conversation {
  reviews: { nodes: unknown[] };
  comments: { nodes: unknown[] };
  reviewThreads: { nodes: unknown[] };
}
const LONG_THREAD = fixture('pr-detail-long-thread') as { data: { repository: { pullRequest: {
  reviewThreads: { nodes: { path: string; comments: { nodes: { id: string; createdAt: string; body: string; lastEditedAt: string | null }[] } }[] };
} } } };

function capturedEvidence() {
  const detail = structuredClone(DETAIL);
  const status = structuredClone(BATCH);
  const pr = detail.data.repository.pullRequest;
  const batch = status.data.repository.pr15247! as StatusFixture & Conversation;
  const thread = structuredClone(LONG_THREAD.data.repository.pullRequest.reviewThreads.nodes[0]!);
  const contexts = pr.commits.nodes[0]!.commit.statusCheckRollup.contexts;
  const failure = contexts.nodes.find((c) => c.name === 'govulncheck')!;
  for (const target of [pr, batch]) {
    target.reviews.nodes = [];
    target.comments.nodes = [];
    target.reviewThreads.nodes = [thread];
  }
  return { detail, status, pr, batch, thread, contexts, failure };
}

test('captured pull-request detail stores a versioned bounded summary with locations, replies, failure annotations, and trusted URLs', async () => {
  const t = discovery();
  const evidence = capturedEvidence();
  Object.assign(evidence.thread, { originalStartLine: 10, originalLine: 14, isOutdated: true });
  evidence.thread.comments.nodes = evidence.thread.comments.nodes.slice(-2);
  t.setStatus(evidence.status);
  t.setDetail(evidence.detail);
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
    openThreads: 1,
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
  expect(detail.groups).toMatchObject([{
    kind: 'thread', path: 'text/0000-const-trait-impls.md', startLine: 10, line: 14, outdated: true,
  }]);
  expect(detail.items).toMatchObject([
    { id: 'PRRC_kwDOAQt0tc5yidWi', g: 0, body: expect.stringMatching(/^>  less common cases/) },
    { id: 'PRRC_kwDOAQt0tc5yjAxK', g: 0, body: expect.stringMatching(/^> The RFC says next to nothing/) },
  ]);
  expect(detail.focusId).toBe('PRRC_kwDOAQt0tc5yjAxK');

  t.calls.length = 0;
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  expect(t.calls).toEqual(['status']);
  expect(JSON.parse(t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 1)[0]!.summaryJson).detail).toEqual(detail);

  evidence.thread.comments.nodes[0]!.lastEditedAt = '2025-01-19T22:00:00Z';
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  const saved = () => JSON.parse(t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 1)[0]!.summaryJson);
  expect(saved().detail.items).toEqual([detail.items[1]]);
  expect(t.calls.filter(call => call === 'detail')).toEqual([]);

  const approval = structuredClone(DETAIL.data.repository.pullRequest.reviews.nodes.at(-1)) as { state: string };
  evidence.batch.reviews.nodes = evidence.pr.reviews.nodes = [approval];
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  expect(saved().detail.items.at(-1).verdict).toBe('APPROVED');
  t.calls.length = 0;
  approval.state = 'DISMISSED';
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  expect(saved().detail.items.at(-1).verdict).toBe('DISMISSED');
  expect(t.calls.filter(call => call !== 'discover')).toEqual(['status']);
});

test('racing heads and reruns preserve the last coherent evidence through backoff and restart', async () => {
  const t = discovery();
  await t.watcher.tick();
  const row = () => t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 1)[0]!;
  const prior = row();
  const { status, batch, detail, pr, failure, thread } = capturedEvidence();
  thread.comments.nodes[0]!.lastEditedAt = '2026-12-30T00:00:00Z';
  t.setStatus(status);
  t.setDetail(detail);
  const head = pr.headRefOid;
  const checks = batch.commits.nodes;
  batch.commits.nodes = []; // Neither side has a failure marker, only the head differs.
  pr.headRefOid = 'e'.repeat(40);
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  expect(row()).toMatchObject({ failures: 1, summaryJson: prior.summaryJson, ci: prior.ci, review: prior.review });
  await t.watcher.stop();
  const timers = manualTimers(t.clock);
  const restarted = new GithubWatcher({ store: t.store, run: t.run, now: () => t.clock.now, schedule: timers.schedule });
  restarted.nudge(TARGET);
  await timers.advance(1_000);
  expect(row().failures).toBe(1);

  pr.headRefOid = head;
  batch.commits.nodes = checks;
  failure.databaseId++;
  t.clock.now += MIN - 1_000;
  await restarted.tick();
  expect(row()).toMatchObject({ failures: 2, summaryJson: prior.summaryJson });
  expect(t.store.githubPulls.listDue(t.clock.now + 2 * MIN - 1, 1)).toEqual([]);
  batch.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes = [failure];
  pr.reviewThreads.nodes = [];
  t.clock.now += 2 * MIN;
  await restarted.tick();
  expect(row()).toMatchObject({ failures: 3, summaryJson: prior.summaryJson });
  pr.reviewThreads.nodes = batch.reviewThreads.nodes;
  t.clock.now += 4 * MIN;
  await restarted.tick();
  expect(row().failures).toBe(0);
  expect(JSON.parse(row().summaryJson).detail.failedChecks[0].checkId).toBe(failure.databaseId);
  await restarted.stop();
});

test('resolving the newest thread keeps older activity quiet across restarts until a newer edit', async () => {
  const t = discovery();
  const { status, detail, batch, pr, thread } = capturedEvidence();
  const older = structuredClone(thread);
  older.comments.nodes = older.comments.nodes.slice(0, 1);
  thread.comments.nodes = thread.comments.nodes.slice(-1);
  batch.reviewThreads.nodes = pr.reviewThreads.nodes = [older, thread];
  batch.commits.nodes = pr.commits.nodes = [];
  t.setStatus(status);
  t.setDetail(detail);
  await t.watcher.tick();
  const alerts = () => t.store.githubPulls.listActiveAlerts().map(a => a.fingerprint);
  expect(alerts()).toEqual([`${thread.comments.nodes[0]!.id}@`]);
  batch.headRefOid = 'e'.repeat(40);
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  const saved = () => JSON.parse(t.store.githubPulls.listDue(Number.MAX_SAFE_INTEGER, 1)[0]!.summaryJson);
  expect(saved().detail).toBeNull();
  expect(t.calls.filter(c => c === 'detail')).toHaveLength(1);
  pr.headRefOid = batch.headRefOid;
  const newest = thread.comments.nodes[0]!;
  // a saved summary that no longer holds the resolved item
  t.store.githubPulls.recordObservation('w0', 15247, {
    headSha: batch.headRefOid, ci: null, conflict: null, review: `${newest.id}@`, nextAt: t.clock.now,
    summary: { state: 'OPEN', conflicting: false, detail: { failedChecks: [], items: [] } },
  });
  Object.assign(thread, { isResolved: true });
  t.clock.now += 3 * MIN;
  await t.watcher.tick();
  expect(alerts()).toEqual([]);
  expect(saved().latest.id).toBe(older.comments.nodes[0]!.id);
  await t.watcher.stop();
  const restarted = new GithubWatcher({ store: t.store, run: t.run, now: () => t.clock.now });
  t.clock.now += 3 * MIN;
  await restarted.tick();
  expect(alerts()).toEqual([]);
  const edit = older.comments.nodes[0]!;
  edit.lastEditedAt = '2026-12-30T00:00:00Z';
  t.clock.now += 3 * MIN;
  await restarted.tick();
  expect(alerts()).toEqual([`${edit.id}@${edit.lastEditedAt}`]);
  await restarted.stop();
});

test('escaped Unicode summaries stay within 4,096 bytes, retain the triggering item and first failure, sanitize text, and reject unsafe URLs', async () => {
  const t = discovery();
  const heavyBody = `quote " slash \\ nl \n ${'🔥'.repeat(300)}<!-- hidden -->`;
  const { status, detail, pr, batch, thread, failure, contexts } = capturedEvidence();
  pr.url = 'https://evil.example/cli/cli/pull/15247';
  pr.title = `Title <!-- secret --> ${'🔥"\\'.repeat(40)}`;
  const [notice, error] = failure.annotations.nodes;
  const annotations = [
    { ...notice!, annotationLevel: 'NOTICE', message: heavyBody },
    { ...error!, path: 'src\\err.ts', message: `first failure ${heavyBody}` },
    ...Array.from({ length: 8 }, () => ({ ...error!, path: '🔥'.repeat(160), message: heavyBody })),
  ];
  const checks = [
    'https://github.com/cli/cli/runs/103',
    'https://github.com/other/repo/actions/runs/100/job/102',
    'http://github.com/cli/cli/actions/runs/100/job/101',
    'https://user:pass@github.com/cli/cli/actions/runs/100?redirect=evil',
  ].map((detailsUrl, index) => ({
    ...failure, name: `fail-${index}`, databaseId: 101 + index, detailsUrl, annotations: { ...failure.annotations, nodes: annotations },
  }));
  contexts.nodes = checks;
  batch.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes = checks;

  thread.path = '🔥'.repeat(160);
  const trigger = thread.comments.nodes[0]!;
  trigger.lastEditedAt = '2026-12-30T00:00:00Z';
  trigger.body = `trigger ${heavyBody}`;
  for (const reply of thread.comments.nodes.slice(1)) reply.body = heavyBody;
  const threads = [thread, ...thread.comments.nodes.splice(-3).map((message, index) => ({
    ...thread, path: `pkg/${index}.ts`, comments: { ...thread.comments, nodes: [message] },
  }))];
  pr.reviewThreads.nodes = batch.reviewThreads.nodes = threads;
  t.setStatus(status);
  t.setDetail(detail);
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
  expect(summary.latest).toMatchObject({ id: trigger.id, editedAt: '2026-12-30T00:00:00Z' });
  expect(summary.detail.partial).toBe(true);
  expect(summary.detail.title).not.toContain('secret');
  expect(summary.detail.focusId).toBe(trigger.id);
  expect(summary.detail.items.at(-1)?.id).toBe(trigger.id);
  expect(summary.detail.items.at(-1)?.body).not.toContain('hidden');
  expect(summary.detail.groups.length).toBeLessThanOrEqual(3);
  expect(summary.detail.items.length).toBeLessThanOrEqual(5);
  expect(summary.detail.failedChecks.length).toBeGreaterThanOrEqual(1);
  expect(summary.detail.failedChecks.length).toBeLessThanOrEqual(3);
  expect(summary.detail.failedChecks[0]?.name).toBe('fail-0');
  expect(summary.detail.failedChecks[0]?.checkId).toBe(101);
  expect(summary.detail.failedChecks.every((c) => c.url === undefined)).toBe(true);
  expect(summary.detail.items.at(-1)).toMatchObject({ body: expect.stringMatching(/^trigger quote/), excerpted: true });
  const first = summary.detail.failedChecks[0]!;
  expect(first.truncated).toBe(true);
  expect(first).not.toHaveProperty('totalAnnotations');
  expect(first.annotations).toHaveLength(1);
  expect(first.annotations[0]).toMatchObject({
    level: 'FAILURE', path: 'src/err.ts', line: 353, message: expect.stringMatching(/^first failure quote/), excerpted: true,
  });
});

test('legacy and damaged summaries fall back safely without extra GitHub requests', async () => {
  const t = discovery();
  const status = structuredClone(BATCH);
  Object.assign(status.data.repository.pr15247!, { isDraft: false });
  const check = { name: 'govulncheck', annotations: [] };
  const saved = (fields: Record<string, unknown>) => JSON.stringify({
    v: 1, prUrl: 'https://evil.example', detail: { title: 'Test', failedChecks: [], groups: [], items: [], ...fields },
  });
  const message = { id: 'a', g: 0, at: '2026-12-01', author: { login: 'ana' }, body: 'hello' };
  const cases: { name: string; input: string; expectDetail: 'legacy' | 'null' | 'safe' }[] = [
    { name: 'legacy', input: JSON.stringify({ detail: { failedChecks: [null, { name: 'govulncheck<!--hidden-->', url: 'javascript:bad' }], items: [null] } }), expectDetail: 'legacy' },
    { name: 'missing group', input: saved({ items: [message] }), expectDetail: 'null' },
    { name: 'unsafe persisted URLs', input: saved({ failedChecks: [
      { ...check, url: 'https://github.com/other/repo/actions/runs/100' },
      { ...check, url: 'http://github.com/cli/cli/actions/runs/100' },
      { ...check, url: 'https://user:pass@github.com/cli/cli/actions/runs/100' },
    ] }), expectDetail: 'safe' },
    { name: 'oversized-legacy', input: JSON.stringify({ state: 'OPEN', conflicting: false, detail: { blob: 'x'.repeat(5_000) } }), expectDetail: 'null' },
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
      return reply(kind === 'discover' ? t.viewer : kind === 'detail' ? DETAIL : status);
    },
    now: () => t.clock.now,
  });
  await watcher.tick();

  // Periodic discovery may run, but unchanged fingerprints must never fetch detail.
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
    expect(parsed, item.name).toMatchObject({ draft: false, prUrl: 'https://github.com/cli/cli/pull/15247' });
    if (item.expectDetail === 'safe') {
      expect(parsed.detail).toEqual({ title: 'Test', failedChecks: [check, check, check], groups: [], items: [] });
    } else if (item.expectDetail === 'legacy') {
      expect(parsed.v, item.name).toBeUndefined();
      expect(parsed.detail, item.name).toEqual({ failedChecks: [{ name: 'govulncheck' }], items: [] });
    } else {
      expect(parsed.v, item.name).toBe(1);
      expect(parsed.detail, item.name).toBeNull();
    }
  }
});

test('paging: a failing check past the first page alerts, and discovery resumes where it stopped before starting over', async () => {
  const t = setup(1);
  const first = structuredClone(BATCH);
  const commit = first.data.repository.pr15247!.commits.nodes[0]!.commit;
  const contexts = commit.statusCheckRollup.contexts as { nodes: { conclusion?: string }[]; pageInfo?: object };
  const failing = contexts.nodes.filter((c) => c.conclusion === 'FAILURE');
  Object.assign(commit, { id: 'C' });
  contexts.nodes = contexts.nodes.filter((c) => !failing.includes(c));
  contexts.pageInfo = { hasNextPage: true, endCursor: 'more' };
  const page = { data: { node: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: failing } } } } };
  const asked: string[] = [];
  const watcher = new GithubWatcher({
    store: t.store, now: () => t.clock.now,
    run: async (args, query) => {
      if (query === GITHUB_PR_DETAIL_QUERY) return reply(DETAIL);
      if (args.includes('cursor=more')) {
        asked.push('page');
        return reply(page);
      }
      return reply(first);
    },
  });
  await watcher.tick();
  expect(asked).toEqual(['page']);
  expect(t.store.githubPulls.listActiveAlerts().map((a) => a.kind)).toContain('ci');

  {
    const t = discovery();
    const asked: string[] = [];
    const LAST = 6;
    const watcher = new GithubWatcher({
      store: t.store, now: () => t.clock.now,
      run: async (args, query) => {
        if (query !== GITHUB_VIEWER_PULLS_QUERY) return t.run(args, query);
        const page = Number(args.find((a) => a.startsWith('after='))?.slice('after='.length) ?? 1);
        asked.push(String(page));
        const answer = structuredClone(t.viewer);
        Object.assign(answer.data.viewer.pullRequests, { pageInfo: { hasNextPage: page < LAST, endCursor: String(page + 1) } });
        return reply(answer);
      },
    });
    const look = async () => {
      asked.length = 0;
      t.clock.now += 6 * MIN;
      await watcher.tick();
      return asked.join(' ');
    };
    expect(await look()).toBe('1 2 3');
    expect(await look()).toBe('1 4 5');
    expect(await look()).toBe('1 6');
    expect(await look()).toBe('1 2 3');
  }
});

describe('github-ownership', () => {
  const pull = (prNumber: number) => ({ prNumber, title: `PR ${prNumber}`, url: `https://github.com/O/R/pull/${prNumber}`, branch: `b${prNumber}` });

  function setup() {
    const clock = { now: 1000 };
    const store = controlStore(clock);
    for (const [i, id] of ['p1', 'p2', 'p3'].entries()) store.projects.add({ id, name: id, path: `/w/${id}`, position: i + 2 });
    store.githubPulls.setProjectRepo('p1', 'o/r');
    clock.now = 2000;
    store.githubPulls.setProjectRepo('p2', 'o/r');
    const tick = vi.fn(() => Promise.resolve());
    return { store, tick, ownership: new GithubOwnership({ store, watcher: { tick } }) };
  }

  test('a pull request is claimed only for a watching project, and its status is never shown to another', async () => {
    const { ownership, tick, store } = setup();
    const page = [{ ...pull(1), mine: true }, { ...pull(3), mine: false }];
    // p3 does not watch the repository: nothing is claimed for it
    expect(await ownership.handle('p3', { op: 'observe', repo: 'o/r', pulls: page })).toEqual({ op: 'observed', watching: false, owners: [] });
    // the earliest watcher owns the claim, and only the signed-in user's pull requests are claimed
    expect(await ownership.handle('p2', { op: 'observe', repo: 'O/R', pulls: page })).toMatchObject({ watching: true, owners: [{ projectId: 'p1', prNumber: 1 }] });
    expect(await ownership.handle('p3', { op: 'own', repo: 'o/r', pull: pull(2) })).toEqual({ op: 'refused', block: 'alerts_off' });
    expect(tick).not.toHaveBeenCalled();

    expect(await ownership.handle('p1', { op: 'own', repo: 'o/r', pull: pull(2) })).toEqual({ op: 'owned' });
    expect(tick).toHaveBeenCalledTimes(1);
    expect(await ownership.handle('p2', { op: 'own', repo: 'o/r', pull: pull(2) })).toEqual({ op: 'refused', block: 'owned_elsewhere' });
    expect(tick).toHaveBeenCalledTimes(1);
    expect(await ownership.handle('p2', { op: 'observe', repo: 'o/r', pulls: [{ ...pull(2), mine: false }] })).toMatchObject({
      owners: [{ projectId: 'p1', prNumber: 2, adopted: true }],
    });

    const detail = {
      title: 'PR 2', failedChecks: [{ name: 'lint', annotations: [] }],
      groups: [{ kind: 'thread', threadId: 't' }],
      items: [{ id: 'm', g: 0, author: { login: 'dev', role: 'team' }, at: '2026-01-01T00:00:00Z', body: 'Please fix' }],
    };
    store.githubPulls.recordObservation('p1', 2, {
      headSha: 'abc', ci: 'red', review: null, conflict: 'merge', nextAt: 3000,
      summary: { v: 1, checks: 'FAILURE', review: 'CHANGES_REQUESTED', detail },
    });
    store.githubPulls.dismissAlert('p1', 2, 'conflict', 'merge');
    const read = { op: 'pull_status', repo: 'O/R', prNumber: 2 } as const;
    const before = store.githubPulls.ownersOf('o/r', [2]);
    expect(await ownership.handle('p1', read)).toMatchObject({
      op: 'pull_status', prNumber: 2, status: { headSha: 'abc', stale: false, checks: 'FAILURE', review: 'CHANGES_REQUESTED', detail },
    });
    const missing = { op: 'pull_status', prNumber: 2, status: null };
    expect(await ownership.handle('p2', read)).toEqual(missing);
    expect(await ownership.handle('p1', { ...read, repo: 'other/repo' })).toEqual(missing);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(store.githubPulls.ownersOf('o/r', [2])).toEqual(before);
    const inbox = new HostInbox({ store, now: () => 2000 });
    expect(inbox.page('p1').items).toMatchObject([{
      projectId: 'p1', prNumber: 2, fingerprint: 'red', url: pull(2).url,
      item: { kind: 'github_ci', title: 'Checks failed on pull request #2', subtitle: 'lint · PR 2', occurredAt: 2000 },
    }]);
    expect(inbox.page('p2').items).toEqual([]);
  });
});

describe('github-hook-api', () => {
  const SECRET = 'whsec-super-secret-value';
  const CONFIG = { url: 'https://relay.example.com/api/webhooks/github', secret: SECRET };
  const NOW = 1_000_000;

  /** What `gh api --include` prints: status line, headers, blank line, body. */
  const answer = (status: number, body: unknown, headers: string[] = [], code = status < 300 ? 0 : 1) =>
    ({ code, stdout: `HTTP/2.0 ${status} X\r\n${headers.join('\r\n')}\r\n\r\n${JSON.stringify(body)}`, stderr: '' });
  const HOOK = { id: 7, active: true, events: ['push'], config: { url: CONFIG.url, content_type: 'json', insecure_ssl: '0' }, last_response: { code: 200, status: 'active', message: 'OK' } };

  const client = (run: RunHookGh): HookApiOptions => ({ run, now: () => NOW });
  const failing = async (status: number, body: unknown, headers: string[] = []) =>
    patchHook(client(async () => answer(status, body, headers)), 'o/r', 7, CONFIG);

  test('hook-client: secrets travel on stdin only and are never echoed, and GitHub failures map to clear problems', async () => {
    const run = vi.fn<RunHookGh>(async (args) => (args.includes('GET') ? answer(200, [HOOK]) : answer(args.some((a) => a.endsWith('/pings')) ? 204 : 200, HOOK)));
    const o = client(run);
    expect((await listHooks(o, 'o/r'))).toMatchObject({ ok: true, value: [{ id: 7 }] });
    expect(await createHook(o, 'o/r', CONFIG)).toMatchObject({ ok: true });
    expect(await patchHook(o, 'o/r', 7, CONFIG)).toMatchObject({ ok: true });
    expect(await pingHook(o, 'o/r', 7)).toMatchObject({ ok: true });
    expect(await deleteHook(o, 'o/r', 7)).toMatchObject({ ok: true });
    expect(run).toHaveBeenCalledTimes(5);
    for (const [args, stdin, env] of run.mock.calls) {
      expect(args).toContain('--input');
      expect(args[args.indexOf('--input') + 1]).toBe('-');
      expect(env).toEqual({ GH_DEBUG: '' });
      expect(args.join(' ')).not.toContain(SECRET);
      expect(() => JSON.parse(stdin)).not.toThrow();
    }
    const [create, patch] = [run.mock.calls[1]!, run.mock.calls[2]!];
    expect(JSON.parse(create[1]).config.secret).toBe(SECRET);
    expect(JSON.parse(patch[1]).config.secret).toBe(SECRET);
    expect(run.mock.calls[3]![0]).toContain('repos/o/r/hooks/7/pings');

    {
      const run = vi.fn<RunHookGh>(async () => answer(422, { message: 'Validation Failed' }));
      const result = await createHook(client(run), 'o/r', CONFIG);
      expect(JSON.stringify(result)).not.toContain(SECRET);
      expect(await listHooks(client(run), '--paginate/x')).toMatchObject({ ok: false, problem: 'rejected' });
      expect(run).toHaveBeenCalledTimes(1);
    }

    {
      expect(await failing(404, { message: 'Not Found' })).toMatchObject({ problem: 'no_admin', message: 'Not Found' });
      expect(await failing(422, { message: 'Validation Failed', errors: [{ message: 'Maximum number of webhooks exceeded' }] })).toMatchObject({ problem: 'hook_limit' });
      expect(await patchHook(client(async () => { throw new Error('spawn gh ENOENT'); }), 'o/r', 7, CONFIG)).toMatchObject({ problem: 'gh_missing' });
      expect(await failing(403, { message: 'API rate limit exceeded' }, ['x-ratelimit-remaining: 0', 'x-ratelimit-reset: 1700000000'])).toMatchObject({ problem: 'rate_limited', resetAt: 1_700_000_000_000 });

      expect(await deleteHook(client(async () => answer(404, { message: 'Not Found' })), 'o/r', 7)).toEqual({ ok: true, value: null });
      expect(await deleteHook(client(async () => answer(403, { message: 'Nope' })), 'o/r', 7)).toMatchObject({ problem: 'no_admin' });
    }
  });

});

describe('github-webhooks', () => {
  const URL_ = 'https://relay.example.com/api/webhooks/github';
  const key = Buffer.alloc(32, 7);

  interface FakeHook { id: number; active: boolean; events: string[]; config: { url: string; content_type: string; insecure_ssl: string; secret?: string }; last_response: { code: number | null; status: string; message: string | null } }
  const EVENTS = ['pull_request', 'pull_request_review', 'pull_request_review_comment', 'issue_comment', 'check_run', 'check_suite', 'status', 'push'];
  const hook = (id: number, url = URL_, last: FakeHook['last_response'] = { code: null, status: 'unused', message: null }): FakeHook =>
    ({ id, active: true, events: EVENTS, config: { url, content_type: 'json', insecure_ssl: '0' }, last_response: last });

  /** A small stand-in for GitHub's hooks REST API, speaking `gh api --include` output; `denied` repositories answer like one the user cannot administer (verbatim 404 body). */
  function fakeGithub(initial: Record<string, FakeHook[]> = {}) {
    const hooks = new Map<string, FakeHook[]>(Object.entries(initial));
    const denied = new Set<string>();
    const calls: string[] = [];
    const on: { call?: (call: string) => void } = {};
    let nextId = 100;
    const reply = (status: number, body: unknown) => ({ code: status < 300 ? 0 : 1, stdout: `HTTP/2.0 ${status} X\r\n\r\n${body === null ? '' : JSON.stringify(body)}` });
    const run: RunHookGh = async (args, stdin) => {
      const method = args[args.indexOf('-X') + 1];
      const [, owner, name, , id, tail] = (args.at(-1) as string).split('?')[0]!.split('/');
      const full = `${owner}/${name}`;
      const list = hooks.get(full) ?? [];
      calls.push(`${method} ${full}${id ? ` #${id}` : ''}${tail ? ` ${tail}` : ''}`);
      on.call?.(calls.at(-1) as string);
      if (denied.has(full)) return reply(404, { message: 'Not Found', status: '404' });
      const body = stdin === '' ? {} : (JSON.parse(stdin) as { config?: FakeHook['config']; events?: string[] });
      if (method === 'GET') return reply(200, list);
      if (tail === 'pings') return reply(204, null);
      if (method === 'POST') {
        const made = { ...hook(nextId++), config: { ...hook(0).config, ...body.config } };
        hooks.set(full, [...list, made]);
        return reply(201, made);
      }
      const found = list.find((h) => h.id === Number(id));
      if (found === undefined) return reply(404, { message: 'Not Found' });
      if (method === 'DELETE') {
        hooks.set(full, list.filter((h) => h !== found));
        return reply(204, null);
      }
      found.config = { ...found.config, ...body.config };
      return reply(200, found);
    };
    return { run, hooks, denied, calls, on };
  }

  function setup(initial: Record<string, FakeHook[]> = {}, repos: string[] = ['o/r']) {
    const clock = { now: 1_000_000 };
    const store = controlStore(clock);
    store.hostAccess.save({ publicUrl: 'https://relay.example.com' });
    store.projects.add({ id: 'p-c', name: 'C', path: '/projects/c', position: 2 });
    ['p-a', 'p-b', 'p-c'].slice(0, repos.length).forEach((id, i) => store.githubPulls.setProjectRepo(id, repos[i] as string));
    const github = fakeGithub(initial);
    let n = 0;
    const service = new GithubWebhooks({ store, box: new SecretBox(key, 1, 'github_webhook'), run: github.run, now: () => clock.now, makeSecret: () => `secret-${++n}` });
    const row = (repo = 'o/r') => store.githubWebhooks.get(repo);
    return { clock, store, github, service, row };
  }

  test('webhook-service-reconcile: one sealed-secret hook is created or adopted, duplicates removed and other hooks left alone', async () => {
    const { service, github, row, store } = setup();
    const atPing: unknown[] = [];
    github.on.call = (call) => { if (call.endsWith('pings')) atPing.push(service.secretForHook(100)); };
    await service.reconcile();
    expect(github.calls).toEqual(['GET o/r', 'POST o/r', 'POST o/r #100 pings']);
    expect(atPing).toEqual([['secret-1']]); // the sealed secret is saved before GitHub is asked to ping
    expect(row()).toMatchObject({ state: 'registered', hookId: 100, hookUrl: URL_ });
    expect(service.secretForHook(100)).toEqual(['secret-1']);
    expect(Buffer.from(row()?.secretBlob ?? []).includes('secret-1')).toBe(false); // sealed, never plain
    expect(service.delivered(100, 5)).toBe(true);
    expect(store.githubWebhooks.get('o/r')?.state).toBe('verified');
    github.calls.length = 0;
    await service.sync('o/r');
    expect(github.calls).toEqual(['GET o/r']); // a verified hook that needs no change is only read

    {
      const other = hook(5, 'https://ci.example.com/hook');
      const { service, github, row } = setup({ 'o/r': [other, hook(9), hook(7)] });
      await service.reconcile();
      expect(github.hooks.get('o/r')?.map((h) => h.id)).toEqual([5, 7]);
      expect(row()).toMatchObject({ hookId: 7, state: 'registered' });
      expect(github.calls.filter((c) => c.startsWith('POST o/r') && !c.includes('pings'))).toEqual([]);
      expect(github.calls).toContain('PATCH o/r #7'); // adopted: its secret is unknown, so it is patched with a new one
      expect(github.calls).toContain('POST o/r #7 pings');
    }
  });

  test('webhook-service-reconcile: a new public address moves hooks at once, and unwatched or address-less hooks are deleted', async () => {
    const { service, github, row, store } = setup({}, ['o/r', 'o/two']);
    await service.reconcile();
    expect([row('o/r')?.hookId, row('o/two')?.hookId]).toEqual([100, 101]);
    store.githubPulls.setProjectRepo('p-b', null);
    await service.reconcile();
    expect(github.hooks.get('o/two')).toEqual([]);
    expect(row('o/two')).toBeUndefined();
    expect(row('o/r')?.hookId).toBe(100);
    store.hostAccess.save({ publicUrl: null });
    await service.reconcile();
    expect(github.hooks.get('o/r')).toEqual([]);
    expect(row('o/r')).toBeUndefined();
    expect(await service.statusForProject('p-a')).toMatchObject({ state: 'no_public_url', instant: false });

    {
      const { service, github, row, store, clock } = setup();
      await service.reconcile();
      service.delivered(100, clock.now);
      const nudge = vi.spyOn(store.githubPulls, 'nudge');
      store.hostAccess.save({ publicUrl: 'https://new.example.com' });
      github.calls.length = 0;
      await service.reconcile();
      const moved = 'https://new.example.com/api/webhooks/github';
      expect(github.calls).toEqual(['GET o/r', 'PATCH o/r #100', 'POST o/r #100 pings']);
      expect(github.hooks.get('o/r')?.map((h) => h.config.url)).toEqual([moved]);
      expect(row()).toMatchObject({ hookId: 100, hookUrl: moved, state: 'registered' });
      expect(nudge).toHaveBeenCalledWith('o/r', { wholeRepo: true }); // not instant until the new address proves itself
    }
  });

  test('webhook-service-recovery: no admin access blocks one repository, removal sticks, and a rate limit pauses every call', async () => {
    const { service, github, row, store, clock } = setup({}, ['o/r', 'o/two']);
    github.denied.add('o/r');
    const nudge = vi.spyOn(store.githubPulls, 'nudge');
    await service.reconcile();
    expect(row('o/r')).toMatchObject({ state: 'blocked', problem: 'no_admin', nextSyncAt: clock.now + 6 * 3_600_000 });
    expect(row('o/two')?.state).toBe('registered');
    expect(store.githubPulls.watchedRepos().map((w) => w.repo)).toEqual(['o/r', 'o/two']); // still watched: the watcher keeps polling it
    expect(nudge).not.toHaveBeenCalled(); // it was never verified, so the 10-minute waits never applied
    expect(await service.statusForProject('p-a')).toMatchObject({ state: 'blocked', problem: 'no_admin', instant: false });
    github.calls.length = 0;
    await service.reconcile();
    expect(github.calls).toEqual([]);
    expect(await service.recheckAll()).toBe(2); // the blocked one and the one still waiting for GitHub's first message
    expect(github.calls).toEqual(['GET o/r', 'GET o/two', 'POST o/two #100 pings']);

    {
      const { service, github, row, clock } = setup();
      await service.reconcile();
      expect(await service.removeForProject('p-a')).toMatchObject({ state: 'removed' });
      expect(github.hooks.get('o/r')).toEqual([]);
      github.calls.length = 0;
      await service.reconcile();
      expect(github.calls).toEqual([]);
      expect(row()?.state).toBe('removed');

        const run = vi.fn<RunHookGh>(async () => ({ code: 1, stdout: `HTTP/2.0 403 X\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${clock.now / 1000 + 120}\r\n\r\n{"message":"API rate limit exceeded"}` }));
      const paused = setup();
      const svc = new GithubWebhooks({ store: paused.store, box: new SecretBox(key, 1, 'github_webhook'), run, now: () => paused.clock.now });
      await svc.reconcile();
      await svc.reconcile();
      expect(run).toHaveBeenCalledTimes(1);
      expect(paused.row()?.state).toBe('pending'); // a pause is not a problem
      paused.clock.now += 121_000;
      await svc.reconcile();
      expect(run).toHaveBeenCalledTimes(2);
    }
  });

  test('webhook-service-recovery: a renewed secret overlaps for 60 seconds, and a failed delivery drops to polling until a ping proves the hook', async () => {
    const { service, github, row, clock } = setup();
    await service.reconcile();
    service.delivered(100, clock.now);
    const before = row()?.secretBlob;
    const status = await service.registerForProject('p-a');
    expect(github.calls).toContain('PATCH o/r #100');
    expect(row()?.secretBlob).not.toEqual(before);
    expect(row()).toMatchObject({ hookId: 100, state: 'registered' }); // a renewed secret must prove itself again
    expect(status).toMatchObject({ state: 'registered', instant: false });
    expect(service.secretForHook(100)).toEqual(['secret-2', 'secret-1']);
    clock.now += 59_999;
    expect(service.secretForHook(100)).toEqual(['secret-2', 'secret-1']);
    clock.now += 1;
    expect(service.secretForHook(100)).toEqual(['secret-2']);

    {
      const { service, github, row, store, clock } = setup({}, ['o/r', 'o/two']);
      await service.reconcile();
      service.delivered(100, clock.now);
      service.delivered(101, clock.now);
      const nudge = vi.spyOn(store.githubPulls, 'nudge');
      github.hooks.get('o/r')![0]!.last_response = { code: 403, status: 'failed', message: 'Forbidden' }; // Cloudflare Access answering instead of Relay
      const soon = vi.spyOn(service, 'reconcileSoon');
      await service.sync('o/r');
      expect(row()).toMatchObject({ state: 'registered', problem: 'delivery_blocked', lastResponseCode: 403 });
      expect(nudge).toHaveBeenCalledWith('o/r', { wholeRepo: true });
      expect(row('o/two')?.state).toBe('verified');
      expect(store.githubWebhooks.listDue(clock.now, 10).map((r) => r.repo)).toContain('o/two'); // sibling due for a read-back now
      expect(soon).toHaveBeenCalled();
      expect(await service.statusForProject('p-a')).toMatchObject({ state: 'registered', problem: 'delivery_blocked', instant: false });
      expect(github.calls.at(-1)).toBe('POST o/r #100 pings'); // GitHub never redelivers: a broken hook is pinged so a fixed route can prove itself
      github.calls.length = 0;
      await service.recheckAll(); // the owner fixed the route and clicks "Check again": the stale 403 is still GitHub's last record
      expect(github.calls.filter((c) => c.startsWith('POST o/r #100'))).toEqual(['POST o/r #100 pings']);
      expect(service.delivered(100, clock.now)).toBe(true);
      expect(row()?.state).toBe('verified');
    }
  });

});
