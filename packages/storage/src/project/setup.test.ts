import { expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import { markLegacySetupImported, readLegacySetupState, readSetup, writeSetup } from '../index';
import { migratedProjectDb, seedProject } from './fixture';

test('setup updates only the fields given, and clearing machine setup clears its paths and systems together', () => {
  const db = migratedProjectDb();
  seedProject(db);
  const conn = plainConnection(db);
  expect(readSetup(conn)).toEqual({ machine: null, workspaceCommand: null, localFiles: [] });
  const machine = { command: 'sh tools.sh', path: ['bin'], os: ['linux'] } as const;
  writeSetup(conn, { machine, workspaceCommand: 'npm ci', localFiles: ['.env'] });
  writeSetup(conn, { localFiles: ['a', 'b'] });
  expect(readSetup(conn)).toEqual({ machine, workspaceCommand: 'npm ci', localFiles: ['a', 'b'] });
  writeSetup(conn, { machine: null });
  expect(readSetup(conn)).toEqual({ machine: null, workspaceCommand: 'npm ci', localFiles: ['a', 'b'] });
  expect(db.prepare('SELECT machine_setup_json AS m FROM project_settings').get()).toEqual({ m: null });
  writeSetup(conn, { workspaceCommand: null, localFiles: [] });
  expect(readSetup(conn)).toEqual({ machine: null, workspaceCommand: null, localFiles: [] });
});

test('legacy setup import is remembered once', () => {
  const db = migratedProjectDb();
  seedProject(db);
  const conn = plainConnection(db);
  expect(readLegacySetupState(conn)).toBe('pending');
  markLegacySetupImported(conn);
  expect(readLegacySetupState(conn)).toBe('imported');
});
