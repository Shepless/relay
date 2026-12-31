import { expect, onTestFinished, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { GLOBAL_MIGRATIONS, migrate } from '../../index';
import sql from './060_system_audit';

const previous = GLOBAL_MIGRATIONS.slice(0, 59);
const through060 = [...previous, { version: 60, name: 'system_audit', sql }];

test.each(['fresh', 'complete', 'partial'])('060 keeps a single coherent model (%s)', scenario => {
  const fresh = scenario === 'fresh';
  const db = migratedGlobalDb(fresh ? [] : previous);
  onTestFinished(() => db.close());
  if (!fresh) db.prepare(`UPDATE settings SET architecture_model_runner='general', architecture_model_model='old',
    architecture_model_effort='low', architecture_model_speed='fast', architecture_deep_model_runner='deep',
    architecture_deep_model_model=?, architecture_deep_model_effort='high',
    architecture_reader_model_runner='reader', architecture_reader_model_model='other'`).run(scenario === 'complete' ? 'new' : null);
  const conn = plainConnection(db);
  expect(migrate(conn, through060)).toBe(fresh ? 60 : 1);
  expect(migrate(conn, through060)).toBe(0);
  expect(db.prepare("SELECT name FROM pragma_table_info('settings') WHERE name LIKE 'architecture_%' ORDER BY name").all()
    .map(r => r.name)).toEqual(['effort', 'model', 'runner', 'speed'].map(field => 'architecture_model_' + field));
  expect(Object.values(db.prepare(`SELECT architecture_model_runner, architecture_model_model,
    architecture_model_effort, architecture_model_speed FROM settings`).get()!)).toEqual(fresh
    ? [null, null, null, null] : scenario === 'complete' ? ['deep', 'new', 'high', null] : ['general', 'old', 'low', 'fast']);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
