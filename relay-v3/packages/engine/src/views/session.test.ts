import type { EngineToServer, RpcHandlerMap } from '@relay-v3/contract';
import { openProjectDatabase, RoadmapExporter, RoadmapStore } from '@relay-v3/storage';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { EngineSession } from '../index';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/**
 * An engine session on a fresh project folder, with every message it sends and whether it has closed. `goneBy`: the
 * message the IPC channel has closed by, which then throws like `process.send` does.
 */
function engine(handlers: Partial<RpcHandlerMap> = {}, goneBy?: EngineToServer['type']): { session: EngineSession; conn: ReturnType<typeof openProjectDatabase>; dir: string; sent: EngineToServer[]; closed: () => boolean } {
  const dir = mkdtempSync(join(tmpdir(), 'relay-engine-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const sent: EngineToServer[] = [];
  let closed = false;
  const exporter = new RoadmapExporter(conn, join(dir, 'records'), (error) => { throw error; });
  const send = (message: EngineToServer): void => {
    if (message.type === goneBy) throw new Error('Channel closed');
    sent.push(message);
  };
  const session = new EngineSession({ conn, exporter, send, handlers, version: '3.0.0', onClosed: () => (closed = true), now: () => 42 });
  return { session, conn, dir, sent, closed: () => closed };
}

test('the engine keeps the host snapshots, answers views and RPC, and renews leases over IPC', async () => {
  const { session, sent } = engine();
  await session.receive({ type: 'snapshot.workflows', workflows: [], catalog: [] });
  await session.receive({ type: 'snapshot.agents', agents: [] });
  await session.receive({ type: 'snapshot.quota', quota: { subscriptions: [] } });
  await session.receive({ type: 'snapshot.config', config: { settings: {} } });
  await session.receive({ type: 'view.sub', subId: 'v1', view: { name: 'plan', projectId: 'p1' } });
  await session.receive({ type: 'rpc.call', callId: 1, call: { name: 'roadmap.get', input: {} } });
  await session.receive({ type: 'rpc.call', callId: 2, call: { name: 'release.pullRequests', input: {} } });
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
    { type: 'rpc.error', callId: 2, error: { code: 'notFound', message: 'This engine does not answer release.pullRequests' } },
  ]);
  await expect(session.receive({ type: 'snapshot.agents' })).rejects.toThrow();
});

test('an idle drain flushes dirty records, maintains and closes the database, and reports its summary last', async () => {
  const { session, conn, dir, sent, closed } = engine();
  const roadmap = new RoadmapStore(conn, () => 1);
  roadmap.addMilestone({ id: 'm1', title: 'Engine', position: 1 });
  roadmap.addSlice({ id: 's1', milestoneId: 'm1', title: 'Drain', position: 1 });
  conn.db.exec("UPDATE slices SET state = 'queued'");

  await Promise.all([session.receive({ type: 'lifecycle.drain', reason: 'idle' }), session.drain()]);

  expect(existsSync(join(dir, 'records', 'slices', 's1.md'))).toBe(true);
  expect(conn.db.isOpen).toBe(false);
  expect(closed()).toBe(true);
  expect(sent.slice(-2)).toEqual([
    { type: 'sync.summary', summary: { title: '', active: 0, queued: 1, needs: 0, releaseReady: 0, updatedAt: 42 } },
    { type: 'lifecycle.drained' },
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
