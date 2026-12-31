import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import { BlobStore, ItemPayloads, migrate, openConnection, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

let template: ReturnType<typeof migratedProjectDb>;
beforeAll(() => {
  template = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 61));
  seedProject(template);
  template.exec(`
    UPDATE sessions SET draft_text = 'first', draft_revision = 3 WHERE id = 'lead';
    INSERT INTO sessions (id,agent_name,runner_kind,state,draft_text,stopped_by_owner,created_at,updated_at) VALUES
      ('extra','Lead','claude','needs_user','second',0,2,2), ('alias',' lEaD ','codex','idle','third',0,3,3),
      ('archived','Lead','claude','idle','fourth',1,5,5),
      ('ended','Lead','claude','closed','old',0,6,6),
      ('pair','Lead','claude','idle','private',0,4,4);
    UPDATE sessions SET archived_at = 7, wake_failures = 2 WHERE id = 'archived';
    UPDATE sessions SET archived_at = 7, ended_at = 7 WHERE id = 'ended';
    INSERT INTO worktree_sessions (session_id,created_at) VALUES ('pair',4);
    UPDATE slices SET queued_by_session_id = 'extra' WHERE id = 's1';
    UPDATE runs SET lead_session_id = 'extra';
    UPDATE agent_mail SET recipient_session_id = 'extra';
    INSERT INTO agent_mail (recipient_session_id, kind, body, created_at) VALUES ('ended','report','stale',1),('archived','report','hidden',1);
    -- An archived chat's one-shot reminder fired, disabled itself and left one claimed unread delivery.
    INSERT INTO chat_reminders (id,session_id,note,enabled,fire_count,created_at,updated_at) VALUES ('fired','archived','Ping',0,1,1,1);
    INSERT INTO lead_background VALUES ('review','shared',1,'{}');
    INSERT INTO lead_watch VALUES ('review','shared','extra'),('review','shared','ended');
    INSERT INTO lead_background VALUES ('review','r',1,'{}'),('landing','m',1,'{}');
    INSERT INTO lead_watch VALUES ('review','r','lead'),('review','r','extra'),('landing','m','alias');
    INSERT INTO chat_reminders (id,session_id,note,due_at,created_at,updated_at) VALUES ('rem','extra','Check',10,1,1);
    INSERT INTO turns (id,session_id,ordinal,source,state,created_at) VALUES
      (2,'lead',1,'owner','done',1),(3,'extra',1,'owner','done',1),
      (4,'extra',2,'answer','queued',2),(5,'alias',1,'owner','queued',3),
      (6,'archived',1,'owner','queued',4),(7,'ended',1,'owner','queued',5);
    INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, wake_turn_id) VALUES ('archived','reminder','Ping',1,6);
    INSERT INTO items (id,session_id,turn_id,item_key,ordinal,kind,payload_json,created_at,updated_at) VALUES
      (2,'lead',2,'first',1,'user_message','{}',1,1),
      (3,'extra',3,'question:pick',1,'question','{"title":"Which?","state":"answered","answeredBy":4}',1,1),
      (4,'extra',4,'answer',2,'user_message','{"answers":{"Which?":"A"}}',2,2),
      (5,'alias',5,'answer',1,'user_message','{"text":"next"}',3,3),
      (6,'archived',NULL,'question:approve',3,'question',NULL,1,1),
      (7,'extra',3,'question:why',4,'question','{"title":"Why?","state":"open"}',1,1),
      (8,'extra',3,'past',5,'assistant_message','{}',1,1),
      (9,'lead',NULL,'architecture:r',2,'notice','{}',1,1),
      (10,'extra',NULL,'architecture:r',6,'notice','{}',1,2),
      (11,'extra',NULL,'architecture:shared',7,'notice','{}',1,2),
      (12,'ended',NULL,'architecture:shared',1,'notice','{}',1,3),
      (13,'lead',2,'question:approve',3,'question','{"state":"answered"}',1,1),
      (14,'ended',NULL,'question:old',2,'question','{"state":"open"}',1,1),
      (15,'archived',6,'owner',1,'user_message','{"text":"paused"}',4,4),
      (16,'archived',NULL,'question:hidden',2,'question','{"state":"open"}',1,1);
  `);
});
afterAll(() => template.close());

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'primary-'));
  const path = join(dir, 'project.db');
  template.prepare('VACUUM INTO ?').run(path);
  const conn = openConnection(path);
  onTestFinished(() => {
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { conn, db: conn.db, payloads: new ItemPayloads(conn, new BlobStore(join(dir, 'blobs')), () => 10) };
}

const through062 = PROJECT_MIGRATIONS.slice(0, 62);

test('migration-062-upgrade-safe transfers live work and keeps one answerable occurrence with its blob and queued answer', () => {
  const { conn, db, payloads } = project();
  const approval = { title: 'Remove?', state: 'open', questionKind: 'approval', binding: { kind: 'slice', id: 's1' },
    approval: { tool: 'slice', action: 'remove', args: { note: 'x'.repeat(9000) }, approveLabel: 'Remove' } };
  payloads.write(6, JSON.stringify(approval));
  db.exec("INSERT INTO inbox_state (kind,entity_id,occurrence,snoozed_until) VALUES ('approval','6','10:2',500)");
  const reference = db.prepare('SELECT hash FROM item_blobs WHERE item_id = 6');
  const before = reference.get();
  expect(before).toBeDefined();
  db.exec("CREATE TEMP TRIGGER interrupt BEFORE UPDATE ON items WHEN OLD.id = 6 BEGIN SELECT RAISE(IGNORE); END");
  expect(() => migrate(conn, through062)).toThrow(/CHECK constraint/);
  expect(db.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 61 });
  expect(db.prepare("SELECT lead_session_id FROM runs WHERE id = 'r1'").get()).toEqual({ lead_session_id: 'extra' });
  expect(db.prepare('SELECT session_id FROM turns WHERE id = 4').get()).toEqual({ session_id: 'extra' });
  expect(db.prepare("SELECT agent_name, draft_text FROM sessions WHERE id = 'extra'").get()).toEqual({ agent_name: 'Lead', draft_text: 'second' });
  db.exec('DROP TRIGGER interrupt');
  expect(migrate(conn, through062)).toBe(1);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT id,state,draft_text,draft_revision,stopped_by_owner,wake_failures FROM sessions WHERE is_primary_lead = 1').all())
    .toEqual([{ id: 'lead', state: 'needs_user', draft_text: 'first\n\nsecond\n\nthird\n\nfourth', draft_revision: 4, stopped_by_owner: 1, wake_failures: 2 }]);
  expect(db.prepare("SELECT id FROM sessions WHERE agent_name = 'Lead history' AND ended_at IS NOT NULL AND archived_at IS NOT NULL ORDER BY id").all())
    .toEqual([{ id: 'alias' }, { id: 'archived' }, { id: 'ended' }, { id: 'extra' }]);
  expect(db.prepare("SELECT agent_name,draft_text FROM sessions WHERE id = 'pair'").get()).toEqual({ agent_name: 'Pair', draft_text: 'private' });
  expect(db.prepare("SELECT work_key FROM lead_watch WHERE session_id = 'lead' ORDER BY work_key").all()).toEqual([{ work_key: 'm' }, { work_key: 'r' }, { work_key: 'shared' }]);
  expect(db.prepare("SELECT id FROM items WHERE session_id = 'lead' AND kind = 'notice' ORDER BY id").all()).toEqual([{ id: 9 }, { id: 12 }]);
  expect(db.prepare("SELECT draft_text FROM sessions WHERE id = 'archived'").get()).toEqual({ draft_text: '' });
  expect(db.prepare("SELECT session_id FROM turns WHERE id = 7").get()).toEqual({ session_id: 'ended' });
  expect(db.prepare("SELECT session_id FROM items WHERE id IN (14,16) ORDER BY id").all()).toEqual([{ session_id: 'ended' }, { session_id: 'lead' }]);
  expect(db.prepare("SELECT recipient_session_id AS mail, wake_turn_id AS claim FROM agent_mail WHERE body IN ('stale','hidden','Ping') ORDER BY id").all())
    .toEqual([{ mail: 'ended', claim: null }, { mail: 'archived', claim: null }, { mail: 'lead', claim: null }]);
  expect(db.prepare(`SELECT lead_session_id AS run, queued_by_session_id AS slice, recipient_session_id AS mail, session_id AS reminder
    FROM runs JOIN slices ON slices.id = runs.slice_id CROSS JOIN agent_mail CROSS JOIN chat_reminders WHERE agent_mail.run_id = 'r1' AND chat_reminders.id = 'rem'`).get())
    .toEqual({ run: 'lead', slice: 'lead', mail: 'lead', reminder: 'lead' });
  expect(db.prepare(`SELECT t.id FROM turns t JOIN items i ON i.turn_id = t.id AND i.session_id = t.session_id
    WHERE t.session_id = 'lead' AND t.state = 'queued' ORDER BY t.ordinal`).all()).toEqual([{ id: 4 }, { id: 5 }, { id: 6 }]);
  expect(db.prepare("SELECT id FROM items WHERE session_id = 'extra' ORDER BY id").all()).toEqual([{ id: 8 }, { id: 10 }, { id: 11 }]);
  expect(() => db.exec("DELETE FROM sessions WHERE id = 'extra'")).toThrow(/primary Lead/);
  expect(() => db.exec("DELETE FROM turns WHERE id = 3")).toThrow(/primary Lead/);
  expect(db.prepare("SELECT id FROM items WHERE id = 6 AND item_key >= 'question:' AND item_key < 'question;'").get()).toEqual({ id: 6 });
  expect(db.prepare("SELECT id,revision FROM items WHERE session_id = 'lead' AND kind = 'question' AND id IN (3,6,7,16) ORDER BY id").all())
    .toEqual([{ id: 3, revision: 1 }, { id: 6, revision: 2 }, { id: 7, revision: 1 }, { id: 16, revision: 1 }]);
  expect(JSON.parse(payloads.read(3) ?? 'null')).toMatchObject({ state: 'answered', answeredBy: 4 });
  expect(reference.get()).toEqual(before);
  expect(JSON.parse(payloads.read(6) ?? 'null')).toEqual(approval);
  expect(db.prepare('SELECT occurrence,snoozed_until FROM inbox_state').all()).toEqual([{ occurrence: '10:2', snoozed_until: 500 }]);
  const open = db.prepare("SELECT id FROM items WHERE session_id = 'lead' AND payload_json ->> '$.binding.id' = 's1' AND payload_json ->> 'state' = 'open'");
  expect(open.all()).toEqual([{ id: 6 }]);
});

test('migration-062-db-guards rejects aliases, replacement, pairing and incomplete handover even in raw SQL', () => {
  const { db, conn } = project();
  migrate(conn, through062);
  const replace = `INSERT OR REPLACE INTO sessions (id,agent_name,is_primary_lead,runner_kind,state,created_at,updated_at) VALUES`;
  for (const sql of [
    ...["'extra','Coder',0", "'lead','Coder',0", "'other','Lead',1", "'other','Lead',0", "'other',char(9)||'LEAD'||char(160),0", "'other','Coder',1"]
      .map((values) => `${replace} (${values},'claude','idle',1,1)`),
    ...["agent_name = 'Other'", "state = 'closed'", 'ended_at = 1', 'archived_at = 1', "parent_session_id = 'w'",
      "dispatch_id = 'd1'", 'is_primary_lead = 0'].map((set) => `UPDATE sessions SET ${set} WHERE id = 'lead'`),
    "UPDATE sessions SET agent_name = 'LEAD ' WHERE id = 'w'",
    "UPDATE OR REPLACE sessions SET id = 'extra' WHERE id = 'w'",
    "UPDATE OR REPLACE sessions SET id = 'lead' WHERE id = 'w'",
    "UPDATE OR REPLACE sessions SET rowid = (SELECT rowid FROM sessions WHERE id = 'lead') WHERE id = 'w'",
    "INSERT OR REPLACE INTO sessions (rowid,id,agent_name,runner_kind,state,created_at,updated_at) SELECT rowid,'x','Coder','claude','idle',1,1 FROM sessions WHERE id = 'lead'",
    "INSERT INTO turns (session_id,ordinal,source,state,created_at) VALUES ('extra',10,'owner','queued',10)",
    "INSERT OR REPLACE INTO turns (id,session_id,ordinal,source,state,created_at) VALUES (3,'extra',1,'owner','done',10)",
    "UPDATE OR REPLACE turns SET id = 3 WHERE id = 7",
    "DELETE FROM primary_lead_required",
    "UPDATE OR REPLACE sessions SET agent_name = 'Lead', is_primary_lead = 1 WHERE id = 'pair'",
    "UPDATE sessions SET ended_at = NULL WHERE id = 'extra'",
    "DELETE FROM sessions WHERE id = 'lead'",
    "INSERT INTO worktree_sessions (session_id,created_at) VALUES ('lead',1)",
    "UPDATE worktree_sessions SET session_id = 'lead' WHERE session_id = 'pair'",
  ]) expect(() => db.exec(sql), sql).toThrow(/primary Lead/);
  expect(() => conn.transaction(() => db.exec(`
    INSERT INTO lead_handover(source,request,phase,started_at) VALUES ('lead','r','preparing',10);
    UPDATE sessions SET is_primary_lead = 0, agent_name = 'Lead history', ended_at = 10, archived_at = 10, state = 'closed' WHERE id = 'lead';
  `))).toThrow(/FOREIGN KEY/);
  expect(db.prepare('SELECT id FROM sessions WHERE is_primary_lead = 1').all()).toEqual([{ id: 'lead' }]);
  expect(JSON.stringify(db.prepare('EXPLAIN QUERY PLAN SELECT id FROM sessions WHERE is_primary_lead = 1').all())).toContain('sessions_primary_lead');
});
