import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import { plainConnection } from '../../src/global/fixture';
import { EngineeringStandardsStore, markLegacySetupImported, openGlobalStore, openProjectDatabase, OwnersStore, readLegacySetupState, readSetup, writeSetup } from '../../src/index';
import { ExternalLinksStore } from '../../src/project/external-links';
import { migratedProjectDb, primaryLeadDb, seedProject } from '../../src/project/fixture';
import { convertLegacyRecipe } from '../../src/project/legacy-recipe';
import { withinBudget } from '../../src/testing';

describe('Project setup', () => {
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
});

describe('Legacy recipe', () => {
  const convert = (recipe: Record<string, unknown>, hasChecks = false) => convertLegacyRecipe(recipe, { hasChecks });

  // The live projects' saved recipes (the install and link lists as `recipe:build` held them; tiktok's two guarded installs are shortened).
  const LIVE = {
    relay: { install: ['npm ci'] },
    iptv: { install: ['npm --prefix backend ci', 'npm --prefix frontend ci'] },
    mold: { install: ['npm ci --no-audit --no-fund'], test: 'npm test' },
    'plush-squad': { install: ['npm ci --no-audit --no-fund'], test: 'npm test' },
    tiktok: { install: ['test -d .venv/bin || python3 -m venv .venv', 'npm --prefix frontend ci'], link: ['.venv', 'frontend/node_modules'], test: 'pytest' },
  };

  test('converts each live project recipe: one install stays verbatim, several are joined, links come first and node_modules is never linked', () => {
    const commands = Object.fromEntries(Object.entries(LIVE).map(([name, recipe]) => [name, convert(recipe, true)]));
    expect(commands['relay']).toEqual({ workspaceCommand: 'npm ci', localFiles: [], check: null });
    expect(commands['iptv']?.workspaceCommand).toBe('( npm --prefix backend ci ) && ( npm --prefix frontend ci )');
    expect(commands['mold']?.workspaceCommand).toBe('npm ci --no-audit --no-fund');
    expect(commands['plush-squad']?.workspaceCommand).toBe('npm ci --no-audit --no-fund');
    const guard = `[ -z "\${PROJECT_ROOT:-}" ] || [ ! -e "$PROJECT_ROOT"/'.venv' ] || [ -e '.venv' ] || [ -L '.venv' ] || { mkdir -p "$(dirname '.venv')" && ln -s "$PROJECT_ROOT"/'.venv' '.venv'; }`;
    expect(commands['tiktok']?.workspaceCommand).toBe(`( ${guard} ) && ( test -d .venv/bin || python3 -m venv .venv ) && ( npm --prefix frontend ci )`);
  });

  test('a path with a space and a single quote is quoted so the shell reads it back as the same word', () => {
    const { workspaceCommand } = convert({ link: ["my dir/it's"] });
    expect(workspaceCommand).toContain(`'my dir/it'\\''s'`);
    expect(workspaceCommand).not.toContain(`"my dir`);
  });

  test('copy becomes local files, the fallback test only when the project has no checks, and ports and data are dropped', () => {
    const recipe = { copy: ['.env', '.env', 'a/b.json'], test: ' npm test ', ports: [{ name: 'P', port: 1 }], data: ['x'] };
    expect(convert(recipe)).toEqual({ workspaceCommand: null, localFiles: ['.env', 'a/b.json'], check: 'npm test' });
    expect(convert(recipe, true).check).toBeNull();
  });
});

describe('Owners', () => {
  test('owners-store requires first approval and preserves rule lows through replacement and final removal', async () => {
    const db = primaryLeadDb();
    const store = new OwnersStore(plainConnection(db));
    const io = { id: 'io', job: 'Storage', paths: ['db/', 'files/'], protectedPatterns: ['open(', 'write('],
      pureRoots: [{ path: 'core/', forbiddenPatterns: ['fetch('] }] };
    const git = { id: 'git', job: 'Git', paths: ['git/'], protectedPatterns: ['open('], pureRoots: [] };
    const scan = (open: number, id = io.id) => new Map([
      [id, new Map([['open(', open], ['write(', 2]])], [git.id, new Map([['open(', 4]])],
    ]);
    const injected = { ...io, counts: [{ pattern: 'open(', current: 99, ceiling: 99 }] };
    expect(() => store.saveApproved(0, 'a', [], new Map())).toThrow(/at least one/);
    expect(() => store.saveApproved(0, 'a', [injected], scan(1))).toThrow(/unknown key/);
    expect(() => store.saveApproved(0, 'a', [io], new Map())).toThrow(/count/);
    expect(store.read()).toEqual({ configured: false, rev: 0, base: null, rows: [] });

    const saved = store.saveApproved(0, 'a', [io, git], scan(1));
    expect(saved.rows[0]).toEqual({ ...io, counts: [
      { pattern: 'open(', current: 1, ceiling: 1 }, { pattern: 'write(', current: 2, ceiling: 2 },
    ] });
    expect(() => store.saveApproved(0, 'a', [], new Map())).toThrow(/changed/);
    store.advance(1, 'a', 'b', scan(0));
    const increased = store.advance(1, 'b', 'c', scan(3));
    expect(store.advance(1, 'b', 'c', scan(0))).toEqual(increased);
    expect(() => store.advance(1, 'b', 'd', scan(0))).toThrow(/target changed/);
    expect(() => store.saveApproved(1, 'b', [], new Map())).toThrow(/changed/);

    const edited = { ...io, job: git.job, protectedPatterns: io.protectedPatterns.toReversed() };
    const rows = [{ ...git, job: io.job }, edited];
    db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON code_owners
    WHEN NEW.position = 1 BEGIN SELECT RAISE(ABORT, 'insert failed'); END`);
    expect(() => store.saveApproved(1, 'c', rows, scan(3))).toThrow('insert failed');
    expect(store.read()).toEqual(increased);
    db.exec('DROP TRIGGER fail_second');
    store.saveApproved(1, 'c', rows, scan(3));
    const snapshot = await withinBudget(db, { maxQueries: 1 }, conn => new OwnersStore(plainConnection(conn)).read());
    expect(snapshot.rows).toEqual([
      { ...rows[0], counts: [{ pattern: 'open(', current: 4, ceiling: 4 }] },
      { ...edited, counts: [{ pattern: 'write(', current: 2, ceiling: 2 }, { pattern: 'open(', current: 3, ceiling: 0 }] },
    ]);
    const replaced = store.saveApproved(2, 'c', [{ ...io, id: 'new', paths: io.paths.toReversed() }], scan(3, 'new'));
    expect(replaced.rows[0]?.counts[0]?.ceiling).toBe(0);
    expect(store.saveApproved(3, 'c', [], new Map())).toEqual({ configured: true, rev: 4, base: 'c', rows: [] });
  });
});

describe('Engineering standards', () => {
  function databasePath() {
    const dir = mkdtempSync(join(tmpdir(), 'standards-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, 'test.db');
  }

  test('host standards reject stale saves and keep an intentional clear across reopen', () => {
    const path = databasePath();
    const { conn, store: { standards } } = openGlobalStore(path);
    try {
      const initial = standards.read();
      expect(standards.save(initial.rev, [])).toEqual({ rev: 1, rows: [] });
      expect(() => standards.save(initial.rev, initial.rows)).toThrow(/changed/);
      expect(() => standards.save(initial.rev, [])).toThrow(/changed/);
    } finally {
      conn.db.close();
    }
    const reopened = openGlobalStore(path);
    onTestFinished(() => reopened.conn.db.close());
    expect(reopened.store.standards.read()).toEqual({ rev: 1, rows: [] });
  });

  test('project standards preserve order, skip unchanged writes and roll back failed replacements', async () => {
    const conn = openProjectDatabase(databasePath());
    onTestFinished(() => conn.db.close());
    const standards = new EngineeringStandardsStore(conn, 'project');
    expect(standards.read()).toEqual({ rev: 0, rows: [] });
    const rows = [{ do: 'Review', dont: 'Guess' }, { do: 'Test', dont: 'Skip' }];
    const saved = standards.save(0, rows);
    const snapshot = await withinBudget(conn.db, { maxQueries: 1 }, (db) =>
      new EngineeringStandardsStore(plainConnection(db), 'project').read());
    expect(snapshot).toEqual({ rev: 1, rows });
    const changes = conn.prepare('SELECT total_changes() AS writes');
    const before = changes.get();
    expect(standards.save(1, rows)).toEqual(saved);
    expect(changes.get()).toEqual(before);

    const reordered = rows.toReversed();
    conn.db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON engineering_standards
    WHEN NEW.position = 1 BEGIN SELECT RAISE(ABORT, 'insert failed'); END`);
    expect(() => standards.save(1, reordered)).toThrow('insert failed');
    expect(standards.read()).toEqual(saved);
    conn.db.exec('DROP TRIGGER fail_second');
    standards.save(1, reordered);
    expect(standards.read()).toEqual({ rev: 2, rows: reordered });
  });
});

describe('External links', () => {
  const link = { provider: 'github', scopeId: 'o/r', kind: 'issue', remoteId: '7', externalKey: 'o/r#7', url: 'https://github.com/o/r/issues/7', titleCache: 'Bug' } as const;

  test('links are found by owner, remote identity and snapshot path; cache updates, removal and cascade work', () => {
    const db = migratedProjectDb();
    seedProject(db);
    const store = new ExternalLinksStore(plainConnection(db), () => 5);
    store.insert({ ...link, id: 'a', sliceId: 's1', recordPath: 'reports/external_a.md' });
    store.insert({ ...link, id: 'b', milestoneId: 'm1' });
    expect(store.bySlice('s1').map((l) => l.id)).toEqual(['a']);
    expect(store.byMilestone('m1')).toMatchObject([{ id: 'b', metaJson: '{}', statusCache: null, updatedAt: 5 }]);
    expect(store.byRemote('github', 'o/r', 'issue', '7').map((l) => l.id)).toEqual(['a', 'b']);
    expect(store.byRecordPath('reports/external_a.md')?.id).toBe('a');
    expect(store.linkedRecordPaths()).toEqual(['reports/external_a.md']);
    expect(store.updateCache('a', { titleCache: 'Bug!', statusCache: 'closed' })).toBe(true);
    expect(store.get('a')).toMatchObject({ titleCache: 'Bug!', statusCache: 'closed' });
    expect(store.remove('b')).toBe(true);
    expect(store.remove('b')).toBe(false);
    db.exec("INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ('s9', 'm1', 'Gone', 9, 1, 1)");
    store.insert({ ...link, id: 'c', sliceId: 's9' });
    db.exec("DELETE FROM slices WHERE id = 's9'");
    expect(store.get('c')).toBeUndefined();
  });

  test('GitHub alerts and issue filters default and persist', () => {
    const store = new ExternalLinksStore(plainConnection(migratedProjectDb()), () => 1);
    expect(store.readGithub()).toEqual({ prAlerts: true, issueFilterJson: '{}' });
    store.writeGithub({ prAlerts: false, issueFilterJson: '{"labels":["bug"]}' });
    expect(store.readGithub()).toEqual({ prAlerts: false, issueFilterJson: '{"labels":["bug"]}' });
  });
});
