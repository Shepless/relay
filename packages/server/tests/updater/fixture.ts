// Test-only: never imported by a program. A scripted Docker, a fake clock, a config, and a Relay home with real
// SQLite databases, blobs and records, so the updater's tests run without Docker, sleeps or network.
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rollingTail, type RunCommand, type SpawnCommand } from '../../src/updater/commands';
import { updaterConfig, type UpdaterConfig } from '../../src/updater/config';
import type { Clock } from '../../src/updater/health';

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

/** One streamed command a scripted spawner started: its line, its environment additions, and how to end it. */
interface ScriptedProcess {
  readonly line: string;
  readonly extraEnv: Readonly<Record<string, string>> | undefined;
  readonly omitEnv: readonly string[] | undefined;
  readonly cwd: string | undefined;
  readonly cancelled: () => boolean;
  write(text: string): void;
  exit(code: number): void;
}

/**
 * A `SpawnCommand` whose processes run until the test ends them. With `auto`, each one exits at once with what `auto`
 * answers; without it, the test calls `exit` on `processes[i]`. A cancel ends the process with code 143.
 */
export function scriptedSpawn(auto?: (args: readonly string[]) => { code: number; output: string }) {
  const processes: ScriptedProcess[] = [];
  const spawn: SpawnCommand = (cmd, args, { extraEnv, omitEnv, cwd }) => {
    const tail = rollingTail();
    let settle: (code: number) => void = () => undefined;
    let cancelled = false;
    const done = new Promise<{ code: number; output: string; cancelled: boolean; timedOut: boolean }>((resolve) => {
      settle = (code) => resolve({ code, output: tail.text(), cancelled, timedOut: false });
    });
    const proc: ScriptedProcess = {
      line: [cmd, ...args].join(' '),
      extraEnv,
      omitEnv,
      cwd,
      cancelled: () => cancelled,
      write: (text) => tail.push(Buffer.from(text)),
      exit: (code) => settle(code),
    };
    processes.push(proc);
    if (auto) {
      const { code, output } = auto(args);
      proc.write(output);
      proc.exit(code);
    }
    return {
      done,
      tail: () => tail.text(),
      cancel: () => {
        cancelled = true;
        settle(143);
      },
    };
  };
  return { spawn, processes };
}

export function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'relay-updater-test-')));
}

/** A config for `home` with a 10 s soak of two checks 2 s apart. */
export function testConfig(home: string): UpdaterConfig {
  return {
    ...updaterConfig({ RELAY_DOCKER_TOKEN: TOKEN, RELAY_DOCKER_RELAY_HOME: home, RELAY_DOCKER_BACKUP_DIR: join(home, '..', 'backups') }),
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

let seed: string | undefined;

/** The home every test starts from, built once: its databases are closed, so a plain copy of the folder is whole. */
function seedHome(): string {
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

/** A writable Relay home: `global.db` and projects `p-a`, `p-b`, each with a `project.db`, a blob, a record and an upload. */
export function relayHome(): string {
  seed ??= seedHome();
  const home = join(scratch(), 'home');
  cpSync(seed, home, { recursive: true });
  return home;
}
