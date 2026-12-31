import { expect, test } from 'vitest';
import { testClock } from '../pipeline/fixture';
import { seedPrimaryLead, testEngine } from '../views/fixture';
import { SessionRecords } from './records';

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
