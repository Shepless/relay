import { readSetup } from '@relay-v3/storage';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { commit, sh, tempRepo } from '../git/fixture';
import { testProject } from '../pipeline/fixture';
import { importLegacySetup } from './legacy-import';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

const RELAY_FILE = JSON.stringify({ version: '1', os: ['linux', 'darwin'], setup: 'scripts/relay-setup-tools.sh', path: ['node/bin'] });
const MACHINE = { command: `RELAY_TOOLS="$TOOLS_DIR" sh 'scripts/relay-setup-tools.sh'`, path: ['node/bin'], os: ['linux', 'darwin'] };

function project(consents: Record<string, unknown> = { 'recipe:build': { install: ['npm ci'], copy: ['.env'] }, 'recipe:run': { start: 'npm start' } }) {
  const conn = testProject();
  for (const [key, value] of Object.entries(consents)) {
    conn.prepare('INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, 1)').run(key, key, JSON.stringify(value));
  }
  return conn;
}
const keys = (conn: ReturnType<typeof project>) => (conn.prepare("SELECT key FROM standing_consents WHERE key <> 'archive:architecture:settings' ORDER BY key").all() as { key: string }[]).map((row) => row.key);

test('imports the recipe and committed file once, drops only the build recipe, and does nothing on a second start', async () => {
  commit(repo.repo, { 'relay.environment.json': RELAY_FILE });
  const conn = project();

  expect(await importLegacySetup(conn, repo.repo, 'main')).toBe(true);
  expect(readSetup(conn)).toEqual({ machine: MACHINE, workspaceCommand: 'npm ci', localFiles: ['.env'] });
  expect(keys(conn)).toEqual(['recipe:run']);

  conn.prepare('INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, 1)').run('recipe:build', 'b', '{"install":["x"]}');
  expect(await importLegacySetup(conn, repo.repo, 'main')).toBe(false);
  expect(readSetup(conn).workspaceCommand).toBe('npm ci');
  expect(keys(conn)).toEqual(['recipe:run']);
});

test('an unreadable repository leaves the import pending, and the next start imports it', async () => {
  const conn = project();
  expect(await importLegacySetup(conn, `${repo.root}/missing`, 'main')).toBe(false);
  expect(await importLegacySetup(conn, repo.repo, 'no-such-branch')).toBe(false);
  expect(readSetup(conn).workspaceCommand).toBeNull();
  expect(keys(conn)).toContain('recipe:build');

  commit(repo.repo, { 'relay.environment.json': RELAY_FILE });
  expect(await importLegacySetup(conn, repo.repo, 'main')).toBe(true);
  expect(readSetup(conn).machine).toEqual(MACHINE);
});

test('a file that fails validation imports nothing of itself, and the recipe and the finish still happen', async () => {
  commit(repo.repo, { 'relay.environment.json': JSON.stringify({ version: '1', os: ['linux'], setup: '../escape.sh' }) });
  const conn = project();
  expect(await importLegacySetup(conn, repo.repo, 'main')).toBe(true);
  expect(readSetup(conn)).toEqual({ machine: null, workspaceCommand: 'npm ci', localFiles: ['.env'] });
  expect(sh(repo.repo, 'status', '--porcelain')).toBe('');
});

test('a project with no saved recipe and no file just finishes', async () => {
  const conn = project({});
  expect(await importLegacySetup(conn, repo.repo, 'main')).toBe(true);
  expect(readSetup(conn)).toEqual({ machine: null, workspaceCommand: null, localFiles: [] });
});
