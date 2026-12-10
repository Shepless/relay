// The migrator against the real read-only v2 snapshots (`RELAY_V3_FIXTURES`, default `~/.relay-v3-fixtures`): the Relay
// and TikTok project stores, the global store and the settings files, as `scripts/` snapshots them from a live v2 home.
// Skipped where no snapshot exists; fixtures are kept outside git.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isId } from '@relay-v3/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateV2ToV3 } from './index';
import type { MigrationReport } from './report';

const FIXTURES = process.env['RELAY_V3_FIXTURES'] ?? join(homedir(), '.relay-v3-fixtures');
const MANIFEST = join(FIXTURES, 'manifest.json');
const SETTINGS_FILES = ['settings.json', 'projects.json', 'push-subscriptions.json'];
const DAY_MS = 86_400_000;
const MIGRATION_MS = 180_000;

interface Manifest {
  readonly takenAt: string;
  readonly stores: readonly { readonly name: string; readonly file: string }[];
  /** Each project's `records/` files, relative to the fixtures. */
  readonly records: readonly { readonly name: string; readonly files: readonly string[] }[];
}

/**
 * A v2 home laid out as v2 keeps it (`global/relay.db`, `projects/<id>/relay.db` and `records/`, the settings JSON), made of symlinks
 * to the snapshot, so the migrator reads the fixtures themselves and any write would land on them.
 */
function stageV2Home(root: string, manifest: Manifest): string {
  const home = join(root, 'v2');
  for (const { name, file } of manifest.stores) {
    const dir = name === 'global' ? join(home, 'global') : join(home, 'projects', name);
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(FIXTURES, file), join(dir, 'relay.db'));
  }
  for (const { name } of manifest.records) symlinkSync(join(FIXTURES, 'records', name), join(home, 'projects', name, 'records'));
  for (const file of SETTINGS_FILES) symlinkSync(join(FIXTURES, 'settings', file), join(home, file));
  return home;
}

/** Each fixture store and settings file with the SHA-256 of its bytes. */
function fingerprint(manifest: Manifest): Record<string, string> {
  const files = [...manifest.stores.map((store) => store.file), ...SETTINGS_FILES.map((file) => join('settings', file)),
    ...manifest.records.flatMap((record) => record.files)];
  return Object.fromEntries(files.map((file) => [file, createHash('sha256').update(readFileSync(join(FIXTURES, file))).digest('hex')]));
}

/** What a v2 project store holds of the four counts that must carry over exactly. */
function sourceCounts(store: string): Record<string, unknown> {
  const db = new DatabaseSync(store, { readOnly: true });
  try {
    return { ...db.prepare(`SELECT (SELECT count(*) FROM plan_milestones) AS milestones, (SELECT count(*) FROM plan_slices) AS slices,
      (SELECT count(*) FROM releases) AS releases, (SELECT count(*) FROM turns) AS turns`).get() };
  } finally {
    db.close();
  }
}

/** Every file of every migrated knowledge pack under `v3Home`, as `<project>/<pack>/<file>` → its text. */
function knowledgeFiles(v3Home: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const project of readdirSync(join(v3Home, 'projects'))) {
    const dir = join(v3Home, 'projects', project, 'knowledge');
    for (const pack of existsSync(dir) ? readdirSync(dir) : []) {
      for (const file of readdirSync(join(dir, pack))) files[`${project}/${pack}/${file}`] = readFileSync(join(dir, pack, file), 'utf8');
    }
  }
  return files;
}

/** The frontmatter keys of a `pack.md`, as v3 reads it (`title`, `paths`, `roles`, `everyone`, `verified`). */
const packHead = (text: string): string[] => (/^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '').split('\n').map((line) => line.split(':')[0] ?? '');

const pragmaRows = (path: string, pragma: string): unknown[] => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(`PRAGMA ${pragma}`).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
};

describe.skipIf(!existsSync(MANIFEST))('v2 → v3 migration of the real Relay and TikTok fixtures', () => {
  let manifest: Manifest;
  let root: string;
  let v2Home: string;
  let before: Record<string, string>;
  let first: MigrationReport;
  let second: MigrationReport;

  beforeAll(async () => {
    manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as Manifest;
    root = mkdtempSync(join(tmpdir(), 'relay-migrator-fixtures-'));
    v2Home = stageV2Home(root, manifest);
    before = fingerprint(manifest);
    // A month after the snapshot, so every worker run in it has aged past the 14-day retention window.
    const now = (): number => Date.parse(manifest.takenAt) + 30 * DAY_MS;
    first = await migrateV2ToV3(v2Home, join(root, 'first'), now);
    second = await migrateV2ToV3(v2Home, join(root, 'second'), now);
  }, MIGRATION_MS);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('reads the fixtures without writing them and leaves every migrated store whole', () => {
    expect(fingerprint(manifest)).toEqual(before);
    const stores = [join(root, 'first', 'global.db'), ...first.projects.map((project) => join(root, 'first', 'projects', project.id, 'project.db'))];
    expect(stores).toHaveLength(manifest.stores.length);
    for (const store of stores) {
      expect(pragmaRows(store, 'integrity_check')).toEqual([{ integrity_check: 'ok' }]);
      expect(pragmaRows(store, 'foreign_key_check')).toEqual([]);
    }
  });

  it('gives every migrated milestone and slice a canonical id, keeping each milestone\'s v2 code', () => {
    for (const project of first.projects) {
      const db = new DatabaseSync(join(root, 'first', 'projects', project.id, 'project.db'), { readOnly: true });
      try {
        const ids = db.prepare(`SELECT 'milestone' AS kind, id, code FROM milestones UNION ALL SELECT 'slice', id, NULL FROM slices`).all() as
          { kind: 'milestone' | 'slice'; id: string; code: string | null }[];
        expect(ids.filter((row) => !isId(row.kind, row.id) || (row.kind === 'milestone' && !row.code))).toEqual([]);
      } finally {
        db.close();
      }
    }
  });

  it('carries milestone, slice, release and turn counts exactly, shrinks each store, and re-runs identically', () => {
    expect(first.projects.length).toBeGreaterThan(0);
    for (const project of first.projects) {
      const { milestones, slices, releases, turns } = project.counts;
      expect({ milestones, slices, releases, turns }).toEqual(sourceCounts(join(v2Home, 'projects', project.id, 'relay.db')));
      expect(project.pruned.items).toBeGreaterThan(0);
      expect(project.sizes.dbBytes).toBeLessThan(project.sizes.v2Bytes / 2);
    }
    expect(second).toEqual(first);
  });

  it('migrates every Relay and TikTok knowledge area into a v3 pack, the same way each time', () => {
    const files = knowledgeFiles(join(root, 'first'));
    for (const record of manifest.records) {
      const areas = new Set(record.files.filter((file) => file.includes('/knowledge/')).map((file) => file.split('/')[3]));
      expect(first.projects.find((project) => project.id === record.name)?.counts.knowledgePacks).toBe(areas.size);
      for (const area of areas) {
        const pack = files[`${record.name}/${area}/pack.md`] ?? '';
        expect(packHead(pack).filter((key) => !['title', 'paths', 'roles', 'everyone', 'verified'].includes(key))).toEqual([]);
        expect(pack).toMatch(/\n(paths|roles|everyone): /);
        expect(pack).not.toContain('<!-- Contents below');
      }
    }
    expect(files['a5b84980d27e/v3-architecture/pack.md']).toMatch(/^---\ntitle: v3-architecture\npaths: \[relay-v3\]\neveryone: true\n---\n# v3-architecture\n/);
    expect(files['a5b84980d27e/v3-architecture/architecture.md']).toBe(readFileSync(join(FIXTURES, 'records', 'a5b84980d27e', 'knowledge', 'v3-architecture', 'architecture.md'), 'utf8'));
    expect(knowledgeFiles(join(root, 'second'))).toEqual(files);
  });
});

