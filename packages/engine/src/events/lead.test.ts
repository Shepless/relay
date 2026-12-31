import { DomainEventsStore } from '@relay-v3/storage';
import { expect, test, vi } from 'vitest';
import { WakeScheduler } from '../acp/wakes';
import { ChatQueue } from '../views/chat-queue';
import { stageHandover } from '../views/chat-items';
import { rpc, testEngine } from '../views/fixture';
import { commitHandover, conversationMark, reserveHandover } from '../views/handover-cutover';
import { handoverEnvelope, handoverSnapshot, snapshotRevision } from '../views/handover-snapshot';
import { EventDispatcher } from './dispatcher';
import { leadListener } from './lead';

const target = { listener: 'lead', destination: 'primary', configRevision: 1 } as const;
const fact = { kind: 'batch.completed', subject: 'batch', occurrence: 'done', occurredAt: 1, schemaVersion: 1, payload: { summary: 'Batch finished' } } as const;

test('only committed mail wakes the current primary, with a claim fenced through handover', async ({ onTestFinished }) => {
  const engine = testEngine();
  const { conn, blobs } = engine;
  const { sessionId: from } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const to = '00000000-0000-4000-8000-00000000000b';
  vi.useFakeTimers({ now: 100 });
  const store = new DomainEventsStore(conn, blobs);
  const listener = leadListener(conn, blobs);
  const dispatcher = new EventDispatcher(conn, blobs, new Map([['lead', listener]]));
  const queue = new ChatQueue(conn, blobs, Date.now);
  const claim = (session: string, ids: readonly number[]) => conn.transaction(() =>
    queue.append(session, queue.store({ text: 'Batch finished' }, false, 'system'), false, 'system', ids).turnId);
  const work: (() => void)[] = [];
  const scheduler = new WakeScheduler(conn, {
    busy: () => false,
    deliver: async () => { throw new Error('Unexpected delivery during handover'); },
  }, blobs, run => work.push(run));
  onTestFinished(async () => {
    scheduler.close();
    await dispatcher.drain();
    vi.useRealTimers();
    await engine.remove();
  });
  const eventId = conn.transaction(() => store.record(fact, [target]));
  const state = () => conn.prepare('SELECT state FROM event_deliveries WHERE event_id = ?').get(eventId)?.state;
  conn.db.exec(`CREATE TEMP TRIGGER fail_settle BEFORE UPDATE ON event_deliveries WHEN NEW.state = 'delivered'
    BEGIN SELECT RAISE(ABORT, 'lost settlement'); END`);
  dispatcher.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(state()).toBe('pending');
  expect(conn.prepare('SELECT id FROM agent_mail').get()).toBeUndefined();
  expect(work).toHaveLength(0);
  conn.db.exec('DROP TRIGGER fail_settle');
  await vi.advanceTimersByTimeAsync(5000);
  expect(state()).toBe('delivered');
  const id = Number(conn.prepare('SELECT id FROM agent_mail WHERE recipient_session_id = ? AND body = ?').get(from, fact.payload.summary)?.id);
  expect(work).toHaveLength(1);

  // A Lead reminder captured before cutover and due after it must resolve the successor.
  conn.transaction(() => store.record({ ...fact, kind: 'reminder.due', scope: 'lead', occurredAt: Date.now() + 1,
    payload: { summary: 'Check the release', sessionId: from } }, [target]));
  const guards = { sessionId: from, requestId: 'transfer', draftRevision: 0, busy: () => false, readBlob: (hash: string) => blobs.read(hash), now: Date.now() };
  reserveHandover(conn, { ...guards, previousRequestId: null });
  work.shift()!();
  await Promise.resolve();
  expect(conn.prepare('SELECT wake_failures FROM sessions WHERE id = ?').get(from)?.wake_failures).toBe(0);
  expect(() => claim(from, [id])).toThrow(/recipient changed/);
  expect(conn.prepare('SELECT id FROM turns').get()).toBeUndefined();
  const snapshot = await handoverSnapshot(conn, engine.dir, from);
  const conversation = { focus: 'Continue', decisions: 'Done', deferredRejected: 'None', preferences: 'Terse', openQuestions: 'None' };
  const text = handoverEnvelope({ from, to, capturedAt: guards.now, sourceOrdinal: 0, snapshot, conversation });
  const brief = stageHandover(blobs, { from, capturedAt: guards.now, sourceMode: 'fork' }, text);
  try {
    expect(commitHandover(conn, { ...guards, successorId: to, mark: conversationMark(conn, from),
      revision: snapshotRevision(conn, from), brief, sourceMode: 'fork' })).toBe('committed');
  } finally {
    brief.release();
  }
  expect(() => claim(to, [id, id + 1])).toThrow(/recipient changed/);
  conn.prepare('UPDATE sessions SET wake_failures = 3 WHERE id = ?').run(to);
  expect(() => claim(to, [id])).toThrow(/recipient changed/);
  conn.prepare('UPDATE sessions SET wake_failures = 0 WHERE id = ?').run(to);
  const turn = claim(to, [id]);
  expect(() => claim(to, [id])).toThrow(/recipient changed/);
  expect(conn.prepare('SELECT recipient_session_id, wake_turn_id FROM agent_mail').all()).toEqual([{ recipient_session_id: to, wake_turn_id: turn }]);
  conn.prepare('UPDATE sessions SET stopped_by_owner = 1 WHERE id = ?').run(to);
  await vi.advanceTimersByTimeAsync(1);
  expect(conn.prepare("SELECT recipient_session_id, read_at FROM agent_mail WHERE kind = 'reminder'").all())
    .toEqual([{ recipient_session_id: to, read_at: null }]);
});
