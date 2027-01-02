import { buildSliceFixture, withinBudget } from '@relay-v3/storage/testing';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, test, type TestContext, vi } from 'vitest';
import { openFromTemplate } from '../../src/core/test-template';
import { plainConnection, storeAt, migratedGlobalDb } from '../../src/global/fixture';
import { openGlobalStore } from '../../src/global/store';
import { BlobStore, DomainEventsStore, lifecycleCheck, openConnection, openDatabase, sweepOrphanBlobs } from '../../src/index';
import { PROJECT_MIGRATIONS } from '../../src/migrations/project';
import { migrate } from '../../src/migrations/runner';
import { openProjectDatabase } from '../../src/project/database';
import { count } from '../../src/project/fixture';

describe('Connections', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  const tempDbPath = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-storage-'));
    dirs.push(dir);
    return join(dir, 'project.db');
  };

  test('only committed transactions announce their changes, in order, and a throwing listener fails neither the write nor later listeners', () => {
    {
      const conn = openConnection(':memory:');
      conn.db.exec('CREATE TABLE slices (id TEXT PRIMARY KEY) STRICT');
      const seen: string[] = [];
      conn.onChange(({ table, entityId }) => seen.push(`${table}:${entityId}`));
      const insert = (id: string) => {
        conn.prepare('INSERT INTO slices (id) VALUES (?)').run(id);
        conn.changed('slices', id);
      };

      expect(() => conn.transaction(() => { insert('s1'); throw new Error('abort'); })).toThrow('abort');
      conn.transaction(() => {
        insert('s2');
        expect(seen).toEqual([]); // nothing is announced before COMMIT
        insert('s3');
      });

      expect(seen).toEqual(['slices:s2', 'slices:s3']);
      expect(conn.prepare('SELECT id FROM slices ORDER BY id').all()).toEqual([{ id: 's2' }, { id: 's3' }]);
    }
    {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const conn = openConnection(':memory:');
      conn.db.exec('CREATE TABLE slices (id TEXT PRIMARY KEY) STRICT');
      const seen: (string | number)[] = [];
      conn.onChange(() => { throw new Error('observer broke'); });
      conn.onChange(({ entityId }) => seen.push(entityId));

      const written = conn.transaction(() => {
        conn.prepare("INSERT INTO slices (id) VALUES ('s1'), ('s2')").run();
        conn.changed('slices', 's1');
        conn.changed('slices', 's2');
        return 'done';
      });

      expect([written, seen]).toEqual(['done', ['s1', 's2']]);
      expect(logged).toHaveBeenCalledTimes(2);
      expect(conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 2 });
      logged.mockRestore();
    }
  });

  test('every opened handle carries the v3 pragmas and idle maintenance returns free pages', () => {
    const path = tempDbPath();
    const db = openDatabase(path);
    const pragma = (name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
    expect([pragma('journal_mode'), pragma('synchronous'), pragma('foreign_keys'), pragma('busy_timeout'), pragma('temp_store'), pragma('auto_vacuum'),
      pragma('cache_size'), pragma('mmap_size')]).toEqual(['wal', 1, 1, 5000, 2, 2, -16000, 67108864]);
    db.close();

    const conn = openConnection(path);
    conn.db.exec(`CREATE TABLE filler (id INTEGER PRIMARY KEY, tag INTEGER NOT NULL, body BLOB NOT NULL) STRICT;
    CREATE INDEX filler_tag ON filler (tag);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO filler (tag, body) SELECT i % 5, randomblob(4000) FROM n;
    DELETE FROM filler WHERE id > 1;`);
    conn.prepare('SELECT id FROM filler WHERE tag = ?').all(1); // gives PRAGMA optimize a reason to analyze the index
    const freePages = () => conn.prepare('PRAGMA freelist_count').get()?.freelist_count;
    const statTables = () => conn.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'").all();
    expect(freePages()).toBeGreaterThan(0);
    expect(statTables()).toEqual([]);
    conn.maintain();
    expect(freePages()).toBe(0);
    expect(conn.prepare("SELECT tbl FROM sqlite_stat1 WHERE tbl = 'filler' LIMIT 1").all()).toHaveLength(1);
    conn.db.close();
  });
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-template-test-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

type Db = ReturnType<typeof openConnection>['db'];
const schemaOf = (db: Db) => db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all();
const appliedAt = (db: Db) =>
  (db.prepare('SELECT applied_at FROM schema_migrations ORDER BY version').all() as { applied_at: number }[]).map((r) => r.applied_at);
/** The schema and every row, shadow tables included. */
const contentsOf = (db: Db) => ({
  schema: schemaOf(db),
  rows: (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
  pragmas: ['foreign_keys', 'journal_mode', 'auto_vacuum', 'user_version'].map((p) => db.prepare(`PRAGMA ${p}`).get()),
});
const versionsOf = (db: Db) => (db.prepare('SELECT count(*) AS n FROM schema_migrations').get() as { n: number }).n;

describe('test database template', () => {
  it('migrates an existing older file for real instead of copying the template', () => {
    const path = join(dir, 'old.db');
    const old = openConnection(path);
    migrate(old, PROJECT_MIGRATIONS.slice(0, 3), () => 42);
    old.db.close();
    expect(openFromTemplate(path, PROJECT_MIGRATIONS, Date.now)).toBeNull();
    let calls = 0;
    const conn = openProjectDatabase(path, () => (calls++, 7));
    expect(calls).toBe(PROJECT_MIGRATIONS.length - 3);
    expect(appliedAt(conn.db)).toEqual(PROJECT_MIGRATIONS.map((_, i) => (i < 3 ? 42 : 7)));
    conn.db.close();
  });

  it('clones an isolated in-memory database identical to a fresh migration', () => {
    const migrations = PROJECT_MIGRATIONS;
    const a = openFromTemplate(':memory:', migrations, () => 5);
    const b = openFromTemplate(':memory:', migrations, () => 5);
    const raw = openConnection(':memory:');
    migrate(raw, migrations, () => 5);
    if (!a || !b) throw new Error('expected a clone');
    expect(contentsOf(a.db)).toEqual(contentsOf(raw.db));
    a.db.exec('CREATE TABLE scratch (x INTEGER) STRICT');
    expect(schemaOf(b.db)).toEqual(schemaOf(raw.db));
    for (const c of [a, b, raw]) c.db.close();
  });

  it('lets processes sharing one run directory build the same template at once', async () => {
    const shared = join(dir, 'shared');
    mkdirSync(shared);
    const program = join(dir, 'open.mjs');
    await build({
      stdin: {
        contents: `import { openFromTemplate } from './test-template';
          import { PROJECT_MIGRATIONS } from '../migrations/project';
          openFromTemplate(':memory:', PROJECT_MIGRATIONS, Date.now).db.close();`,
        resolveDir: fileURLToPath(new URL('../../src/core', import.meta.url)),
        loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'esm', outfile: program,
    });
    const env = { ...process.env, VITEST: 'true', RELAY_DB_TEMPLATE_DIR: shared };
    await Promise.all([1, 2, 3].map(() => promisify(execFile)(process.execPath, [program], { env })));
    expect(readdirSync(shared)).toEqual([expect.stringMatching(/^[0-9a-f]{64}\.db$/)]);
  });

  it('replays migrations outside Vitest (production)', () => {
    vi.stubEnv('VITEST', undefined);
    const path = join(dir, 'x.db');
    expect(openFromTemplate(path, PROJECT_MIGRATIONS, Date.now)).toBeNull();
    expect(existsSync(path)).toBe(false);
    const conn = openProjectDatabase(path);
    expect(versionsOf(conn.db)).toBe(PROJECT_MIGRATIONS.length);
    conn.db.close();
  });
});

describe('Schema checks', () => {
  test('a connection enforces foreign keys and the lifecycle check rejects states the contract does not name', () => {
    const db = openDatabase(':memory:');
    db.exec(`CREATE TABLE slices (id TEXT PRIMARY KEY, state TEXT NOT NULL ${lifecycleCheck('state')}) STRICT;
    CREATE TABLE steps (id INTEGER PRIMARY KEY, slice_id TEXT NOT NULL REFERENCES slices(id) ON DELETE CASCADE) STRICT;`);
    db.prepare("INSERT INTO slices VALUES ('s1', 'active')").run();
    expect(() => db.prepare("INSERT INTO slices VALUES ('s2', 'awaiting_gate')").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO slices VALUES ('s3', 'merged')").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO steps (slice_id) VALUES ('missing')").run()).toThrow(/FOREIGN KEY/);
    db.close();
  });
});

// Imported the way engine and server tests will import it.
describe('Query budgets', () => {
  const SCHEMA = readFileSync(new URL('../../src/testing/standin-schema.sql', import.meta.url), 'utf8');

  /** Holds the event loop for `ms` with work, not a timer. */
  function blockFor(ms: number): void {
    const end = performance.now() + ms;
    while (performance.now() < end) { /* busy */ }
  }

  test('work that scans a table without an index, or runs more queries than its ceiling, fails', async () => {
    {
      const db = buildSliceFixture(SCHEMA);
      const read = (counted: typeof db) => counted.prepare('SELECT id FROM slices WHERE title = ?').get('Slice 7');
      await expect(withinBudget(db, { maxQueries: 1 }, read)).rejects.toThrow(/full SCAN of slices/);
      await expect(withinBudget(db, { maxQueries: 1, allowScans: { slices: 'one-off report' } }, read)).resolves.toEqual({ id: 's007' });
      // A later statement of one exec, behind a comment, is checked as well.
      const batch = (counted: typeof db) => counted.exec("BEGIN; -- touch\nUPDATE slices SET position = position WHERE title = 'x'; COMMIT");
      await expect(withinBudget(db, { maxQueries: 1 }, batch)).rejects.toThrow(/full SCAN of slices in: -- touch/);
      db.exec('CREATE INDEX slices_title ON slices(title)');
      await expect(withinBudget(db, { maxQueries: 1 }, read)).resolves.toEqual({ id: 's007' });
    }
    {
      const db = buildSliceFixture(SCHEMA);
      const nPlusOne = (counted: typeof db) => {
        const milestones = counted.prepare('SELECT id FROM milestones WHERE id <= ? ORDER BY id').all('m03');
        const { all } = counted.prepare('SELECT id FROM slices WHERE milestone_id = ?'); // each call counts, not the read
        for (const { id } of milestones) all(id ?? null);
      };
      await expect(withinBudget(db, { maxQueries: 2 }, nPlusOne)).rejects.toThrow(/ran 4 queries, ceiling is 2/);
      await expect(withinBudget(db, { maxQueries: 4 }, nPlusOne)).resolves.toBeUndefined();
    }
  });

  test('work that holds the event loop past its lag p99 limit fails, and work within it passes', async () => {
    const db = buildSliceFixture(SCHEMA);
    await expect(withinBudget(db, { maxQueries: 0, maxLagP99Ms: 20 }, () => blockFor(60))).rejects.toThrow(
      /event-loop lag p99 was \d+\.\d ms, limit is 20 ms/,
    );
    const yieldsThenBlock = async () => {
      for (let i = 0; i < 200; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      blockFor(60);
    };
    await expect(withinBudget(db, { maxQueries: 0, maxLagP99Ms: 20 }, yieldsThenBlock)).rejects.toThrow(/limit is 20 ms/);
    await expect(withinBudget(db, { maxQueries: 0, maxLagP99Ms: 1000 }, () => blockFor(5))).resolves.toBeUndefined();
  });
});

describe('Host access', () => {
  test('a network listener without token or Cloudflare auth is rejected and leaves the row unchanged', () => {
    const { hostAccess } = storeAt(migratedGlobalDb(), { now: 1 });
    expect(() => hostAccess.save({ listenMode: 'network' })).toThrow(/needs token or Cloudflare/);
    expect(hostAccess.save({ listenMode: 'network', authMode: 'cloudflare' }).listenMode).toBe('network');
    expect(() => hostAccess.save({ authMode: 'local' })).toThrow(/needs token or Cloudflare/);
    expect(hostAccess.get().authMode).toBe('cloudflare');
    // the local hatch drops the saved token
    hostAccess.save({ authMode: 'token', tokenBlob: new Uint8Array([1]), tokenHint: 'rly_…abcd' });
    expect(hostAccess.reset()).toMatchObject({ listenMode: 'local', authMode: 'local', tokenBlob: null, tokenHint: null });
  });
});

describe('Host inbox state', () => {
  const signIn = { kind: 'sign_in', entityId: 'claude', occurrence: '1' };
  const preview = { kind: 'preview_down', entityId: 'p1', occurrence: '7', projectId: 'p1' };

  test('triage and sent alerts hold for one occurrence and are forgotten once the alert clears or its project goes', () => {
    const db = migratedGlobalDb();
    const clock = { now: 100 };
    const announced: (readonly [string, string | number])[] = [];
    const store = storeAt(db, clock, announced);
    store.projects.add({ id: 'p1', name: 'p1', path: '/w/p1', position: 0 });
    announced.length = 0;

    store.hostInbox.markAlerted(signIn);
    store.hostInbox.snooze(signIn, 500);
    clock.now = 200;
    store.hostInbox.snooze(preview, 900);
    expect(store.hostInbox.list()).toEqual([
      { ...signIn, projectId: null, snoozedUntil: 500, alertedAt: 100 },
      { ...preview, snoozedUntil: 900, alertedAt: null },
    ]);
    expect(announced).toContainEqual(['host_inbox_state', 'claude']);

    store.hostInbox.unsnooze(signIn);
    store.hostInbox.unsnooze(preview);
    expect(store.hostInbox.list()).toMatchObject([{ snoozedUntil: null, alertedAt: 100 }, { snoozedUntil: null }]);

    // a new occurrence does not inherit what was done with the last one
    store.hostInbox.snooze({ ...signIn, occurrence: '2' }, 900);
    expect(store.hostInbox.list()[0]).toMatchObject({ occurrence: '2', snoozedUntil: 900, alertedAt: null });

    expect(store.hostInbox.retain([{ ...signIn, occurrence: '2' }, preview])).toBe(0);
    expect(store.hostInbox.retain([preview])).toBe(1);
    expect(store.hostInbox.list().map((row) => row.kind)).toEqual(['preview_down']);
    store.projects.remove('p1');
    expect(store.hostInbox.list()).toEqual([]);
    store.hostInbox.markAlerted(signIn);
    expect(store.hostInbox.retain([])).toBe(1);
  });
});

describe('Inbox head', () => {
  type Item = Parameters<ReturnType<typeof storeAt>['inboxHead']['replace']>[1][number];

  const item = (entityId: string, over: Partial<Item> = {}): Item => ({
    kind: 'question', entityId, priority: 'low', occurrence: '1', occurredAt: 1, title: entityId, subtitle: '',
    readAt: null, snoozedUntil: null, metaJson: null, badge: 'Question', canDismiss: false, canSnooze: true, alertKey: 'highQuestion',
    actions: [{ verb: 'open', label: 'Open' }], ...over,
  });
  // Home reads every project's head at once; the cap keeps both tables to a few rows per project.
  const allowScans = { inbox_head: 'every head, capped per project', inbox_head_meta: 'one row per project' };
  const counts = { high: 2 };
  const addProject = (store: ReturnType<typeof storeAt>, id: string, position = 0): void =>
    store.projects.add({ id, name: id, path: `/w/${id}`, position });

  test('replace swaps one project\'s head whole, keeps the most important rows, and removal cascades', async () => {
    const db = migratedGlobalDb();
    const announced: (readonly [string, string | number])[] = [];

    await withinBudget(db, { maxQueries: 700, allowScans }, (counted) => {
      const store = storeAt(counted, { now: 0 }, announced);
      addProject(store, 'p1');
      addProject(store, 'p2', 1);
      store.inboxHead.replace('p2', [item('other')], counts, 5);

      const activity = Array.from({ length: 51 }, (_, i) => item(`a${i}`, { occurredAt: 100 + i }));
      const question = item('old-question', { priority: 'high', snoozedUntil: 900 });
      const card = item('card', { priority: 'high' });
      expect(store.inboxHead.itemsOf('p1')).toEqual({ synced: false, items: [] });
      expect(store.inboxHead.replace('p1', [...activity, question, card], { high: 1 }, 10)).toBe(true);
      const head = (now: number) => store.inboxHead.listAll(now).find((row) => row.projectId === 'p1')!;
      const ids = (now: number): string[] => head(now).items.map((row) => row.entityId);
      expect(ids(899)).toHaveLength(51); // High rows sit beside the cap of the rest
      expect(ids(899)).not.toContain('a0');
      expect(ids(900)).toContain('old-question');
      expect(head(0).counts).toEqual({ high: 1 });
      expect(head(0).items.find((row) => row.entityId === 'card')).toEqual(card);
      expect(store.inboxHead.itemsOf('p1').items.filter((row) => row.priority === 'high').map((row) => row.entityId).sort()).toEqual(['card', 'old-question']);
      expect(store.inboxHead.dueItems(899)).toEqual([]);
      expect(store.inboxHead.dueItems(900)).toMatchObject([{ projectId: 'p1', entityId: 'old-question' }]);

      // the High rows have their own cap
      const many = Array.from({ length: 201 }, (_, i) => item(`h${i}`, { priority: 'high', occurredAt: i }));
      store.inboxHead.replace('p1', [...many, ...activity], counts, 11);
      expect(store.inboxHead.itemsOf('p1').items.filter((row) => row.priority === 'high')).toHaveLength(200);
      expect(ids(0)).toHaveLength(250);
      store.inboxHead.replace('p1', [...activity, question], counts, 12);

      // a failing replace leaves the last head standing
      expect(() => store.inboxHead.replace('p1', [item('x'), item('x')], { high: 0 }, 20)).toThrow(/UNIQUE/);
      expect(ids(900)).toHaveLength(51);

      expect(store.inboxHead.replace('p1', [], { high: 0 }, 30)).toBe(true);
      expect(ids(900)).toEqual([]);
      expect(store.inboxHead.replace('gone', [item('x')], counts, 30)).toBe(false);

      announced.length = 0;
      expect(store.projects.remove('p2')).toBe(true);
      expect(store.inboxHead.listAll(0).map((head) => head.projectId)).toEqual(['p1']);
    });
    expect(announced).toEqual([['projects', 'p2']]);
    expect(db.prepare("SELECT count(*) AS n FROM inbox_head WHERE project_id = 'p2'").get()).toEqual({ n: 0 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  test('a stale mark keeps the rows until the next sync, and the earliest future wake time is found by its index', () => {
    const db = migratedGlobalDb();
    const announced: (readonly [string, string | number])[] = [];
    const store = storeAt(db, { now: 0 }, announced);
    addProject(store, 'p1');
    addProject(store, 'p2', 1);
    store.inboxHead.replace('p1', [item('a', { snoozedUntil: 300 }), item('b', { snoozedUntil: 200 }), item('c')], counts, 10);
    announced.length = 0;

    store.inboxHead.markStale('p1');
    store.inboxHead.markStale('p1');
    store.inboxHead.markStale('p2'); // crashed before it ever synced
    store.inboxHead.markStale('gone');
    expect(announced).toEqual([['inbox_head', 'p1'], ['inbox_head', 'p2']]);
    expect(store.inboxHead.listAll(0)).toEqual([
      { projectId: 'p1', syncedAt: 10, stale: true, counts, items: [item('c')] },
      { projectId: 'p2', syncedAt: null, stale: true, counts: { high: 0 }, items: [] },
    ]);
    store.inboxHead.replace('p1', [item('a', { snoozedUntil: 300 }), item('b', { snoozedUntil: 200 })], counts, 20);
    expect(store.inboxHead.listAll(0)[0]).toMatchObject({ syncedAt: 20, stale: false });

    expect(store.inboxHead.earliestSnooze(0)).toBe(200);
    expect(store.inboxHead.earliestSnooze(200)).toBe(300);
    expect(store.inboxHead.earliestSnooze(300)).toBeNull();
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT MIN(snoozed_until) FROM inbox_head WHERE snoozed_until IS NOT NULL AND snoozed_until > 0').all() as { detail: string }[];
    expect(plan.map(({ detail }) => detail)).toEqual([expect.stringMatching(/USING COVERING INDEX inbox_head_snoozed/)]);
  });
});

describe('Pending handoffs', () => {
  test('a lost preview page survives restart and only a delivered project prefix can advance the queue', ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'handoffs-'));
    let now = 10;
    const open = () => openGlobalStore(join(dir, 'global.db'), () => now);
    let host = open();
    onTestFinished(() => {
      host.conn.db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    for (const id of ['a', 'b']) host.store.projects.add({ id, name: id, path: join(dir, id), position: 0 });
    const pending = host.store.pendingHandoffs;
    const failures = host.conn.transaction(() => Array.from({ length: 33 }, (_, i) => {
      if (i === 1) pending.enqueuePreview('b', 1, 'other');
      const detail = `failure ${i}`;
      return { sequence: pending.enqueuePreview('a', 1, detail), occurredAt: 1, detail };
    }));
    expect(pending.claimPreviews()).toEqual({ projectId: 'a', failures: failures.slice(0, 32), attempt: 1 });
    expect(pending.acknowledgePreviews('a', failures[32]!.sequence)).toBe(false);
    expect(pending.acknowledgePreviews('b', failures[0]!.sequence)).toBe(false);
    expect(pending.claimPreviews()).toMatchObject({ projectId: 'b' });
    host.conn.db.close();
    host = open();
    const recovered = host.store.pendingHandoffs;
    const newer = recovered.enqueuePreview('a', now, 'new');
    expect(recovered.claimPreviews()).toBeUndefined();
    now += 30_000;
    expect(recovered.claimPreviews()).toEqual({ projectId: 'a', failures: failures.slice(0, 32), attempt: 2 });
    const through = failures[30]!.sequence;
    expect(recovered.acknowledgePreviews('a', through)).toBe(true);
    expect(recovered.acknowledgePreviews('a', through)).toBe(false);
    expect(recovered.claimPreviews()?.failures).toEqual([...failures.slice(31), { sequence: newer, occurredAt: 10, detail: 'new' }]);
  });
});

describe('Domain events', () => {
  const DAY = 86_400_000;
  const fact = { kind: 'release.shipped', subject: 'r', occurrence: 'ship', occurredAt: 0, schemaVersion: 1, payload: {} } as const;
  const target = { listener: 'trigger:release_shipped', destination: 't', configRevision: 1 } as const;

  function setup({ onTestFinished }: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), 'events-'));
    const conn = openProjectDatabase(join(dir, 'project.db'));
    onTestFinished(() => {
      conn.db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const blobs = new BlobStore(join(dir, 'blobs'));
    const store = new DomainEventsStore(conn, blobs);
    return { conn, blobs, store, db: conn.db, write: conn.transaction.bind(conn) };
  }

  test('capture follows the committing write, freezes membership and keeps overflow until the last receipt expires', ctx => {
    const { conn, blobs, store, db, write } = setup(ctx);
    const payload = { x: 'é'.repeat(1021) };
    const event = { ...fact, payload };
    expect(() => store.record(event, [target])).toThrow(/transaction/);
    expect(() => write(() => store.record(event, []))).toThrow(/Prepare overflow/);
    db.exec('CREATE TEMP TABLE source(revision INTEGER) STRICT; INSERT INTO source VALUES (1)');
    const source = { expected: 1, current: () => Number(db.prepare('SELECT revision FROM source').get()!.revision) };
    expect(() => write(() => store.withPrepared(event, source, () => {}))).toThrow(/before opening/);
    let hash = '';
    expect(() => store.withPrepared(event, source, (record, staged) => {
      hash = staged!;
      expect(sweepOrphanBlobs(conn, blobs, [hash])).toBe(0);
      expect(() => write(() => {
        db.exec('UPDATE source SET revision = 2');
        record([target]);
      })).toThrow(/Stale event source/);
      return write(() => {
        record([target]);
        expect(blobs.remove(hash)).toBe(false);
        store.record({ ...fact, occurrence: 'invalid' }, [target, target]);
      });
    })).toThrow(/UNIQUE/);
    expect(count(db, 'domain_events') + count(db, 'event_deliveries')).toBe(0);
    expect(sweepOrphanBlobs(conn, blobs, [hash])).toBe(1);

    const scoped = { ...fact, kind: 'slice.completed', scope: 'milestone', payload: { scope: 'work' } } as const;
    expect(() => write(() => store.record(scoped, [{ ...target, listener: 'lead' }]))).toThrow(/subscriber/);
    expect(store.read(write(() => store.record(scoped, [])))).toEqual(scoped);
    const shared = store.withPrepared({ ...event, occurrence: 'shared' }, source, record => write(() => record([])));
    const original = { ...payload };
    const id = store.withPrepared(event, source, record => {
      payload.x = payload.x.slice(1);
      const captured = write(() => record([target]));
      expect(write(() => record([{ ...target, destination: 'new' }]))).toBe(captured);
      return captured;
    });
    expect(store.due(target.listener, 0).map(d => d.destination)).toEqual(['t']);
    expect(() => write(() => store.record(event, []))).toThrow(/Conflicting/);
    const inline = write(() => store.record({ ...event, occurrence: 'another' }, []));
    expect(store.read(inline)?.payload).toEqual(payload);
    const prune = (now: number, expected: string[]) => {
      const page = write(() => store.prune(now));
      expect(page).toEqual({ cursor: null, candidates: expected });
      return sweepOrphanBlobs(conn, blobs, page.candidates);
    };
    expect(prune(31 * DAY, [hash])).toBe(0);
    expect(store.read(shared)).toBeNull();
    expect(store.read(inline)).toBeNull();
    expect(store.read(id)?.payload).toEqual(original);
    const claim = write(() => store.claim(store.due(target.listener, 31 * DAY)[0]!, 31 * DAY, 1))!;
    write(() => store.settle(claim, 31 * DAY, 'delivered'));
    expect(prune(38 * DAY - 1, [])).toBe(0);
    expect(prune(38 * DAY, [hash])).toBe(1);
  });

  test('one changed destination skips, expired attempts back off and stale acceptance rolls back', ctx => {
    const { store, db, write } = setup(ctx);
    const id = write(() => store.record(fact, [target, { ...target, destination: 'other' }]));
    const [changed, due] = store.due(target.listener, 0);
    expect(write(() => store.claim(changed!, 0, 2))).toBeNull();
    const first = write(() => store.claim(due!, 0, 1))!;
    expect(write(() => store.claim(due!, 0, 1))).toBeNull();
    expect(store.nextDue()).toBe(first.dueAt);
    const take = (now: number) => write(() => store.claim(store.due(target.listener, now)[0]!, now, 1));
    expect(() => write(() => store.settle(first, first.dueAt, 'delivered'))).toThrow(/Stale/);
    expect(take(first.dueAt)).toBeNull();
    let now = first.dueAt + 5000;
    for (let attempt = 2; attempt <= 8; attempt++) {
      expect(store.nextDue()).toBe(now);
      const claim = take(now)!;
      if (attempt === 2) {
        expect(() => write(() => {
          store.record({ ...fact, occurrence: 'effect' }, []);
          store.settle(first, first.dueAt - 1, 'delivered'); // Even a lagging clock cannot revive an earlier attempt.
        })).toThrow(/Stale/);
        expect(count(db, 'domain_events')).toBe(1);
      }
      write(() => store.settle(claim, now, 'retry'));
      if (attempt < 8) now += 5000 * 2 ** (attempt - 1);
    }
    expect(store.nextDue()).toBeNull();
    expect(db.prepare('SELECT state, attempts FROM event_deliveries ORDER BY destination').all())
      .toEqual([{ state: 'skipped', attempts: 0 }, { state: 'dead', attempts: 8 }]);
    write(() => store.prune(now + 30 * DAY - 1));
    expect(store.read(id)).toEqual(fact);
    write(() => store.prune(now + 30 * DAY));
    expect(store.read(id)).toBeNull();
  });
});

describe('Domain events at scale', () => {
  test('capture, claim, settlement and cleanup seek bounded pages across 100 pages of expired events', async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'event-scale-'));
    const { db } = openProjectDatabase(join(dir, 'project.db'));
    onTestFinished(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const blobs = new BlobStore(join(dir, 'blobs'));
    const now = 40 * 86_400_000;
    db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 10100)
    INSERT INTO domain_events(event_id, kind, schema_version, subject, occurrence, occurred_at, payload_json)
      SELECT i, 'release.shipped', 1, 'release', i, 1, '{}' FROM n;
    INSERT INTO event_deliveries(event_id, listener, destination, config_revision, state, terminal_at, due_at)
      SELECT event_id, 'trigger:release_shipped', 't', 1,
        CASE WHEN sequence <= 100 THEN 'pending' ELSE 'delivered' END,
        CASE WHEN sequence > 100 THEN 1 END, CASE WHEN sequence <= 100 THEN ${now + 1} END FROM domain_events;
    BEGIN IMMEDIATE;
  `);
    const plans = new Set<string>();
    const budget = <T>(maxQueries: number, work: (store: DomainEventsStore) => T) =>
      withinBudget(db, { maxQueries, allowScans: { json_each: 'Only supplied destinations or one cleanup page' } },
        handle => work(new DomainEventsStore({
          ...plainConnection(handle),
          prepare(sql) {
            const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join('\n');
            if (plan.includes('TEMP B-TREE')) throw new Error(plan);
            plans.add(plan);
            return handle.prepare(sql);
          },
        }, blobs)));
    const listener = 'trigger:release_shipped';
    await budget(3, store => store.record({
      kind: 'release.shipped', subject: 'r', occurrence: 'new', occurredAt: now, schemaVersion: 1, payload: {},
    }, Array.from({ length: 200 }, (_, i) => ({ listener, destination: String(i), configRevision: 1 }))));
    expect(await budget(1, store => store.nextDue())).toBe(now);
    const claim = await budget(2, store => {
      const due = store.due(listener, now);
      expect(due).toHaveLength(100);
      return store.claim(due[0]!, now, 1);
    });
    await budget(1, store => store.settle(claim!, now, 'delivered'));
    const { cursor, candidates } = await budget(2, store => store.prune(now));
    expect(candidates).toEqual([]);
    expect(cursor?.sequence).toBe(100);
    expect((await budget(2, store => store.prune(now, cursor))).cursor?.sequence).toBe(200);
    // A resume near the end of a shared timestamp must seek past the earlier pages.
    const tail = await budget(2, store => store.prune(now, { occurredAt: 1, sequence: 10000 }));
    expect(tail.cursor?.sequence).toBe(10100);
    expect(count(db, 'domain_events')).toBe(9901);
    expect(count(db, 'event_deliveries')).toBe(10100);
    const plan = [...plans].join('\n');
    expect(plan).toMatch(/SEARCH domain_events USING (COVERING )?INDEX domain_events_age .*sequence>/);
    for (const index of ['event_deliveries_listener_due', 'event_deliveries_due']) {
      expect(plan).toMatch(new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index}\\b`));
    }
    await expect(budget(1, store => store.due(listener, now).map(row => store.read(row.eventId))))
      .rejects.toThrow(/ceiling/);
    db.exec('DROP INDEX event_deliveries_due');
    await expect(budget(1, store => store.nextDue())).rejects.toThrow(/SCAN|TEMP B-TREE/);
    db.exec('ROLLBACK');
  });
});
