import { expect, test } from 'vitest';
import { seedPrimaryLead, testEngine } from '../views/fixture';
import { addSlice, testProject } from './fixture';
import { writeMove } from './fsm';
import { joinBatches, recordOutcome } from './outcomes';

test('a prerequisite pauses a separate Quick queue once, and retry starts fresh membership for both origins', () => {
  const conn = testProject();
  seedPrimaryLead(conn, 'lead', { model: 'opus' });
  const ids = ['root', 'child', 'leaf'];
  for (const id of ids) addSlice(conn, id);
  conn.db.exec(`UPDATE slices SET milestone_id = NULL, queued_by_session_id = 'lead' WHERE id <> 'root';
    INSERT INTO slice_dependencies VALUES ('child','root'), ('leaf','child')`);
  const batches = () => conn.prepare('SELECT DISTINCT batch_id FROM slices WHERE batch_id IS NOT NULL').all();
  const hold = () => {
    writeMove(conn, { sliceId: 'root', event: 'hold', at: 2, hold: { code: 'needs_decision', reason: 'Choose a target' } });
    recordOutcome(conn, 'root', 'held', 2);
  };
  conn.transaction(() => joinBatches(conn, ids));
  const initial = batches();
  expect(initial).toHaveLength(2);
  conn.transaction(hold);
  conn.transaction(() => recordOutcome(conn, 'root', 'held', 3));
  expect(batches()).toEqual([]);
  expect(conn.prepare('SELECT kind FROM domain_events').all()).toEqual([{ kind: 'batch.completed' }]);
  expect(conn.prepare('SELECT body FROM agent_mail').get()?.body).toContain('0 done, 2 held, 0 put back');
  conn.transaction(() => {
    writeMove(conn, { sliceId: 'root', at: 4, event: 'retry' });
    joinBatches(conn, ['root']);
  });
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
    joinBatches(conn, ids);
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
