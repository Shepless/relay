import { ItemPayloads, openProjectDatabase, QUESTION_CARDS, readOnboarding } from '@relay-v3/storage';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testClock } from '../pipeline/fixture';
import { seedPrimaryLead, testEngine } from '../views/fixture';
import { SessionRecords } from './records';
import { TurnStream } from './stream';

test('a failed receipt rolls back the question and event, then a retry delivers once after a skip and restart', async ({ onTestFinished }) => {
  const { conn, blobs, remove, dir, session } = testEngine();
  onTestFinished(remove);
  seedPrimaryLead(conn, 'lead');
  const { now } = testClock();
  const resume = (db: typeof conn) => new SessionRecords(db, blobs, {
    sessionId: 'lead', agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null,
  }, now);
  const records = resume(conn);
  const turn = records.startTurn('owner');
  const stream = new TurnStream(records, turn, now);
  const payloads = new ItemPayloads(conn, blobs, now);
  stream.update({ sessionUpdate: 'question', questionKind: 'approval', state: 'open' });
  expect(stream.inviteOwners()).toBe(false);
  const prior = conn.prepare('SELECT id FROM items').get() as { id: number };
  payloads.write(prior.id, JSON.stringify({ state: 'declined' }));

  conn.db.exec(`UPDATE project_settings SET onboarding_state_json = '{"completedAt":42}';
    CREATE TEMP TRIGGER fail_receipt AFTER UPDATE OF onboarding_state_json ON project_settings
    BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
  const changes: string[] = [];
  onTestFinished(conn.onChange(({ table }) => changes.push(table)));
  const events = conn.prepare("SELECT subject, json_extract(payload_json, '$.itemId') AS id FROM domain_events WHERE kind = 'lead.question_open'");
  expect(() => stream.inviteOwners()).toThrow('receipt failed');
  expect(changes).toEqual([]);
  expect(conn.prepare('SELECT id FROM items').all()).toEqual([prior]);
  expect(events.all()).toEqual([]);
  expect(readOnboarding(conn).state).not.toHaveProperty('ownersInvitedItemId');

  conn.db.exec('DROP TRIGGER fail_receipt');
  expect(stream.inviteOwners()).toBe(true);
  const { id } = conn.prepare("SELECT id FROM items WHERE ordinal = 2 AND kind = 'question'").get() as { id: number };
  expect(readOnboarding(conn).state).toMatchObject({ completedAt: 42, ownersInvitedItemId: id });
  expect(changes.filter((table) => table === QUESTION_CARDS)).toHaveLength(1);
  const card = JSON.parse(payloads.read(id) ?? '{}') as Record<string, unknown>;
  expect(card).toMatchObject({
    questionKind: 'choice', state: 'open',
    title: 'Should I draft a list of this project’s modules for your review? It shows which part of the code handles each job.',
    options: [{ label: 'Draft modules' }, { label: 'No thanks' }],
  });
  payloads.write(id, JSON.stringify({ ...card, state: 'skipped' }));
  expect(events.all()).toEqual([{ subject: 'lead', id }]);
  await session.drain();
  const reopened = openProjectDatabase(join(dir, 'project.db'), now);
  onTestFinished(() => reopened.db.close());
  const next = resume(reopened);
  expect(next.inviteOwners(next.startTurn('owner'))).toBe(false);
  expect(reopened.prepare('SELECT owners_configured FROM project_settings').get()).toEqual({ owners_configured: 0 });
});
