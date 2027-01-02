import { serverToEngine, type EngineToServer, type RunId, type SessionId, type ServerToEngine } from '@relay-v3/contract';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Handoffs } from '../../src/supervisor/handoffs';
import { TriggerWake } from '../../src/control/trigger-wake';
import { addWorker, controlStore, fakeTools, testGovernor } from './fixture';
import { EngineSupervisor, globalHandlers, LeaseArbiter, SubscriptionService, type EngineChild } from '../../src/index';

const IDLE_MS = 60_000;
const RUN = '9e8d7c6b-5a49-4382-8170-6f5e4d3c2b1a' as RunId;

/** A forked engine stand-in: what the server sends lands in `sent`; `say` is the engine speaking; `exit` is it dying. */
function fakeChild() {
  const emitter = new EventEmitter();
  const sent: ServerToEngine[] = [];
  const exit = (): void => void emitter.emit('exit', 1, null);
  const child = Object.assign(emitter, { connected: true, send: (message: ServerToEngine) => sent.push(message) > 0, kill: () => (exit(), true) });
  const fail = () => emitter.emit('error', new Error('engine failed to start'));
  return { child: child as unknown as EngineChild, sent, exit, fail, say: (message: EngineToServer) => void emitter.emit('message', message) };
}

function host(checkInFull = true, secrets?: () => Record<string, Record<string, string>>) {
  const clock = { now: 1_000 };
  const store = controlStore(clock);
  const children = new Map<string, ReturnType<typeof fakeChild>[]>();
  const spawn = vi.fn((project: { id: string }) => {
    const engine = fakeChild();
    children.set(project.id, [...(children.get(project.id) ?? []), engine]);
    return engine.child;
  });
  const leases = new LeaseArbiter(store, {
    governor: testGovernor().governor,
    ttlMs: 60_000,
    send: (projectId, answer) => supervisor.send(projectId, answer),
    now: () => clock.now,
  });
  const route = vi.fn((projectId: string, message: EngineToServer) => {
    if (message.type === 'sync.triggers') wake.hint(projectId, message);
  });
  const supervisor = new EngineSupervisor({ store, leases, spawn, route, receiveHandoff: (id, ack) => handoffs.receiveHandoff(id, ack), catalog: () => [], subscriptions: () => [], ...(secrets ? { secrets } : {}), idleMs: IDLE_MS, checkInFull, maxParallelSlices: () => leases.maxParallelSlices() });
  const handoffs = new Handoffs({ pending: store.pendingHandoffs, engines: supervisor, diagnose: vi.fn() });
  const wake = new TriggerWake({ engines: supervisor, exists: (id) => store.projects.get(id) !== undefined, now: Date.now, persistence: store.triggerHints });
  /** The latest engine spawned for `projectId`. */
  const engine = (projectId: string) => children.get(projectId)!.at(-1)!;
  /** Holds `projectId` and lets its newest engine say it is ready. */
  const holdReady = async (projectId: string) => {
    const held = supervisor.hold(projectId);
    engine(projectId).say({ type: 'lifecycle.ready', version: '3.0.0' });
    return held;
  };
  return { store, leases, spawn, supervisor, engine, holdReady, route, wake, handoffs, clock };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const summary = { title: '', active: 2, queued: 3, releaseReady: 0, updatedAt: 5_000 };

test('a hibernated project serves its last synced summary from global.db with no engine running', async () => {
  const { store, spawn, supervisor, engine, holdReady } = host();
  const release = await holdReady('p-a');
  const pull = { prNumber: 7, prKind: 'slice', localId: 's1', repo: 'o/r', title: 'T', url: 'https://github.com/o/r/pull/7', branch: 'relay/s1', headSha: null } as const;
  engine('p-a').say({ type: 'sync.summary', summary, openPulls: [pull], pullPage: { generation: 1, offset: 0, total: 1 } });

  release();
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  engine('p-a').exit();

  expect(supervisor.active()).toEqual([]);
  expect(['p-a', 'p-b'].map((id) => supervisor.state(id))).toEqual(['cold', 'cold']);
  expect(store.projects.list().map((project) => project.summary)).toEqual([
    { ...summary, title: 'A' },
    { title: 'B', active: 0, queued: 0, releaseReady: 0, updatedAt: 1_000 },
  ]);
  expect(spawn).toHaveBeenCalledTimes(1);
  // the open pull requests it reported stay watchable by the host
  expect(store.githubPulls.listDue(1_000, 10)).toMatchObject([{ projectId: 'p-a', repo: 'o/r', prNumber: 7 }]);

  // a renamed project keeps its name over the folder's, which its engine goes on reporting
  store.projects.rename('p-a', 'Renamed');
  await holdReady('p-a');
  engine('p-a').say({ type: 'sync.summary', summary: { ...summary, title: 'folder-name' } });
  expect(store.projects.get('p-a')?.summary.title).toBe('Renamed');

  // repo three-state: a name starts watching, omitted (remote unreadable) keeps watch, ownership and alerts, null stops and clears them
  expect(store.githubPulls.watchedRepos()).toEqual([]);
  engine('p-a').say({ type: 'sync.summary', summary, githubRepo: 'o/r' });
  const watched = [{ projectId: 'p-a', repo: 'o/r', watchedSince: 1_000 }];
  expect(store.githubPulls.watchedRepos()).toEqual(watched);
  expect(store.githubPulls.adopt('p-a', { repo: 'o/r', prNumber: 8, title: 'Mine', url: 'https://github.com/o/r/pull/8', branch: 'b8' })).toEqual({ ok: true });
  store.githubPulls.recordObservation('p-a', 7, { headSha: null, ci: 'red', review: null, conflict: null, summary: {}, nextAt: 0 });
  const held = () => store.githubPulls.listDue(1_000, 10).map((due) => `${due.prNumber}:${due.linked ? 'linked' : ''}${due.adopted ? 'adopted' : ''}`);
  expect(held()).toEqual(['7:linked', '8:adopted']);
  engine('p-a').say({ type: 'sync.summary', summary });
  expect(store.githubPulls.watchedRepos()).toEqual(watched);
  expect(held()).toEqual(['7:linked', '8:adopted']);
  expect(store.githubPulls.listActiveAlerts('p-a')).toMatchObject([{ prNumber: 7, kind: 'ci', fingerprint: 'red' }]);
  const links = Array.from({ length: 201 }, (_, i) => ({ ...pull, prNumber: i + 101, localId: `s${i + 101}`, url: `https://github.com/o/r/pull/${i + 101}` }));
  const page = (generation: number, offset: number, repo = 'o/r') => engine('p-a').say({
    type: 'sync.summary', summary, githubRepo: repo, pullPage: { generation, offset, total: links.length },
    openPulls: links.slice(offset, offset + 100).map(link => ({ ...link, repo })),
  });
  page(1, 0, 'other/repo');
  page(1, 200, 'other/repo'); // missing middle
  expect(store.githubPulls.watchedRepos()).toEqual(watched);
  expect(held()).toEqual(['7:linked', '8:adopted']);
  page(2, 0);
  page(2, 100);
  page(1, 200); // right offset, wrong generation
  expect(held()).toEqual(['7:linked', '8:adopted']);
  page(2, 200);
  const due = store.githubPulls.listDue(1_000, 203);
  expect(due.filter(row => row.linked).map(row => row.prNumber)).toEqual(links.map(link => link.prNumber));
  expect(due.find(row => row.prNumber === 7)?.linked).toBe(false);

  const alertsOff = (generation: number) => engine('p-a').say({
    type: 'sync.summary', summary, githubRepo: null, openPulls: [], pullPage: { generation, offset: 0, total: 0 },
  });
  alertsOff(1);
  expect(store.githubPulls.watchedRepos()).toEqual(watched);
  expect(store.githubPulls.listDue(1_000, 203)).toEqual(due);
  alertsOff(3);
  expect(store.githubPulls.watchedRepos()).toEqual([]);
  expect(store.githubPulls.listDue(1_000, 10)).toEqual([]);
  expect(store.githubPulls.listActiveAlerts('p-a')).toEqual([]);
});

test('checked by type alone, a relayed frame is passed on as it came, while a host call outside the allowlist is still refused', async () => {
  const { engine, holdReady, route } = host(false);
  const refused = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await holdReady('p-a');
  const deepBad = { type: 'view.patch', subId: 's', rev: 1, view: { name: 'roadmapScope', value: { milestones: 'not a list' } } };
  engine('p-a').say(deepBad as unknown as EngineToServer);
  engine('p-a').say({ type: 'host.call', callId: 'c-1', call: { name: 'global.server.act', input: { action: 'update' } } } as unknown as EngineToServer);

  const sessionId = '0efb884a-2222-4333-8444-555555555555' as SessionId;
  const preview = { type: 'preview.command', callId: 1, command: { tool: 'upstream', input: { sessionId } } } as const;
  engine('p-a').say(preview);
  expect(route.mock.calls).toEqual([['p-a', deepBad], ['p-a', preview]]);
  expect(refused).toHaveBeenCalledWith(expect.stringContaining('refused a message from the engine of p-a'), expect.anything());
  refused.mockRestore();
});

const bucket = { dayUtc: '1970-01-01', subscriptionId: 'claude', runner: 'claude', model: 'opus', role: 'lead', turns: 1, inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, cacheDenomTokens: 0, outputTokens: 5, costUsd: 0.1, partialTurns: 0 } as const;

test('an engine\'s usage turns and backfills reach the ledger once and a malformed one is refused, and a wake carries the ledger\'s watermark', async () => {
  const { store, engine, holdReady } = host();
  const refused = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  store.tokenUsage.recordTurn('p-a', { turnId: 7, minActiveTurnId: null, bucket });
  await holdReady('p-a');
  expect(engine('p-a').sent.find((message) => message.type === 'lifecycle.wake')).toEqual({ type: 'lifecycle.wake', projectId: 'p-a', usageWatermark: { lastTurnId: 7, alreadyCountedTurnIds: [] } });
  engine('p-a').say({ type: 'usage.backfill', upToTurnId: 7, buckets: [], final: true });

  engine('p-a').say({ type: 'usage.turn', turnId: 8, minActiveTurnId: null, bucket });
  engine('p-a').say({ type: 'usage.turn', turnId: 8, minActiveTurnId: null, bucket });
  engine('p-a').say({ type: 'usage.turn', turnId: 9, minActiveTurnId: null, bucket: { ...bucket, dayUtc: 'today' } } as unknown as EngineToServer);

  expect(store.tokenUsage.summary(7).totals).toMatchObject({ turns: 2 });

  const backfill = { type: 'usage.backfill', upToTurnId: 12, buckets: [bucket], final: true } as const;
  engine('p-a').say(backfill);
  engine('p-a').say(backfill);
  engine('p-a').say({ ...backfill, upToTurnId: 13, buckets: Array.from({ length: 501 }, () => bucket) } as unknown as EngineToServer);

  expect(store.tokenUsage.summary(7).totals).toMatchObject({ turns: 3 });
  expect(store.tokenUsage.watermark('p-a')).toEqual({ lastTurnId: 12, alreadyCountedTurnIds: [] });
  expect(refused).toHaveBeenCalledWith(expect.stringContaining('refused a message from the engine of p-a'), expect.anything());
  refused.mockRestore();
});

test('live turns wait for the wake backfill to end, so none buries what it is to count, and those it counted are not counted twice', async () => {
  const { store, engine, holdReady } = host();
  await holdReady('p-a');
  engine('p-a').say({ type: 'usage.turn', turnId: 20, minActiveTurnId: null, bucket });
  expect(store.tokenUsage.watermark('p-a')).toEqual({ lastTurnId: 0, alreadyCountedTurnIds: [] });

  // the backfill counted turns 1-20 (turn 20 among them) in two chunks; its first chunk alone already moves the watermark
  engine('p-a').say({ type: 'usage.backfill', upToTurnId: 10, buckets: [{ ...bucket, turns: 10 }], final: false });
  expect(store.tokenUsage.watermark('p-a').lastTurnId).toBe(10);
  engine('p-a').say({ type: 'usage.backfill', upToTurnId: 20, buckets: [{ ...bucket, turns: 10 }], final: true });
  engine('p-a').say({ type: 'usage.turn', turnId: 21, minActiveTurnId: null, bucket });

  expect(store.tokenUsage.summary(7).totals).toMatchObject({ turns: 21 });
  expect(store.tokenUsage.watermark('p-a').lastTurnId).toBe(21);
});

test('a failed live usage write holds the recovery cutoff below the lost turn, so the next wake replays it', async () => {
  const { store, engine, holdReady } = host();
  const refused = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await holdReady('p-a');
  vi.spyOn(store.tokenUsage, 'recordTurn').mockImplementationOnce(() => {
    throw new Error('database is locked');
  });
  // turn 5 fails as the held turns are replayed; neither the held turn after it nor a later live one moves past it
  engine('p-a').say({ type: 'usage.turn', turnId: 5, minActiveTurnId: null, bucket });
  engine('p-a').say({ type: 'usage.turn', turnId: 6, minActiveTurnId: null, bucket });
  engine('p-a').say({ type: 'usage.backfill', upToTurnId: 0, buckets: [], final: true });
  engine('p-a').say({ type: 'usage.turn', turnId: 7, minActiveTurnId: null, bucket });

  expect(store.tokenUsage.watermark('p-a')).toEqual({ lastTurnId: 4, alreadyCountedTurnIds: [6, 7] });
  expect(store.tokenUsage.summary(7).totals).toMatchObject({ turns: 2 });
  refused.mockRestore();
});

test('a refused backfill chunk stops the rest, and live turns stay held (bounded) so none buries what it missed', async () => {
  const { store, engine, holdReady } = host();
  const refused = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await holdReady('p-a');
  engine('p-a').say({ type: 'usage.backfill', upToTurnId: 10, buckets: [{ ...bucket, turns: 10 }], final: false });
  engine('p-a').say({ type: 'usage.backfill', upToTurnId: 20, buckets: Array.from({ length: 501 }, () => bucket), final: false } as unknown as EngineToServer);
  engine('p-a').say({ type: 'usage.backfill', upToTurnId: 30, buckets: [{ ...bucket, turns: 10 }], final: true });
  for (let turnId = 31; turnId < 31 + 300; turnId += 1) engine('p-a').say({ type: 'usage.turn', turnId, minActiveTurnId: null, bucket });

  expect(store.tokenUsage.watermark('p-a').lastTurnId).toBe(10);
  expect(store.tokenUsage.summary(7).totals).toMatchObject({ turns: 10 });
  refused.mockRestore();
});

test('a cold project retries pending pulls and a late acknowledgement cannot clear a newer merge', async () => {
  const { spawn, supervisor, engine, store, clock, handoffs } = host(false);
  const repo = 'o/r';
  store.githubPulls.syncProjectPulls('p-a', [1, 2].map(prNumber => ({
    repo, prNumber, prKind: 'slice', localId: String(prNumber), title: 'linked', url: 'u', branch: 'b',
  })));
  const observe = (prNumber: number, state: string) => store.githubPulls.recordObservation('p-a', prNumber, {
    headSha: null, ci: null, review: null, conflict: null, summary: { state }, nextAt: 0,
  });
  observe(1, 'CLOSED');
  observe(2, 'MERGED');
  const first = handoffs.sweep();
  expect(supervisor.state('p-a')).toBe('starting');
  const child = engine('p-a');
  child.say({ type: 'lifecycle.ready', version: '3.0.0' });
  await first;
  const pulls = () => child.sent.splice(0).filter(message => message.type === 'handoff.pull');
  const pull = { type: 'handoff.pull', repo, prNumber: 1, generation: 1 } as const;
  expect(pulls()).toEqual(expect.arrayContaining([pull, { ...pull, prNumber: 2 }]));
  const ack = { ...pull, type: 'handoff.pullAck', outcome: 'reconciled' } as const;
  observe(1, 'OPEN');
  observe(1, 'MERGED');
  child.say(ack);
  child.say({ ...ack, prNumber: 2, outcome: 'pending' });
  await handoffs.sweep();
  expect(pulls()).toEqual([{ ...pull, generation: 2 }]);
  child.say({ ...ack, generation: 2 });
  clock.now += 120_000;
  await handoffs.sweep();
  expect(pulls()).toEqual([{ ...pull, prNumber: 2 }]);
  child.say({ ...ack, prNumber: 2 });
  clock.now += 120_000;
  await handoffs.sweep();
  expect(pulls()).toEqual([]);
  expect(spawn).toHaveBeenCalledTimes(1);
});

test('concurrent wakes spawn one engine, which gets every snapshot on wake and again on a mutation', async () => {
  const { store, spawn, supervisor, engine } = host(true, () => ({ claude: { ANTHROPIC_API_KEY: 'sk-ant-test' } }));
  const holds = [supervisor.hold('p-a'), supervisor.hold('p-a'), supervisor.wake('p-a')];
  expect(supervisor.state('p-a')).toBe('starting');
  engine('p-a').say({ type: 'lifecycle.ready', version: '3.0.0' });
  await Promise.all(holds);

  expect(spawn).toHaveBeenCalledTimes(1);
  const types = () => engine('p-a').sent.map((message) => serverToEngine.parse(message).type);
  expect(types()).toEqual(['snapshot.config', 'snapshot.workflows', 'snapshot.secrets', 'snapshot.mcp', 'lifecycle.wake', 'snapshot.quota']);
  expect(engine('p-a').sent[0]).toMatchObject({ maxParallelSlices: 1 }); // the cold start carries the governor's limit
  expect(engine('p-a').sent[2]).toEqual({ type: 'snapshot.secrets', secrets: { claude: { ANTHROPIC_API_KEY: 'sk-ant-test' } } });

  const subscriptions = new SubscriptionService(store, supervisor, fakeTools());
  const rpc = globalHandlers({ store, engines: supervisor, subscriptions });
  store.workflows.seedDefaults();
  const feature = store.workflows.list().find(({ workflow }) => workflow.slug === 'feature')!.workflow;
  await rpc['global.workflows.change']({ op: 'save', projectId: 'p-a', workflow: { ...feature, title: 'A feature' } });
  await rpc['global.subscriptions.change']({ op: 'add', providerKey: 'claude', label: 'Claude' });

  expect(types().slice(6)).toEqual(['snapshot.workflows', 'snapshot.quota']);
  expect(supervisor.state('p-b')).toBe('cold');
});

test('an engine drains once idle, held off by its leases; one that crashes gives its leases to the next waiter', async () => {
  const { store, supervisor, engine, holdReady, spawn, wake } = host();
  const hints = store.triggerHints;
  hints.set('p-a', { nextScheduleAt: null, hasPreviewTrigger: true });
  const start = spawn.getMockImplementation()!;
  spawn.mockImplementationOnce((project) => {
    expect(hints.get(project.id)).toMatchObject({ generation: expect.any(Number), hasPreviewTrigger: true });
    return start(project);
  });
  const release = await holdReady('p-a');
  const first = hints.get('p-a')!.generation!;
  const idle = { type: 'sync.triggers', nextScheduleAt: null, hasPreviewTrigger: false } as const;
  engine('p-a').say(idle);
  expect(hints.get('p-a')?.generation).toBe(first);
  engine('p-a').say({ type: 'lease.request', requestId: 'r1', kind: 'agent', runId: RUN });
  release();
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  expect(supervisor.state('p-a')).toBe('active'); // its agent lease keeps it up

  const leaseId = engine('p-a').sent.find((message) => message.type === 'lease.grant')!.leaseId;
  engine('p-a').say({ type: 'lease.release', leaseId });
  await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
  expect(supervisor.state('p-a')).toBe('active');
  await vi.advanceTimersByTimeAsync(1);
  expect(supervisor.state('p-a')).toBe('draining');
  expect(engine('p-a').sent.at(-1)).toEqual({ type: 'lifecycle.drain', reason: 'idle' });
  engine('p-a').say({ type: 'sync.summary', summary });
  const next = { nextScheduleAt: Date.now() + IDLE_MS, hasPreviewTrigger: true };
  engine('p-a').say({ type: 'sync.triggers', ...next });
  expect(hints.get('p-a')?.generation).toBe(first);
  engine('p-a').say({ type: 'lifecycle.drained' });
  expect(hints.get('p-a')).toEqual({ ...next, generation: null });
  engine('p-a').exit();
  expect(supervisor.state('p-a')).toBe('cold');
  expect(store.projects.get('p-a')?.summary).toEqual({ ...summary, title: 'A' });

  // p-a wakes again and takes the one agent slot; p-b waits for it; p-a crashes
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  const due = hints.page(Date.now()).rows[0]!;
  const scheduled = wake.sweep();
  engine('p-a').say({ type: 'lifecycle.ready', version: '3.0.0' });
  expect(await scheduled).toEqual(['p-a']);
  expect(hints.claim(due, Date.now())).toBeUndefined();
  hints.drained('p-a', first, idle);
  expect(hints.get('p-a')).toMatchObject({ generation: expect.any(Number), hasPreviewTrigger: true });
  engine('p-a').say({ type: 'lease.request', requestId: 'r2', kind: 'agent', runId: RUN });
  await holdReady('p-b');
  engine('p-b').say({ type: 'lease.request', requestId: 'r3', kind: 'agent', runId: RUN });
  expect(engine('p-b').sent.some((message) => message.type === 'lease.grant')).toBe(false);
  engine('p-a').exit();

  expect(supervisor.state('p-a')).toBe('cold');
  expect(supervisor.active()).toEqual(['p-b']);
  expect(engine('p-b').sent.at(-1)).toMatchObject({ type: 'lease.grant', requestId: 'r3' });
});

test('concurrent restarts drain the engine once and share one fresh engine, which is not restarted as a crash', async () => {
  const { store, spawn, supervisor, engine, holdReady } = host();
  store.projects.setSummary('p-a', { ...summary, title: 'A' });
  await holdReady('p-a');
  const old = engine('p-a');

  const restarts = [supervisor.restart('p-a'), supervisor.restart('p-a')];
  expect(supervisor.state('p-a')).toBe('draining');
  expect(old.sent.filter((message) => message.type === 'lifecycle.drain')).toEqual([{ type: 'lifecycle.drain', reason: 'restart' }]);
  old.exit();
  await vi.advanceTimersByTimeAsync(0);
  expect(spawn).toHaveBeenCalledTimes(2);
  engine('p-a').say({ type: 'lifecycle.ready', version: '3.0.0' });
  await Promise.all(restarts);

  expect(supervisor.state('p-a')).toBe('active');
  // the drained exit was asked for: no backoff restart is scheduled behind it
  await vi.advanceTimersByTimeAsync(60_000);
  expect(spawn).toHaveBeenCalledTimes(2);
});

test('work that needs the engine stopped runs one caller at a time, and a wake waits for all of it', async () => {
  const { spawn, supervisor, engine } = host();
  const log: string[] = [];
  const work = (name: string) => supervisor.whileStopped('p-a', async () => {
    log.push(`${name} in`);
    await new Promise<void>((done) => setTimeout(done, 10));
    log.push(`${name} out`);
  });

  const all = [work('a'), work('b'), work('c')];
  const woken = supervisor.wake('p-a');
  await vi.advanceTimersByTimeAsync(20);
  expect(spawn).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10);
  await Promise.all(all);
  expect(log).toEqual(['a in', 'a out', 'b in', 'b out', 'c in', 'c out']);
  engine('p-a').say({ type: 'lifecycle.ready', version: '3.0.0' });
  await woken;
});

test('active crashes and failed idle recoveries share bounded backoff and stop after the cap', async () => {
  const { store, spawn, supervisor, engine, holdReady, wake } = host();
  store.projects.setSummary('p-a', { ...summary, title: 'A' });
  const releaseA = await holdReady('p-a');
  releaseA();

  // Crash #1 -> restarts after 1s, #2 -> 2s, #3 -> 4s, #4 -> 8s, #5 -> 16s, #6 -> capped (no restart).
  const delays = [1_000, 2_000, 4_000, 8_000, 16_000];
  for (const [i, delay] of delays.entries()) {
    engine('p-a').exit();
    expect(supervisor.state('p-a')).toBe('cold');
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(spawn).toHaveBeenCalledTimes(i + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawn).toHaveBeenCalledTimes(i + 2);
  }
  engine('p-a').exit();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(spawn).toHaveBeenCalledTimes(6); // 1 initial + 5 bounded restarts, never more

  expect(await wake.sweep()).toEqual([]); // a sweep cannot bypass the cap

  // Without active work only the recovery sweep may restart it, once.
  const releaseB = await holdReady('p-b');
  releaseB();
  const spawnsBeforeB = spawn.mock.calls.length;
  engine('p-b').exit();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(spawn).toHaveBeenCalledTimes(spawnsBeforeB);
  const recovery = wake.sweep();
  await vi.advanceTimersByTimeAsync(0);
  expect(supervisor.state('p-b')).toBe('starting');
  engine('p-b').say({ type: 'lifecycle.ready', version: '3.0.0' });
  expect(await recovery).toEqual(['p-b']);
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  const empty = { type: 'sync.triggers', nextScheduleAt: null, hasPreviewTrigger: false } as const;
  engine('p-b').say(empty);
  engine('p-b').exit(); // final acknowledgement lost
  expect(store.triggerHints.get('p-b')?.generation).toEqual(expect.any(Number));
  expect(await wake.sweep()).toEqual([]);

  const release = await holdReady('p-b');
  release();
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  engine('p-b').say(empty);
  engine('p-b').say({ type: 'lifecycle.drained' });
  engine('p-b').exit();
  expect(store.triggerHints.get('p-b')).toBeUndefined();
  expect(await wake.sweep()).toEqual([]);

  // A marker left by a previous server must survive a failed start even with no active work.
  store.triggerHints.starting('p-b', Date.now() - IDLE_MS);
  const failed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  spawn.mockImplementationOnce(() => { throw new Error('cannot spawn'); });
  expect(await wake.sweep()).toEqual([]);
  failed.mockRestore();
  const failedGeneration = store.triggerHints.get('p-b')!.generation;
  await vi.advanceTimersByTimeAsync(999);
  expect(await wake.sweep()).toEqual([]);
  expect(supervisor.state('p-b')).toBe('cold');
  await vi.advanceTimersByTimeAsync(1);
  expect(supervisor.state('p-b')).toBe('starting');
  expect(store.triggerHints.get('p-b')!.generation).not.toBe(failedGeneration);
  engine('p-b').say({ type: 'lifecycle.ready', version: '3.0.0' });
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  expect(supervisor.state('p-b')).toBe('draining');
  engine('p-b').say(empty);
  engine('p-b').say({ type: 'lifecycle.drained' });
  engine('p-b').exit();
  expect(store.triggerHints.get('p-b')).toBeUndefined();
  expect(await wake.sweep()).toEqual([]);

  // A child error followed by pre-ready exits spends the same bounded retry budget.
  store.triggerHints.starting('p-b', Date.now());
  const beforeFailures = spawn.mock.calls.length;
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const attempt = wake.sweep();
  await vi.advanceTimersByTimeAsync(0);
  engine('p-b').fail();
  expect(await attempt).toEqual([]);
  for (const delay of delays) {
    await vi.advanceTimersByTimeAsync(delay);
    expect(supervisor.state('p-b')).toBe('starting');
    engine('p-b').exit();
  }
  await vi.advanceTimersByTimeAsync(120_000);
  errors.mockRestore();
  expect(spawn).toHaveBeenCalledTimes(beforeFailures + 1 + delays.length);
  expect(await wake.sweep()).toEqual([]);

  // Stopping a starting engine intentionally does not trigger auto-restart even when active work exists.
  const spawnsBeforeStop = spawn.mock.calls.length;
  const waking = supervisor.wake('p-a');
  expect(supervisor.state('p-a')).toBe('starting');
  await supervisor.stop('p-a');
  await expect(waking).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(spawn).toHaveBeenCalledTimes(spawnsBeforeStop + 1);
  expect(supervisor.state('p-a')).toBe('cold');
});

test('a worker\'s slot goes back when its engine exits, and a cancelled one lets the engine idle without waking a sleeping one', async () => {
  const { store, leases, spawn, supervisor, engine, holdReady } = host();
  const one = addWorker(store, 'one');
  const ask = (projectId: string, requestId: string) => engine(projectId).say({ type: 'lease.request', requestId, kind: 'agent', runId: RUN, remoteTool: 'claude' });
  const releaseA = await holdReady('p-a');
  const releaseB = await holdReady('p-b');
  ask('p-a', 'a1');
  engine('p-a').say({ type: 'lease.request', requestId: 'l1', kind: 'agent', runId: RUN }); // this computer's only slot is taken, so b1 waits for the worker
  ask('p-b', 'b1');
  engine('p-a').exit();
  expect(engine('p-b').sent.at(-1)).toMatchObject({ type: 'lease.grant', requestId: 'b1', workerId: one });

  releaseA();
  releaseB();
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  expect(supervisor.state('p-b')).toBe('active'); // its remote lease keeps it up
  store.workers.setStatus(one, 'offline');
  leases.workersChanged();
  expect(engine('p-b').sent.at(-1)).toMatchObject({ type: 'lease.cancel' });
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  expect(supervisor.state('p-b')).toBe('draining');
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(supervisor.state('p-a')).toBe('cold');
});
