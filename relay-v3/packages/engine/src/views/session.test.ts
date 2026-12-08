import { openProjectDatabase, RoadmapStore } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { testEngine } from './fixture';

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
  await session.receive({ type: 'snapshot.agents', agents: [] });
  await session.receive({ type: 'snapshot.quota', quota: { subscriptions: [] } });
  await session.receive({ type: 'snapshot.config', config: { settings: {} } });
  await session.receive({ type: 'view.sub', subId: 'v1', view: { name: 'plan', projectId: 'p1' } });
  await session.receive({ type: 'rpc.call', callId: 1, call: { name: 'roadmap.get', input: {} } });
  await session.receive({ type: 'rpc.call', callId: 2, call: { name: 'global.projects.status', input: {} } });
  const renewed = session.renewLease('lease-1', 'agent');
  const renew = sent.at(-1);
  if (renew?.type !== 'lease.renew') throw new Error('expected a lease.renew');
  await session.receive({ type: 'lease.deny', requestId: renew.requestId, reason: 'expired' });

  expect(session.snapshots).toEqual({ workflows: { workflows: [], catalog: [] }, agents: [], quota: { subscriptions: [] }, config: { settings: {} } });
  expect(await renewed).toBe('expired');
  expect(sent.slice(0, 4)).toEqual([
    { type: 'lifecycle.ready', version: '3.0.0' },
    { type: 'view.patch', subId: 'v1', rev: 1, view: { name: 'plan', value: { milestones: [] } } },
    { type: 'rpc.answer', callId: 1, answer: { name: 'roadmap.get', output: { milestones: [] } } },
    { type: 'rpc.error', callId: 2, error: { code: 'notFound', message: 'This engine does not answer global.projects.status' } },
  ]);
  await expect(session.receive({ type: 'snapshot.agents' })).rejects.toThrow();
});

test('an idle drain flushes dirty records, maintains and closes the database, and reports its summary last', async () => {
  const { session, conn, dir, sent, closed } = engine();
  const roadmap = new RoadmapStore(conn, () => 1);
  roadmap.addMilestone({ id: 'm1', title: 'Engine', position: 1 });
  roadmap.addSlice({ id: 's1', milestoneId: 'm1', title: 'Drain', position: 1 });
  // A queued slice; active slices running, retrying (no hold, a due retry), held at a gate, for a decision, at the owner's
  // request, for quota and stopped: only unheld ones count as active, and only the owner's holds count as needs.
  const holds = [null, null, 'waiting_owner', 'needs_decision', 'owner_requested', 'quota', 'stopped'];
  holds.forEach((_, i) => roadmap.addSlice({ id: `a${i}`, milestoneId: 'm1', title: 'Held', position: i + 2 }));
  conn.db.exec(`UPDATE slices SET state = 'queued' WHERE id = 's1'; UPDATE slices SET state = 'active' WHERE id <> 's1';
    INSERT INTO pipeline_runtime (slice_id, next_retry_at, updated_at) VALUES ('a1', 99, 1);
    ${holds.map((code, i) => code && `UPDATE slices SET hold_code = '${code}', hold_message = 'why', hold_since = 1 WHERE id = 'a${i}';`).join(' ')}`);
  const seen: string[] = [];
  const prepare = conn.prepare.bind(conn);
  Object.assign(conn, { prepare: (sql: string) => (seen.push(sql), prepare(sql)) });

  await Promise.all([session.receive({ type: 'lifecycle.drain', reason: 'idle' }), session.drain()]);

  expect(existsSync(join(dir, 'records', 'slices', 's1.md'))).toBe(true);
  expect(conn.db.isOpen).toBe(false);
  expect(closed()).toBe(true);
  expect(sent.slice(-2)).toEqual([
    { type: 'sync.summary', summary: { title: '', active: 2, queued: 1, needs: 3, releaseReady: 0, updatedAt: 42 } },
    { type: 'lifecycle.drained' },
  ]);
  // Its counts each seek an index (running and queued slices through `slices_active`, held ones through `slices_held`).
  const reopened = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const summary = seen.find((sql) => sql.includes('AS releaseReady')) ?? '';
  const allowScans = { releases: 'the release count, not the slice counts under test' };
  await withinBudget(reopened.db, { maxQueries: 1, allowScans }, (db) => db.prepare(summary).get());
  const plan = reopened.db.prepare(`EXPLAIN QUERY PLAN ${summary}`).all().map((row) => String(row.detail));
  reopened.db.close();
  expect(plan.filter((detail) => detail.startsWith('SEARCH slices'))).toEqual([
    expect.stringContaining('USING COVERING INDEX slices_active'), expect.stringContaining('USING COVERING INDEX slices_active'),
    expect.stringContaining('USING COVERING INDEX slices_held'),
  ]);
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
  expect(sent.map((message) => message.type)).toEqual(['lifecycle.ready', 'lease.renew', 'rpc.answer']);
  expect(conn.db.isOpen).toBe(false);
  expect(closed()).toBe(true);
});

test("the owner's carry-on reaches the engine, naming the subscription it is for", async () => {
  const carried: (string | undefined)[] = [];
  const { session } = engine({}, undefined, undefined, (id) => carried.push(id));
  await session.receive({ type: 'quota.carryOn', subscriptionId: 'claude-work' });
  await session.receive({ type: 'quota.carryOn' });
  expect(carried).toEqual(['claude-work', undefined]);
});
