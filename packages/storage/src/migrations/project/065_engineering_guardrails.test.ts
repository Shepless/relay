import { expect, onTestFinished, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

test('project-065-schema preserves live work and validates indexed standards, owners and settled rounds', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 64));
  onTestFinished(() => db.close());
  seedProject(db);
  db.exec("UPDATE project_settings SET house_rules = ' keep me '");
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 65))).toBe(1);
  expect(db.prepare('SELECT house_rules, standards_rev, owners_configured, owners_rev, owners_base FROM project_settings').get())
    .toEqual({ house_rules: ' keep me ', standards_rev: 0, owners_configured: 0, owners_rev: 0, owners_base: null });
  expect(db.prepare('SELECT run_id, settled_check_json, settled_review_json FROM pipeline_runtime').get())
    .toEqual({ run_id: 'r1', settled_check_json: '[]', settled_review_json: '[]' });
  for (const change of ['owners_configured = 2', 'owners_configured = NULL', 'owners_rev = -1', 'standards_rev = -1']) {
    expect(() => db.exec(`UPDATE project_settings SET ${change}`)).toThrow(/constraint/);
  }
  expect(db.prepare('SELECT * FROM engineering_standards').all()).toEqual([]);
  const standard = db.prepare('INSERT INTO engineering_standards VALUES (?, ?, ?)');
  standard.run(0, 'Reuse', 'Duplicate');
  expect(() => standard.run(-1, 'Do', 'Avoid')).toThrow(/CHECK/);
  for (const cell of ['  ', 'two\nlines', 'é'.repeat(513)]) {
    expect(() => standard.run(1, 'Do', cell)).toThrow(/CHECK/);
  }

  const rule = { pattern: 'open(', current: 3, ceiling: 2 };
  const root = { root: 'core/', forbidden: ['fetch('] };
  const insert = db.prepare('INSERT INTO code_owners VALUES (?, ?, ?, ?, ?, ?)');
  const values = ['["core/"]', JSON.stringify([rule]), JSON.stringify([root])];
  insert.run('a', 0, 'Storage', ...values);
  expect(() => insert.run('b', 0, 'Git', ...values)).toThrow(/UNIQUE/);
  expect(() => insert.run('b', 1, 'Storage', ...values)).toThrow(/UNIQUE/);
  expect(() => insert.run('b', 1, 'Git', '["x","x"]', ...values.slice(1))).toThrow(/paths/);
  for (const paths of ['{}', '[]', '[1]', JSON.stringify(Array.from({ length: 65 }, (_, i) => String(i)))]) {
    expect(() => db.prepare('UPDATE code_owners SET paths_json = ?').run(paths)).toThrow(/CHECK|paths/);
  }
  for (const rules of [[rule, rule], [{ ...rule, ceiling: -1 }], [{ ...rule, current: 3.5 }], [{ pattern: 'open(' }]]) {
    expect(() => db.prepare('UPDATE code_owners SET protected_json = ?').run(JSON.stringify(rules))).toThrow(/rules/);
  }
  // SQLite and JSON.parse can disagree about which duplicate value wins.
  expect(() => db.prepare('UPDATE code_owners SET protected_json = ?')
    .run('[{"pattern":"open(","current":3,"ceiling":2,"ceiling":-1}]')).toThrow(/rules/);
  expect(() => db.prepare('UPDATE code_owners SET pure_roots_json = ?').run(JSON.stringify([{ ...root, forbidden: [1] }]))).toThrow(/roots/);
  const settle = db.prepare('UPDATE pipeline_runtime SET settled_check_json = ?');
  settle.run('["d1","d2"]');
  for (const ids of ['["d1","d2","d3"]', '["d1","d1"]', '[null]', '[""]', '{}']) {
    expect(() => settle.run(ids)).toThrow(/CHECK/);
  }

  for (const sql of [
    'SELECT * FROM engineering_standards WHERE position >= ? ORDER BY position',
    'SELECT * FROM code_owners WHERE position >= ? ORDER BY position',
    'UPDATE code_owners SET protected_json = ? WHERE id = ?',
    'SELECT settled_review_json FROM pipeline_runtime WHERE slice_id = ?',
  ]) {
    expect(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail)).toEqual([expect.stringMatching(/^SEARCH .* USING /)]);
  }
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
