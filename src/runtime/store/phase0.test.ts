import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkDiskSpace, MIN_BACKUP_FREE_BYTES, MIN_BUILD_FREE_BYTES, MIN_MIGRATION_OVERHEAD_BYTES, setDiskFreeOverrideForTests } from '../core/diskGuard';
import { TestWorld } from '../testing/harness';
import { JOURNAL_SIZE_LIMIT_BYTES, listStoreBackups, restoreStoreBackup, StoreCore } from './StoreCore';

suite('Phase 0 — SQLite durability, pre-migration backups, disk guard, cut-off recovery & type-to-resume', function () {
  this.timeout(30000);
  let tmp: string;

  setup(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-phase0-'));
    setDiskFreeOverrideForTests(null);
  });

  teardown(() => {
    setDiskFreeOverrideForTests(null);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('StoreCore enables checkpoint_fullfsync and 64 MiB journal_size_limit on disk', () => {
    const dbPath = path.join(tmp, 'relay.db');
    const store = new StoreCore({ path: dbPath });
    try {
      const fullfsync = store.get<{ checkpoint_fullfsync: number }>('PRAGMA checkpoint_fullfsync');
      const limit = store.get<{ journal_size_limit: number }>('PRAGMA journal_size_limit');
      assert.equal(fullfsync?.checkpoint_fullfsync, 1);
      assert.equal(limit?.journal_size_limit, JOURNAL_SIZE_LIMIT_BYTES);
    } finally {
      store.close();
    }
  });

  test('a failed inner transaction caught by the outer one leaves none of its rows or change notices', () => {
    const store = new StoreCore({ path: path.join(tmp, 'relay.db'), migrations: [{ version: 1, sql: 'CREATE TABLE demo (id TEXT PRIMARY KEY);' }] });
    try {
      const heard: string[] = [];
      store.onChange((event) => heard.push(event.id));
      const write = (id: string) => {
        store.run('INSERT INTO demo (id) VALUES (?)', id);
        store.emit({ table: 'sessions', op: 'insert', id });
      };

      store.transaction(() => {
        write('outer-before');
        assert.throws(() =>
          store.transaction(() => {
            write('inner');
            throw new Error('inner fails');
          }),
        );
        write('outer-after');
      });

      const rows = store.all<{ id: string }>('SELECT id FROM demo ORDER BY id').map((row) => row.id);
      assert.deepEqual(rows, ['outer-after', 'outer-before']);
      assert.deepEqual(heard, ['outer-before', 'outer-after']);
    } finally {
      store.close();
    }
  });

  test('StoreCore backs up before migrating, preserves boundary on retry, keeps last 2 boundaries, and restores cleanly', () => {
    const dbPath = path.join(tmp, 'relay.db');
    let now = 1_000_000;
    const clock = { now: () => (now += 1000) };

    const m1 = [{ version: 1, sql: 'CREATE TABLE demo (id INTEGER PRIMARY KEY, name TEXT);' }];
    const m2 = [...m1, { version: 2, sql: 'ALTER TABLE demo ADD COLUMN extra TEXT;' }];
    const m3 = [...m2, { version: 3, sql: 'ALTER TABLE demo ADD COLUMN more TEXT;' }];
    const m4 = [...m3, { version: 4, sql: 'ALTER TABLE demo ADD COLUMN fourth TEXT;' }];

    // Initial v1 store with data
    const s1 = new StoreCore({ path: dbPath, clock, migrations: m1 });
    s1.run('INSERT INTO demo (id, name) VALUES (?, ?)', 1, 'before-v2');
    s1.close();
    assert.equal(listStoreBackups(dbPath).length, 0, 'brand new store needs no pre-migration backup');

    // Upgrade v1 -> v2 creates backup from-v1-to-v2
    const s2 = new StoreCore({ path: dbPath, clock, migrations: m2 });
    assert.equal(s2.schemaVersion, 2);
    s2.close();
    // A row written by a connection that stays open (and never checkpoints) lives only in the write-ahead log
    const holder = new DatabaseSync(dbPath);
    holder.exec('PRAGMA wal_autocheckpoint = 0');
    holder.prepare('UPDATE demo SET name = ? WHERE id = 1').run('after-v2');
    assert.ok(fs.statSync(`${dbPath}-wal`).size > 0, 'the update waits in the write-ahead log');
    const afterV2 = listStoreBackups(dbPath);
    assert.equal(afterV2.length, 1);
    assert.equal(afterV2[0].id, 'from-v1-to-v2');
    const firstAt = afterV2[0].at;

    // Simulate failed v2 -> v3 migration: backup is created, then a retry preserves the original snapshot
    const badM3 = [...m2, { version: 3, sql: 'INVALID SQL STATEMENT;' }];
    assert.throws(() => new StoreCore({ path: dbPath, clock, migrations: badM3 }));
    const afterFail = listStoreBackups(dbPath);
    assert.equal(afterFail.length, 2);
    const v2v3 = afterFail.find((b) => b.id === 'from-v2-to-v3');
    assert.ok(v2v3);
    const failAt = v2v3.at;
    assert.throws(() => new StoreCore({ path: dbPath, clock, migrations: badM3 }));
    assert.equal(listStoreBackups(dbPath).find((b) => b.id === 'from-v2-to-v3')?.at, failAt, 'retry does not overwrite clean snapshot');
    holder.close();

    // Successful v2 -> v3 -> v4 keeps only the 2 newest distinct boundaries
    const s3 = new StoreCore({ path: dbPath, clock, migrations: m3 });
    s3.close();
    const s4 = new StoreCore({ path: dbPath, clock, migrations: m4 });
    assert.equal(s4.schemaVersion, 4);
    s4.close();
    const kept = listStoreBackups(dbPath);
    assert.equal(kept.length, 2);
    assert.deepEqual(
      kept.map((b) => b.id),
      ['from-v3-to-v4', 'from-v2-to-v3'],
    );
    assert.ok(firstAt < failAt);

    // Restoring from-v2-to-v3 puts schema and data back to v2
    restoreStoreBackup(dbPath, kept[1].dir);
    const restored = new StoreCore({ path: dbPath, clock, migrations: m2 });
    try {
      assert.equal(restored.schemaVersion, 2);
      assert.equal(restored.get<{ name: string }>('SELECT name FROM demo WHERE id = 1')?.name, 'after-v2');
    } finally {
      restored.close();
    }
  });

  test('a store that applied version N+1 but not N applies N at its next open, once', () => {
    const dbPath = path.join(tmp, 'relay.db');
    const v1 = { version: 1, sql: 'CREATE TABLE a (x);' };
    const v3 = { version: 3, sql: 'CREATE TABLE c (x);' };
    new StoreCore({ path: dbPath, migrations: [v1, v3] }).close();
    const withLower = [v1, { version: 2, sql: 'CREATE TABLE b (x);' }, v3];
    const store = new StoreCore({ path: dbPath, migrations: withLower });
    try {
      assert.equal(store.get<{ n: number }>(`SELECT count(*) AS n FROM sqlite_master WHERE name = 'b'`)?.n, 1);
      assert.equal(store.schemaVersion, 3);
      assert.deepEqual(listStoreBackups(dbPath).map((backup) => backup.id), ['from-v3-adding-v2']);
    } finally {
      store.close();
    }
    // (run twice, CREATE TABLE b would throw)
    new StoreCore({ path: dbPath, migrations: withLower }).close();
  });

  test('a store from before versions were recorded takes every earlier version as applied and re-runs none', () => {
    const dbPath = path.join(tmp, 'relay.db');
    const old = new DatabaseSync(dbPath);
    old.exec('CREATE TABLE a (x); CREATE TABLE b (x); PRAGMA user_version = 2;');
    old.close();
    const migrations = [1, 2, 3].map((version) => ({ version, sql: `CREATE TABLE ${'abc'[version - 1]} (x);` }));
    const store = new StoreCore({ path: dbPath, migrations });
    try {
      assert.deepEqual(store.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version').map((row) => row.version), [1, 2, 3]);
      assert.equal(store.schemaVersion, 3);
    } finally {
      store.close();
    }
  });

  test('a change may rebuild a table others point at, but one that leaves a broken link fails the start and is rolled back', () => {
    const dbPath = path.join(tmp, 'relay.db');
    const v1 = { version: 1, sql: "CREATE TABLE parent (id TEXT PRIMARY KEY); CREATE TABLE child (pid TEXT REFERENCES parent(id)); INSERT INTO parent VALUES ('p'); INSERT INTO child VALUES ('p');" };
    const rebuild = { version: 2, sql: 'CREATE TABLE parent_new (id TEXT PRIMARY KEY, note TEXT); INSERT INTO parent_new (id) SELECT id FROM parent; DROP TABLE parent; ALTER TABLE parent_new RENAME TO parent;' };
    new StoreCore({ path: dbPath, migrations: [v1, rebuild] }).close();
    assert.throws(() => new StoreCore({ path: dbPath, migrations: [v1, rebuild, { version: 3, sql: 'DELETE FROM parent;' }] }), /child -> parent/);
    const after = new StoreCore({ path: dbPath, migrations: [v1, rebuild] });
    try {
      assert.equal(after.schemaVersion, 2);
      assert.equal(after.get<{ n: number }>('SELECT count(*) AS n FROM parent')?.n, 1);
      assert.equal(after.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys, 1);
    } finally {
      after.close();
    }
  });

  test('disk-space circuit breaker refuses builds, backups and migrations cleanly when space is low', () => {
    setDiskFreeOverrideForTests(500 * 1024 * 1024); // 500 MB free
    const build = checkDiskSpace(tmp, MIN_BUILD_FREE_BYTES, 'build');
    assert.equal(build.ok, false);
    if (!build.ok) {
      assert.match(build.message, /nearly out of disk space/i);
      assert.match(build.message, /start another build/);
    }
    const backup = checkDiskSpace(tmp, MIN_BACKUP_FREE_BYTES, 'backup');
    assert.equal(backup.ok, false);

    // Pre-migration backup refuses when disk is below margin
    const dbPath = path.join(tmp, 'low.db');
    setDiskFreeOverrideForTests(null);
    const s1 = new StoreCore({ path: dbPath, migrations: [{ version: 1, sql: 'CREATE TABLE t (id INTEGER);' }] });
    s1.close();
    // One copy of the store plus the overhead is enough
    setDiskFreeOverrideForTests(MIN_MIGRATION_OVERHEAD_BYTES + fs.statSync(dbPath).size * 1.5);
    new StoreCore({ path: dbPath, migrations: [{ version: 1, sql: 'CREATE TABLE t (id INTEGER);' }, { version: 2, sql: 'SELECT 1;' }] }).close();
    assert.deepEqual(listStoreBackups(dbPath).map((b) => b.id), ['from-v1-to-v2']);
    setDiskFreeOverrideForTests(10 * 1024 * 1024); // 10 MB free
    assert.throws(
      () => new StoreCore({ path: dbPath, migrations: [{ version: 1, sql: 'CREATE TABLE t (id INTEGER);' }, { version: 2, sql: 'SELECT 1;' }, { version: 3, sql: 'ALTER TABLE t ADD COLUMN x TEXT;' }] }),
      /nearly out of disk space/i,
    );
  });

  test('sendWhenLive lets an owner message restart a failed or interrupted chat, while system messages still cannot', async () => {
    const world = new TestWorld();
    const runtime = await world.start();
    try {
      const opened = await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir });
      assert.ok(opened.ok);
      const id = opened.value.id;
      await runtime.sessions.close(id);
      // Mark session interrupted via valid state transition (stopped -> starting -> interrupted)
      assert.ok(runtime.journal.setSessionState(id, 'starting').ok);
      assert.ok(runtime.journal.setSessionState(id, 'interrupted').ok);

      // System message cannot auto-restart an interrupted chat
      const sys = runtime.sessions.sendWhenLive(id, { source: 'system', from: 'Relay', text: 'ping' });
      assert.equal(sys.ok, false);

      // Owner message restarts it and delivers cleanly
      const sent = runtime.sessions.sendWhenLive(id, { source: 'user', text: JSON.stringify({ steps: [{ say: 'Back online!' }] }) });
      assert.equal(sent.ok, true);
      await runtime.sessions.settled(id);
      const replies = runtime.journal.listItems(id).filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text));
      assert.ok(replies.includes('Back online!'));
    } finally {
      await world.shutdown();
    }
  });

  test('continueAfterRestart names interrupted tool steps and caps crash loops at 3 within 5 minutes', async () => {
    const world = new TestWorld();
    world.continueAfterRestart = true;
    world.time = 10_000_000;
    const runtime = await world.start();
    let sessionId: string;
    try {
      const opened = await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir });
      assert.ok(opened.ok);
      sessionId = opened.value.id;
      await runtime.sessions.close(sessionId);
      // Seed an active turn with an in-flight tool_call and simulate an abrupt crash (`close()`, not graceful `shutdown()`)
      assert.ok(runtime.journal.setSessionState(sessionId, 'starting').ok);
      assert.ok(runtime.journal.setSessionState(sessionId, 'idle').ok);
      assert.ok(runtime.journal.setSessionState(sessionId, 'working').ok);
      const turn = runtime.journal.createTurn({ sessionId, source: 'user' });
      assert.ok(turn.ok);
      assert.ok(runtime.journal.setTurnState(turn.value.id, 'running').ok);
      runtime.journal.upsertItem({
        sessionId,
        turnId: turn.value.id,
        kind: 'tool_call',
        payload: { tool: 'run_command', title: 'docker compose up -d', state: 'running' },
      });
      runtime.close();

      // Restart 1: continuation prompt names the interrupted step
      world.time += 10_000;
      const runtime2 = await world.start();
      await runtime2.sessions.settled(sessionId);
      const messages = runtime2.journal.listItems(sessionId).filter((item) => item.kind === 'user_message').map((item) => String(item.payload.text));
      assert.ok(messages.some((text) => text.includes('docker compose up -d') && text.includes('Verify whether they already took effect')));

      // Seed 3 recent autoContinues and another interrupted turn to verify the crash-loop cap
      await runtime2.sessions.close(sessionId);
      const now = world.clock.now();
      const s = runtime2.journal.getSession(sessionId);
      runtime2.journal.setRunnerInfo(sessionId, { runner: { ...(s?.runner ?? {}), autoContinues: [now - 60_000, now - 30_000, now - 10_000] } });
      assert.ok(runtime2.journal.setSessionState(sessionId, 'starting').ok);
      assert.ok(runtime2.journal.setSessionState(sessionId, 'idle').ok);
      assert.ok(runtime2.journal.setSessionState(sessionId, 'working').ok);
      const turn2 = runtime2.journal.createTurn({ sessionId, source: 'user' });
      assert.ok(turn2.ok);
      assert.ok(runtime2.journal.setTurnState(turn2.value.id, 'running').ok);
      runtime2.close();

      // Restart 2: 4th crash within 5 minutes is capped and paused with crash_loop notice
      world.time += 10_000;
      const runtime3 = await world.start();
      const notices = runtime3.journal.listItems(sessionId).filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'crash_loop');
      assert.equal(notices.length, 1);
      assert.equal(runtime3.journal.getSession(sessionId)?.state, 'interrupted');
      assert.equal(runtime3.sessions.isLive(sessionId), false);
    } finally {
      await world.shutdown();
    }
  });
});
