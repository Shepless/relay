// Test-only: never imported by a program. A scripted Docker, a fake clock, a config, and a Relay home with real
// SQLite databases, blobs and records, so the updater's tests run without Docker, sleeps or network.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RunCommand } from './commands';
import { updaterConfig, type UpdaterConfig } from './config';
import type { Clock } from './health';

export const TOKEN = 'updater-secret';

/** A clock whose sleeps only move time on. */
export function fakeClock(): Clock {
  let now = 1_000_000;
  return { now: () => now, sleep: async (ms) => void (now += ms) };
}

/** A Docker that answers each command with `answer`, keeping every command line it was given. */
export function scriptedDocker(answer: (args: readonly string[]) => { code: number; output: string } | string = () => '') {
  const calls: string[] = [];
  const run: RunCommand = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const result = answer(args);
    return typeof result === 'string' ? { code: 0, output: result } : result;
  };
  return { run, calls };
}

export function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'relay-updater-test-'));
}

/** A config for `home` with a 10 s soak of two checks 2 s apart. */
export function testConfig(home: string): UpdaterConfig {
  return {
    ...updaterConfig({ UPDATER_TOKEN: TOKEN, UPDATER_RELAY_HOME: home, UPDATER_BACKUP_DIR: join(home, '..', 'backups') }),
    soak: { timeoutMs: 10_000, soakMs: 2_000, pollMs: 500, needed: 2 },
  };
}

/** A database with a parent and a child table joined by a foreign key, holding one linked row each. */
function seedDatabase(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;
    CREATE TABLE parent (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id) ON DELETE CASCADE) STRICT;
    CREATE INDEX child_parent ON child(parent_id);
    INSERT INTO parent (id) VALUES (1); INSERT INTO child (id, parent_id) VALUES (1, 1);`);
  db.close();
}

/** A Relay home: `global.db` and projects `p-a`, `p-b`, each with a `project.db`, a blob, a record and an upload. */
export function relayHome(): string {
  const home = join(scratch(), 'home');
  mkdirSync(home, { mode: 0o700 });
  seedDatabase(join(home, 'global.db'));
  for (const id of ['p-a', 'p-b']) {
    const dir = join(home, 'projects', id);
    for (const sub of ['blobs/ab', 'records', 'uploads']) mkdirSync(join(dir, sub), { recursive: true });
    seedDatabase(join(dir, 'project.db'));
    writeFileSync(join(dir, 'blobs', 'ab', 'abcdef'), `blob of ${id}`);
    writeFileSync(join(dir, 'records', 'roadmap.md'), `# ${id}`);
    writeFileSync(join(dir, 'uploads', 'big.bin'), 'not backed up');
  }
  return home;
}
