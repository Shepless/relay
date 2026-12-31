import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import { migrate, openConnection, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

const through064 = PROJECT_MIGRATIONS.slice(0, 64);
const filter = '{"label":"bug", "mine":true}';
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-binding-'));
  const db = migratedProjectDb(through064.slice(0, -1));
  try {
    seedProject(db);
    db.prepare('UPDATE project_settings SET github_pr_alerts = 0, github_issue_filter_json = ?').run(filter);
    db.prepare('VACUUM INTO ?').run(join(dir, 'template.db'));
  } finally {
    db.close();
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function project(source: string, key?: string, connection: string | null = null, config = '{}') {
  const path = join(mkdtempSync(join(dir, 'copy-')), 'project.db');
  copyFileSync(join(dir, 'template.db'), path);
  const conn = openConnection(path);
  onTestFinished(() => conn.db.close());
  conn.prepare('UPDATE project_settings SET work_source = ?').run(source);
  if (key) conn.prepare("INSERT INTO project_integrations VALUES ('work', ?, ?, ?, 1)").run(key, connection, config);
  return conn;
}

const work = "SELECT integration_key, connection_id, config_json FROM project_integrations WHERE area = 'work'";

test('migration-064-work-binding moves explicit GitHub over default local and preserves issue settings', () => {
  const conn = project('github', 'relay-local');
  const { db } = conn;
  expect(migrate(conn, through064)).toBe(1);
  expect(migrate(conn, through064)).toBe(0);
  expect(db.prepare(work).all()).toEqual([{ integration_key: 'github', connection_id: null, config_json: '{}' }]);
  expect(db.prepare('SELECT id, github_pr_alerts, github_issue_filter_json FROM project_settings').all())
    .toEqual([{ id: 1, github_pr_alerts: 0, github_issue_filter_json: filter }]);
  expect(() => db.exec("UPDATE project_integrations SET updated_at = 'bad'")).toThrow(/INTEGER/);
  expect(db.prepare(`EXPLAIN QUERY PLAN ${work}`).get()?.detail).toMatch(/SEARCH project_integrations USING INDEX/);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test.each([
  ['local', undefined, undefined],
  ['jira', undefined, 'jira'],
  ['local', 'jira', 'jira'],
  ['github', 'github', 'github'],
] as const)('legacy %s with binding %s keeps the default or saved configuration', (source, key, expected) => {
  const conn = project(source, key, 'saved', '{"scope":1}');
  migrate(conn, through064);
  expect(conn.prepare(work).get()).toEqual(expected && {
    integration_key: expected, connection_id: key ? 'saved' : null, config_json: key ? '{"scope":1}' : '{}',
  });
});

test.each([
  ['relay-local', null, '{"scope":1}'],
  ['relay-local', 'saved', '{}'],
  ['jira', null, '{}'],
] as const)('a conflicting %s binding (%s, %s) leaves both choices intact', (key, connection, config) => {
  const conn = project('github', key, connection, config);
  expect(() => migrate(conn, through064)).toThrow(/conflicting_work_binding/);
  expect(conn.prepare('SELECT work_source FROM project_settings').get()).toEqual({ work_source: 'github' });
  expect(conn.prepare(work).get()).toEqual({ integration_key: key, connection_id: connection, config_json: config });
  expect(conn.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 63 });
});
