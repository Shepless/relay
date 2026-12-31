import { expect, onTestFinished, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';
import sql from './067_system_audit';

const previous = PROJECT_MIGRATIONS.slice(0, 66);
const through067 = [...previous, { version: 67, name: 'system_audit', sql }];
const milestone = '{"event":"milestone_completed","mode":"event"}';
const settings = `SELECT architecture_auto_refresh AS auto, architecture_schedule_json AS notice,
  architecture_schedule_updated_at AS rev FROM project_settings`;

function fixture(fresh = false) {
  const db = migratedProjectDb(fresh ? [] : previous);
  onTestFinished(() => db.close());
  return plainConnection(db);
}

test('fresh and previously disabled projects start manual without a notice', () => {
  for (const fresh of [true, false]) {
    const conn = fixture(fresh);
    if (!fresh) conn.db.exec('UPDATE project_settings SET architecture_auto_refresh=0');
    expect(migrate(conn, through067)).toBe(fresh ? 67 : 1);
    expect(migrate(conn, through067)).toBe(0);
    expect(conn.prepare(settings).get()).toEqual({ auto: 0, notice: null, rev: null });
    expect(conn.prepare("SELECT name, strict FROM pragma_table_list WHERE name GLOB 'architecture_*' ORDER BY name").all())
      .toEqual([{ name: 'architecture_issues', strict: 1 }, { name: 'architecture_run_records', strict: 1 }]);
    expect(conn.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  }
});

test('only active exact milestone choices survive and only obsolete receipts settle', () => {
  const conn = fixture();
  conn.prepare(`UPDATE project_settings SET architecture_enabled=1, architecture_schedule_json=?,
    architecture_schedule_updated_at=7`).run(milestone);
  conn.db.exec(`INSERT INTO domain_events(event_id,kind,schema_version,subject,occurrence,occurred_at,payload_json)
    VALUES ('e','milestone.completed',1,'m','m',1,'{}')`);
  for (const [event, listener, revision, destination] of [
    ['e','audit:milestone_completed',7,'architecture'], ['e','audit:after_merge',7,'architecture'],
    ['e','audit:release_shipped',7,'architecture'], ['e','trigger',1,'architecture'],
    ['e','audit:after_merge',7,'other'],
  ] as const) conn.prepare(`INSERT INTO event_deliveries(event_id,listener,config_revision,destination,due_at)
    VALUES (?,?,?,?,1)`).run(event, listener, revision, destination);
  conn.db.exec(`INSERT INTO domain_events(event_id,kind,schema_version,subject,occurrence,occurred_at,payload_json)
    VALUES ('old','milestone.completed',1,'m','old',1,'{}');
    INSERT INTO event_deliveries(event_id,listener,config_revision,destination,due_at,state,attempts)
    VALUES ('old','audit:milestone_completed',6,'architecture',1,'claimed',1)`);
  migrate(conn, through067);
  expect(conn.prepare(settings).get()).toEqual({ auto: 1, notice: null, rev: 7 });
  expect(conn.prepare(`SELECT listener FROM event_deliveries WHERE state='skipped' AND due_at IS NULL
    AND terminal_at IS NOT NULL AND reason IS NOT NULL ORDER BY listener`).all().map(row => row.listener))
    .toEqual(['audit:after_merge','audit:milestone_completed','audit:release_shipped']);
  expect(conn.prepare("SELECT count(*) AS n FROM event_deliveries WHERE state='pending'").get()).toEqual({ n: 3 });
  expect(conn.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('disabled, dormant, malformed and ambiguous schedules cannot opt in', () => {
  const conn = fixture();
  const update = conn.prepare(`UPDATE project_settings SET architecture_enabled=?, architecture_auto_refresh=?,
    architecture_schedule_json=?, architecture_schedule_updated_at=?`);
  for (const values of [
    [0,1,milestone,1], [1,0,milestone,1], [1,1,milestone,null], [1,1,milestone,-1],
    [1,1,'{',1], [1,1,milestone+'\0',1], [1,1,'{"mode":"event",'+milestone.slice(1),1],
    [1,1,'{"extra":true,'+milestone.slice(1),1], [1,1,'{"mode":"event","event":"after_merge"}',1],
  ] as const) {
    conn.db.exec('SAVEPOINT scenario');
    update.run(...values);
    conn.db.exec(sql);
    expect(conn.prepare(settings).get()).toMatchObject({ auto: 0, notice: expect.any(String) });
    conn.db.exec('ROLLBACK TO scenario; RELEASE scenario');
  }
});

test('archive preserves nullable bytes and any collision rolls the entire upgrade back', () => {
  const conn = fixture();
  const notes = [null, '', 'é\0tail'];
  notes.forEach((note,i) => conn.prepare('INSERT INTO architecture_suppressions VALUES (?,?,?,?,?)').run('a\0'+i,i%2,note,1,2));
  conn.db.exec("INSERT INTO standing_consents(key,label,value,created_at) VALUES ('archive:architecture:suppression:610032','x','x',1)");
  expect(() => migrate(conn, through067)).toThrow(/UNIQUE/);
  expect(conn.prepare('SELECT count(*) AS n FROM architecture_suppressions').get()).toEqual({ n: 3 });
  conn.db.exec("DELETE FROM standing_consents WHERE key='archive:architecture:suppression:610032'");
  migrate(conn, through067);
  const rows = conn.prepare("SELECT value FROM standing_consents WHERE key GLOB 'archive:architecture:suppression:*' ORDER BY key").all();
  expect(rows.map(r => JSON.parse(String(r.value)))).toEqual(notes.map((note,i) => ({
    keyHex: '61003'+i, kept: i%2, noteHex: note === null ? null : Buffer.from(note).toString('hex').toUpperCase(),
    createdAt: 1, updatedAt: 2,
  })));
});
