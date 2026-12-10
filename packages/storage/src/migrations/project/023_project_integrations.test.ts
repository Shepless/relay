import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

const RELAY_RECIPE = '{"kind":"registry","registry":"10.99.0.1:5000","image":"shepless/relay","dockerfile":"deploy/Dockerfile","context":"."}';

/** The deployment binding 023 leaves for a project whose 022 `release_target` was `target`; undefined when it leaves none. */
function deploymentAfter023(target: string | null): unknown {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 22));
  db.prepare('UPDATE project_settings SET release_target = ? WHERE id = 1').run(target);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT release_target AS target FROM project_settings').get()).toEqual({ target }); // left as it was
  const row = db.prepare("SELECT integration_key AS integrationKey, connection_id AS connectionId, config_json AS config FROM project_integrations WHERE area = 'deployment'").get() as
    | { integrationKey: string; connectionId: string | null; config: string }
    | undefined;
  return row && { ...row, config: JSON.parse(row.config) as unknown };
}

const relay = (config: object) => ({ integrationKey: 'relay', connectionId: null, config });

test.each([
  ['no saved target, so detection still runs', null, undefined],
  ['empty', '', relay({ mode: 'none' })],
  ['bare none', 'none', relay({ mode: 'none' })],
  ['bare tag', 'tag', relay({ mode: 'tag' })],
  ['a legacy command string', 'npm run release', relay({ mode: 'command', command: 'npm run release' })],
  ['typed none', '{"kind":"none"}', relay({ mode: 'none' })],
  ['typed tag', '{"kind":"tag"}', relay({ mode: 'tag' })],
  ['typed command', '{"kind":"command","command":"make ship"}', relay({ mode: 'command', command: 'make ship' })],
  ["Relay's own local registry recipe", RELAY_RECIPE, {
    integrationKey: 'local-docker', connectionId: null,
    config: { registry: '10.99.0.1:5000', image: 'shepless/relay', dockerfile: 'deploy/Dockerfile', context: '.' },
  }],
  ['corrupt JSON, left for the legacy reading to report', '{"kind":"registry",', undefined],
  ['JSON that is not a whole recipe', '{"kind":"command"}', undefined],
])('023 carries %s over', (_case, target, binding) => {
  expect(deploymentAfter023(target)).toEqual(binding);
});

test('a binding is read by its area through the primary key, and bound connections through their partial index', () => {
  const db = migratedProjectDb();
  const plan = (sql: string): string[] => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail);
  expect(plan("SELECT config_json FROM project_integrations WHERE area = 'deployment'")).toEqual([expect.stringMatching(/^SEARCH project_integrations USING INDEX sqlite_autoindex_project_integrations_1 \(area=\?\)$/)]);
  expect(plan("SELECT area FROM project_integrations WHERE connection_id = 'c1'")).toEqual([expect.stringMatching(/USING INDEX project_integrations_connection \(connection_id=\?\)/)]);
});
