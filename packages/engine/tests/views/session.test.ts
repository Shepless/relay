import { engineToServer } from '@relay-v3/contract';
import { DomainEventsStore, openProjectDatabase, RoadmapStore } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { join } from 'node:path';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { testEngine } from '../_helpers/views';
import { withLease } from '../../src/views/session';

const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

const engine: typeof testEngine = (...args) => {
  const built = testEngine(...args);
  made.push(built);
  return built;
};

test('the engine keeps the host snapshots, answers views and RPC, and renews leases over IPC', async () => {
  const { session, sent } = engine();
  await session.receive({ type: 'snapshot.workflows', workflows: [], catalog: [] });
  await session.receive({ type: 'snapshot.quota', quota: { subscriptions: [] } });
  await session.receive({ type: 'snapshot.config', config: { settings: {} } });
  await session.receive({ type: 'view.sub', subId: 'v1', view: { name: 'plan', projectId: 'p1' } });
  await session.receive({ type: 'rpc.call', callId: 1, call: { name: 'roadmap.get', input: {} } });
  await session.receive({ type: 'rpc.call', callId: 2, call: { name: 'global.server.status', input: {} } });
  const renewed = session.renewLease('lease-1', 'agent');
  const renew = sent.at(-1);
  if (renew?.type !== 'lease.renew') throw new Error('expected a lease.renew');
  await session.receive({ type: 'lease.deny', requestId: renew.requestId, reason: 'expired' });

  expect(session.snapshots).toEqual({ workflows: { workflows: [], catalog: [] }, quota: { subscriptions: [] }, config: { settings: {} }, secrets: {}, mcp: [] });
  const servers = [{ id: 'docs', slug: 'docs', scope: 'all_agents' }] as const;
  await session.receive({ type: 'snapshot.mcp', servers });
  expect(session.snapshots.mcp).toEqual(servers);
  expect(await renewed).toBe('expired');
  expect(sent.slice(0, 4)).toEqual([
    { type: 'lifecycle.ready', version: '3.0.0' },
    { type: 'view.patch', subId: 'v1', rev: 1, view: { name: 'plan', value: { milestones: [] } } },
    { type: 'rpc.answer', callId: 1, answer: { name: 'roadmap.get', output: { milestones: [] } } },
    { type: 'rpc.error', callId: 2, error: { code: 'notFound', message: 'This engine does not answer global.server.status', reason: 'not_available_here' } },
  ]);
  await expect(session.receive({ type: 'snapshot.quota' } as never)).rejects.toThrow();
});

const emptyPullReport = (generation: number) => ({ openPulls: [], pullPage: { generation, offset: 0, total: 0 } });

test('an idle drain maintains and closes the database, and reports its summary last', async () => {
  let openAtClose: boolean | undefined;
  const wakes = { close: vi.fn(() => void (openAtClose = conn.db.isOpen)) };
  const { session, conn, dir, sent, closed } = engine(undefined, undefined, undefined, undefined, undefined, wakes);
  const roadmap = new RoadmapStore(conn, () => 1);
  roadmap.addMilestone({ id: 'm1', title: 'Engine', position: 1 });
  roadmap.addSlice({ id: 's1', milestoneId: 'm1', title: 'Drain', position: 1 });
  // A queued slice; active slices running, retrying (no hold, a due retry), held at a gate, for a decision, at the owner's
  // request, for quota and stopped: only unheld ones count as active.
  const holds = [null, null, 'waiting_owner', 'needs_decision', 'owner_requested', 'quota', 'stopped'];
  holds.forEach((_, i) => roadmap.addSlice({ id: `a${i}`, milestoneId: 'm1', title: 'Held', position: i + 2 }));
  conn.db.exec(`UPDATE slices SET state = 'queued' WHERE id = 's1'; UPDATE slices SET state = 'active' WHERE id <> 's1';
    INSERT INTO pipeline_runtime (slice_id, next_retry_at, updated_at) VALUES ('a1', 99, 1);
    ${holds.map((code, i) => code && `UPDATE slices SET hold_code = '${code}', hold_message = 'why', hold_since = 1 WHERE id = 'a${i}';`).join(' ')}`);
  const seen: string[] = [];
  const prepare = conn.prepare.bind(conn);
  Object.assign(conn, { prepare: (sql: string) => (seen.push(sql), prepare(sql)) });

  await Promise.all([session.receive({ type: 'lifecycle.drain', reason: 'idle' }), session.drain()]);

  expect(conn.db.isOpen).toBe(false);
  // Wakes are closed once, while the database is still open to be closed after them.
  expect(wakes.close).toHaveBeenCalledTimes(1);
  expect(openAtClose).toBe(true);
  expect(closed()).toBe(true);
  expect(sent.slice(-2)).toEqual([
    { type: 'sync.summary', summary: { title: '', active: 2, queued: 1, releaseReady: 0, updatedAt: 42 }, ...emptyPullReport(1) },
    { type: 'lifecycle.drained', schedule: { nextScheduleAt: null, hasPreviewTrigger: false } },
  ]);
  // Its counts each seek an index (running and queued slices through `slices_active`).
  const reopened = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const summary = seen.find((sql) => sql.includes('AS releaseReady')) ?? '';
  const allowScans = {
    releases: 'the release count, not the slice counts under test',
    runs: 'only the partial index of open runs, never run history (asserted below)',
  };
  await withinBudget(reopened.db, { maxQueries: 1, allowScans }, (db) => db.prepare(summary).get());
  const plan = reopened.db.prepare(`EXPLAIN QUERY PLAN ${summary}`).all().map((row) => String(row.detail));
  reopened.db.close();
  expect(plan).toContainEqual(expect.stringContaining('runs USING INDEX runs_open'));
  expect(plan.filter((detail) => detail.startsWith('SEARCH slices'))).toEqual([
    expect.stringContaining('USING COVERING INDEX slices_active'), expect.stringContaining('USING COVERING INDEX slices_active'),
  ]);
});

test('a lost final frame stops cleanup timers and leaves the pending wake recoverable on restart', async () => {
  vi.useFakeTimers();
  try {
    const { session, conn, blobs, dir, sent } = engine(undefined, 'lifecycle.drained');
    const events = new DomainEventsStore(conn, blobs);
    conn.transaction(() => {
      for (const [kind, listener, occurredAt] of [
        ['preview.unhealthy', 'trigger:preview_unhealthy', 125],
        ['baseline.failed', 'trigger:baseline_failed', 123],
        ['release.shipped', 'trigger:release_shipped', 124],
      ] as const) {
        events.record({ kind, subject: 'source', occurrence: '4', occurredAt, schemaVersion: 1, payload: {} },
          [{ listener, destination: 't', configRevision: 1 }]);
      }
    });
    const armed = vi.getTimerCount();
    await expect(session.receive({ type: 'lifecycle.shutdown' })).rejects.toThrow('Channel closed');
    expect([armed, vi.getTimerCount()]).toEqual([2, 0]);
    expect(sent.at(-1)?.type).toBe('sync.summary');
    const restarted = engine(undefined, undefined, undefined, undefined, dir);
    await restarted.session.receive({ type: 'lifecycle.drain', reason: 'idle' });
    expect(restarted.sent.at(-1)).toEqual({ type: 'lifecycle.drained', schedule: { nextScheduleAt: 123, hasPreviewTrigger: false } });
  } finally {
    vi.useRealTimers();
  }
});

test('a drain waits for an RPC still being answered and expires pending leases, then closes even with the IPC gone', async () => {
  let answer = (): void => undefined;
  const slow = (): Promise<{ milestones: [] }> => new Promise((resolve) => (answer = () => resolve({ milestones: [] })));
  const { session, conn, sent, closed } = engine({ 'roadmap.get': slow }, 'sync.summary');
  const lease = session.renewLease('lease-1', 'agent');
  const call = session.receive({ type: 'rpc.call', callId: 1, call: { name: 'roadmap.get', input: {} } });

  const drained = session.drain();
  await new Promise(setImmediate); // the drain has had every chance to run ahead of the call
  expect(conn.db.isOpen).toBe(true);
  answer();
  await call;

  await expect(drained).rejects.toThrow('Channel closed');
  expect(await lease).toBe('expired');
  expect(sent.map((message) => message.type)).toEqual(['lifecycle.ready', 'lease.renew', 'rpc.answer', 'sync.inbox']);
  expect(conn.db.isOpen).toBe(false);
  expect(closed()).toBe(true);
});

function lastRequest(sent: readonly { type: string; requestId?: string }[], type: 'lease.request' | 'lease.renew'): string {
  const msg = sent.at(-1);
  if (msg?.type !== type || !msg.requestId) throw new Error(`expected ${type}`);
  return msg.requestId;
}

test('withLease acquires, renews, re-acquires after lease.deny on renewal, and releases on finish', async () => {
  vi.useFakeTimers();
  try {
    const { session, sent } = engine();
    let releaseWork = (): void => undefined;
    const work = new Promise<string>((resolve) => (releaseWork = () => resolve('done')));
    const running = withLease(session, 'agent', 'run-1', () => work, undefined, { renewMs: 1_000 });

    await session.receive({ type: 'lease.grant', requestId: lastRequest(sent, 'lease.request'), leaseId: 'agent:1' });

    // Renewal is denied (expired) -> first re-acquire transiently denied (memory) -> next tick retries and succeeds.
    await vi.advanceTimersByTimeAsync(1_000);
    await session.receive({ type: 'lease.deny', requestId: lastRequest(sent, 'lease.renew'), reason: 'expired' });
    await Promise.resolve();
    const req2 = lastRequest(sent, 'lease.request');
    await session.receive({ type: 'lease.deny', requestId: req2, reason: 'memory' });
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(1_000);
    const req2b = lastRequest(sent, 'lease.request');
    expect(req2b).not.toBe(req2);
    await session.receive({ type: 'lease.grant', requestId: req2b, leaseId: 'agent:2' });

    // Renewal denied again and work finishes while re-acquire is still pending -> pending re-acquire is aborted and late grant released.
    await vi.advanceTimersByTimeAsync(1_000);
    await session.receive({ type: 'lease.deny', requestId: lastRequest(sent, 'lease.renew'), reason: 'expired' });
    await Promise.resolve();
    const reqPending = lastRequest(sent, 'lease.request');
    expect(reqPending).not.toBe(req2b);

    releaseWork();
    expect(await running).toBe('done');
    await session.receive({ type: 'lease.grant', requestId: reqPending, leaseId: 'agent:late-reacquire' });
    expect(sent.at(-1)).toEqual({ type: 'lease.release', leaseId: 'agent:late-reacquire' });

    // Aborting while waiting for a grant releases any late grant so no slot leaks.
    const ac = new AbortController();
    const aborted = session.requestLease('test', 'run-2', ac.signal);
    const req3 = lastRequest(sent, 'lease.request');
    ac.abort();
    expect(await aborted).toEqual({ granted: false, reason: 'expired' });
    await session.receive({ type: 'lease.grant', requestId: req3, leaseId: 'test:late' });
    expect(sent.at(-1)).toEqual({ type: 'lease.release', leaseId: 'test:late' });
  } finally {
    vi.useRealTimers();
  }
});

test('a strict lease whose work finishes mid-renewal keeps the result and releases the late grant', async () => {
  vi.useFakeTimers();
  try {
    const { session, sent } = engine();
    let finish = (): void => undefined;
    const running = withLease(session, 'agent', 'run-1', () => new Promise<string>((resolve) => (finish = () => resolve('done'))), undefined, { strict: true });
    await session.receive({ type: 'lease.grant', requestId: lastRequest(sent, 'lease.request'), leaseId: 'agent:1' });
    await vi.advanceTimersByTimeAsync(30_000);
    const renew = lastRequest(sent, 'lease.renew');
    finish();
    expect(await running).toBe('done');
    const before = sent.length;
    await session.receive({ type: 'lease.grant', requestId: renew, leaseId: 'agent:1' });
    expect(sent.slice(before)).toEqual([{ type: 'lease.release', leaseId: 'agent:1' }]);
  } finally {
    vi.useRealTimers();
  }
});

test('the Inbox head is reported on wake, within 250 ms under sustained writes, and last on a clean drain, snoozed rows included', async () => {
  vi.useFakeTimers();
  const { session, conn, sent } = engine();
  const heads = () => sent.flatMap((message) => (message.type === 'sync.inbox' ? [message.head] : []));
  await session.receive({ type: 'lifecycle.wake', projectId: 'p1' });
  expect(heads()).toEqual([{ items: [], counts: { high: 0 } }]);

  const roadmap = new RoadmapStore(conn, () => 1);
  roadmap.addMilestone({ id: 'm1', title: 'Engine', position: 1 });
  const hold = (id: string, position: number): void => {
    roadmap.addSlice({ id, milestoneId: 'm1', title: id, position });
    conn.db.exec(`UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'why', hold_since = ${position} WHERE id = '${id}'`);
    conn.transaction(() => conn.changed('slices', id));
  };
  conn.db.exec(`INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until) VALUES ('slice', 'later', 'waiting_owner:1', 1000)`);
  hold('later', 1);
  // a write every 100 ms never leaves 250 ms of quiet
  for (let position = 2; position <= 4; position += 1) {
    await vi.advanceTimersByTimeAsync(100);
    hold(`s${position}`, position);
  }
  expect(heads()).toHaveLength(2);

  vi.useRealTimers();
  await session.drain();
  expect(sent.slice(-3).map((message) => message.type)).toEqual(['sync.inbox', 'sync.summary', 'lifecycle.drained']);
  const last = heads().at(-1);
  expect(last?.counts).toEqual({ high: 3 });
  expect(last?.items.map((item) => [item.entityId, item.snoozedUntil])).toEqual([['s4', null], ['s3', null], ['s2', null], ['later', 1000]]);
});

describe('open pull request sync', () => {
  test('paged-101-pr-sync counts only watchable links and restarts from the first key on drain', async () => {
    const { conn, session, sent, remove } = testEngine();
    try {
      conn.db.exec(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n < 103)
      INSERT INTO slices(id, title, position, created_at, updated_at, pr_state, pr_number, pr_url, delivery_branch)
      SELECT 's'||n, 'PR '||n, n, 1, 1, 'open', n,
        CASE WHEN n = 2 THEN 'invalid' ELSE 'https://github.com/o/r/pull/'||n END,
        CASE WHEN n = 3 THEN '' ELSE 'b'||n END FROM numbers`);
      await session.receive({ type: 'lifecycle.wake', projectId: 'p1' });
      await session.drain();
      const frames = sent.map(frame => engineToServer.parse(frame)).filter(frame => frame.type === 'sync.summary');
      expect(frames.map(frame => frame.pullPage)).toEqual([
        { generation: 1, offset: 0, total: 101 }, { generation: 1, offset: 100, total: 101 },
        { generation: 2, offset: 0, total: 101 }, { generation: 2, offset: 100, total: 101 },
      ]);
      expect(frames.slice(0, 2).flatMap(frame => frame.openPulls?.map(p => p.prNumber))).toEqual([1, ...Array.from({ length: 100 }, (_, i) => i + 4)]);
    } finally {
      await remove();
    }
  });
});
