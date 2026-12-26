import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

test('upgrading adds a chat\'s urgent reply and preview, and brings back only the blockers that were marked done', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 45));
  db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('c', 'Lead', 'claude', 'idle', 1, 1)`);
  const done = db.prepare('INSERT INTO inbox_state (kind, entity_id, occurrence, read_at, snoozed_until, archived_at) VALUES (?, ?, ?, 2, 3, 4)');
  const blockers = [['question', '1', 'a'], ['approval', '2', 'a'], ['slice', 's', 'a'], ['release', 'r', 'held:1'], ['playbook', 'parked', 'Waiting for approval:1']] as const;
  const others = [['playbook', 'failed', 'Failed:1'], ['chat', 'c', '1'], ['completion', 's', '1'], ['checks', 'k', '1']] as const;
  for (const row of [...blockers, ...others]) done.run(...row);

  migrate(plainConnection(db), PROJECT_MIGRATIONS);

  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const rows = db.prepare('SELECT kind, entity_id AS id, read_at AS read, snoozed_until AS snoozed, archived_at AS done FROM inbox_state').all();
  const kept = (list: readonly (readonly [string, string, string])[], at: number | null) => list.map(([kind, id]) => ({ kind, id, read: 2, snoozed: 3, done: at }));
  expect(rows).toHaveLength(blockers.length + others.length);
  expect(rows).toEqual(expect.arrayContaining([...kept(blockers, null), ...kept(others, 4)]));

  expect(db.prepare('SELECT last_urgent_ordinal AS urgent, last_reply_preview AS preview FROM sessions').get()).toEqual({ urgent: 0, preview: null });
  expect(() => db.exec('UPDATE sessions SET last_urgent_ordinal = -1')).toThrow(/CHECK/);
  expect(() => db.prepare('UPDATE sessions SET last_reply_preview = ?').run('x'.repeat(241))).toThrow(/CHECK/);
});
