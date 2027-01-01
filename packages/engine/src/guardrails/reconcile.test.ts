import { OwnersStore } from '@relay-v3/storage';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { commit, sh, tempRepo } from '../git/fixture';
import { testProject } from '../pipeline/fixture';
import { reconcileOwners } from './reconcile';

const owner = { id: 'io', job: 'Storage', paths: ['db/'], protectedPatterns: ['open('], pureRoots: [] };
const observed = (count: number) => new Map([[owner.id, new Map([['open(', count]])]]);

function setup() {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const conn = testProject();
  onTestFinished(() => conn.db.close());
  const store = new OwnersStore(conn);
  const project = { repoDir: repo, mainBranch: 'main' };
  const base = commit(repo, { 'db/io': 'open()', 'db2/use': 'open(); open()' });
  const initial = store.saveApproved(0, base, [owner], observed(2));
  const reconcile = (scan: Parameters<typeof reconcileOwners>[2] = async () => { throw new Error('Unexpected rescan'); }) =>
    reconcileOwners(store, project, scan, new AbortController().signal);
  return { repo, conn, store, initial, reconcile };
}

test('debt-reconcile follows only the target and resumes at the last atomic low after an interrupted catch-up', async () => {
  const { repo, conn, store, initial, reconcile } = setup();
  sh(repo, 'checkout', '-qb', 'unmerged');
  const draft = commit(repo, { 'db2/use': '' });
  expect((await reconcile()).snapshot).toEqual(initial);
  sh(repo, 'checkout', '-q', 'main');
  const first = commit(repo, { 'db2/use': 'open()', 'db/io': 'open(); open()' });
  // A merge whose second parent was clean never lowered the target to zero.
  let parent = sh(repo, 'commit-tree', 'HEAD^{tree}', '-p', first, '-p', draft, '-m', 'merge');
  for (let i = 0; i < 14; i++) parent = sh(repo, 'commit-tree', 'HEAD^{tree}', '-p', parent, '-m', 'unchanged');
  sh(repo, 'update-ref', 'refs/heads/main', parent, first);
  commit(repo, { 'db2/use': '// open()' });
  const tip = commit(repo, { 'db2/use': 'open(); open(); open()' });

  const batch = await reconcile();
  expect(batch).toMatchObject({ pending: true,
    snapshot: { base: parent, rows: [{ counts: [{ current: 1, ceiling: 1 }] }] } });
  conn.db.exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF owners_base ON project_settings
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  await expect(reconcile()).rejects.toThrow('interrupted');
  expect(store.read()).toEqual(batch.snapshot);
  conn.db.exec('DROP TRIGGER interrupt');
  const recovered = await reconcile();
  expect(recovered).toMatchObject({ pending: false, gap: null,
    snapshot: { base: tip, rev: initial.rev, rows: [{ counts: [{ current: 3, ceiling: 0 }] }] } });
  expect(await reconcile()).toEqual(recovered);

  const lastVerified = commit(repo, { 'db2/use': 'open()' });
  symlinkSync(join(repo, 'shared.txt'), join(repo, 'absolute'));
  const external = commit(repo, { 'db2/use': 'open(); open()' });
  expect(await reconcile(async () => observed(2))).toMatchObject({
    pending: false, gap: { from: lastVerified, to: external },
    snapshot: { base: external, rows: [{ counts: [{ current: 2, ceiling: 0 }] }] },
  });
  expect((await reconcile()).gap).toBeNull();
});

test('adding and removing calls in tests, fixtures and reserved paths leaves outside counts at zero', async () => {
  const { repo, store, initial, reconcile } = setup();
  const paths = ['src/io.test.ts', 'fixtures/io.ts', '.relay/io.ts'];
  const files = (text: string) => Object.fromEntries(paths.map(path => [path, text]));
  const base = commit(repo, { 'db2/use': '', ...files('open()') });
  store.advance(initial.rev, initial.base!, base, observed(0));
  for (const text of ['', 'open()']) {
    const tip = commit(repo, files(text));
    expect((await reconcile()).snapshot).toMatchObject({
      base: tip, rows: [{ counts: [{ current: 0, ceiling: 0 }] }],
    });
  }
});

test('owner counts stay exact when one landing spans several chunks and holds a large asset', async () => {
  const { repo, reconcile } = setup();
  const filler = 'value();\n'.repeat(200_000);
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`src/${i}.ts`, `// ${i}\n${filler}`]));
  const tip = commit(repo, { ...files, 'asset.bin': '\0'.repeat(3 * 1024 * 1024), 'db2/use': 'open()' });
  expect(await reconcile()).toMatchObject({
    gap: null, snapshot: { base: tip, rows: [{ counts: [{ current: 1, ceiling: 1 }] }] },
  });
});

test('a lost cursor requires a pinned rescan, rejects concurrent edits and reports the gap without raising lows', async () => {
  const { repo, store, initial, reconcile } = setup();
  const cleaned = commit(repo, { 'db2/use': '' });
  await reconcile();
  sh(repo, 'checkout', '-q', '--detach', initial.base!);
  sh(repo, 'branch', '-f', 'main', initial.base!);
  await expect(reconcile(async () => {
    store.saveApproved(initial.rev, cleaned, [{ ...owner, job: 'Files' }], observed(0));
    return observed(2);
  })).rejects.toThrow(/Owners changed/);
  expect(store.read().base).toBe(cleaned);
  const result = await reconcile(async (target, rows) => {
    expect(target).toBe(initial.base);
    expect(rows[0]?.job).toBe('Files');
    return observed(2);
  });
  expect(result).toMatchObject({ pending: false, gap: { from: cleaned, to: initial.base },
    snapshot: { base: initial.base, rows: [{ counts: [{ current: 2, ceiling: 0 }] }] } });
  expect((await reconcile()).gap).toBeNull();
});
