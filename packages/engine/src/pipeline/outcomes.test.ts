import { expect, test } from 'vitest';
import { seedPrimaryLead, testEngine } from '../views/fixture';
import { addSlice, testProject } from './fixture';
import { writeMove } from './fsm';
import { joinBatches, recordOutcome } from './outcomes';

test('a prerequisite pauses a separate Quick queue once, and retry starts fresh membership for both origins', () => {
  const conn = testProject();
  seedPrimaryLead(conn, 'lead', { model: 'opus' });
  const ids = ['root', 'other', 'child', 'leaf'];
  for (const id of ids) addSlice(conn, id);
  conn.db.exec(`UPDATE slices SET milestone_id = NULL, queued_by_session_id = 'lead' WHERE id <> 'root';
    INSERT INTO slice_dependencies VALUES ('child','root'), ('child','other'), ('leaf','child')`);
  const batches = () => conn.prepare('SELECT DISTINCT batch_id FROM slices WHERE batch_id IS NOT NULL').all();
  const hold = (sliceId: string, at: number) => {
    writeMove(conn, { sliceId, event: 'hold', at, hold: { code: 'needs_decision', reason: 'Choose a target' } });
    recordOutcome(conn, sliceId, 'held', at);
  };
  conn.transaction(() => joinBatches(conn, ids, 1, 'queued'));
  const initial = batches();
  expect(initial).toHaveLength(2);
  conn.transaction(() => {
    hold('root', 2);
    hold('other', 3);
  });
  conn.transaction(() => recordOutcome(conn, 'root', 'held', 3));
  expect(batches()).toEqual([]);
  expect(conn.prepare('SELECT kind FROM domain_events').all()).toEqual([{ kind: 'batch.completed' }]);
  expect(conn.prepare('SELECT body FROM agent_mail').get()?.body).toContain('0 done, 3 held, 0 put back');
  const retry = (sliceId: string, at: number) => conn.transaction(() => {
    writeMove(conn, { sliceId, at, event: 'retry' });
    joinBatches(conn, [sliceId], at, 'resume');
  });
  retry('other', 4);
  conn.transaction(() => hold('other', 5));
  expect(conn.prepare('SELECT kind FROM domain_events').all()).toEqual([{ kind: 'batch.completed' }]);
  expect(conn.prepare('SELECT body FROM agent_mail').all()).toHaveLength(1);

  retry('other', 6);
  retry('root', 7);
  expect(conn.prepare('SELECT id FROM slices WHERE batch_id IS NOT NULL').all()).toHaveLength(ids.length);
  const resumed = batches();
  expect(resumed).toHaveLength(2);
  for (const batch of initial) expect(resumed).not.toContainEqual(batch);
  conn.db.close();
});

test('a Quick batch freezes every hold and its reason in the blob before the slices change', ({ onTestFinished }) => {
  const { conn, blobs, remove } = testEngine({}, undefined, undefined, undefined, testProject);
  onTestFinished(remove);
  const ids = Array.from({ length: 12 }, (_, i) => `task-${i}`);
  for (const id of ids) addSlice(conn, id);
  conn.db.exec('UPDATE slices SET milestone_id = NULL');
  conn.transaction(() => {
    joinBatches(conn, ids, 1, 'queued');
    for (const sliceId of ids) {
      writeMove(conn, { sliceId, event: 'hold', at: 2, hold: { code: 'needs_decision', reason: `Decision for ${sliceId} ${'x'.repeat(260)}` } });
      recordOutcome(conn, sliceId, 'held', 2, blobs);
    }
  });
  conn.db.exec("UPDATE slices SET hold_message = 'Changed'");
  const rows = conn.prepare('SELECT body_hash FROM agent_mail').all();
  expect(rows).toHaveLength(1);
  const summary = blobs.read(String(rows[0]!.body_hash));
  for (const id of ids) expect(summary).toContain(`Slice ${id} (${id}): Decision for ${id} `);
});
