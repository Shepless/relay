import { ItemPayloads, openProjectDatabase, QUESTION_CARDS, readOnboarding, writeOnboarding } from '@relay-v3/storage';
import { join } from 'node:path';
import { expect, test, describe } from 'vitest';
import { tempRepo } from '../git/fixture';
import { testClock } from '../pipeline/fixture';
import { ownerInvitation } from '../tools/lead-tools';
import { rpc, seedPrimaryLead, testEngine } from '../views/fixture';
import { SessionRecords } from './records';
import { TurnStream } from './stream';

const lead = {
  sessionId: 'lead', agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null,
} as const;

for (const status of ['untracked', 'dismissed', 'complete', 'ready']) {
  test(`Lead offers setup once when onboarding is ${status}`, async ({ onTestFinished }) => {
    const engine = testEngine();
    const { conn, blobs } = engine;
    const { repo, cleanup } = tempRepo();
    onTestFinished(cleanup);
    onTestFinished(engine.remove);
    seedPrimaryLead(conn, 'lead');
    const { now, set } = testClock(41);
    const records = new SessionRecords(conn, blobs, lead, now);
    const invite = ownerInvitation(conn, blobs, repo, now);
    let turn = records.startTurn('owner');
    const questions = conn.prepare("SELECT id FROM items WHERE session_id = 'lead' AND kind = 'question'");
    if (status !== 'untracked') {
      conn.transaction(() => writeOnboarding(conn, { state: { ...readOnboarding(conn).state, startOnboarding: true } }));
      await invite('lead', turn);
      expect(questions.all()).toEqual([]);
      turn = records.startTurn('owner');
      await invite('lead', turn);
      expect(questions.all()).toEqual([]);
      if (status === 'ready') {
        await rpc(engine, 'pipeline.tests', { op: 'set', command: 'true' });
        await rpc(engine, 'files.saveDoc', { title: 'Guide', summary: 'Setup', alwaysInclude: true, body: 'Run checks' });
      } else {
        await rpc(engine, 'project.onboarding', { op: status === 'complete' ? 'complete' : 'dismiss' });
      }
    }
    await invite('lead', turn);
    if (status === 'complete') {
      expect(questions.all()).toEqual([]);
      set(43);
      await invite('lead', records.startTurn('owner'));
    }
    const id = questions.get()?.['id'];
    expect(id).toBeTypeOf('number');
    expect(readOnboarding(conn).state).toMatchObject({ ownersInvitedItemId: id });
    new ItemPayloads(conn, blobs, now).write(Number(id), JSON.stringify({ state: 'skipped' }));
    await invite('lead', records.startTurn('owner'));
    expect(questions.all()).toEqual([{ id }]);
  });
}

test('a failed receipt rolls back the question and event, then a retry delivers once after a skip and restart', async ({ onTestFinished }) => {
  const { conn, blobs, remove, dir, session } = testEngine();
  onTestFinished(remove);
  seedPrimaryLead(conn, 'lead');
  const { now } = testClock();
  const resume = (db: typeof conn) => new SessionRecords(db, blobs, lead, now);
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

describe('owner invitation at write time', () => {
  test('the invitation rechecks the owner turn, current primary and setup at write time', ({ onTestFinished }) => {
    const { conn, blobs, remove } = testEngine();
    onTestFinished(remove);
    seedPrimaryLead(conn, 'lead');
    const records = new SessionRecords(conn, blobs, {
      sessionId: 'lead', agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null,
    }, testClock().now);
    expect(records.inviteOwners(records.startTurn('system'))).toBe(false);
    const turn = records.startTurn('owner');
    conn.db.exec('UPDATE project_settings SET owners_configured = 1');
    expect(records.inviteOwners(turn)).toBe(false);
    conn.transaction(() => {
      conn.db.exec(`UPDATE project_settings SET owners_configured = 0;
      INSERT INTO lead_handover(source,request,phase,started_at) VALUES ('lead','r','preparing',10);
      UPDATE sessions SET is_primary_lead = 0, agent_name = 'Lead history', ended_at = 10, archived_at = 10, state = 'closed' WHERE id = 'lead'`);
      seedPrimaryLead(conn, 'replacement');
    });
    expect(records.inviteOwners(turn)).toBe(false);
    expect(conn.prepare('SELECT id FROM items').all()).toEqual([]);
  });
});
