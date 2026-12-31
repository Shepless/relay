import { OwnersStore } from '@relay-v3/storage';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { commit, tempRepo } from '../git/fixture';
import { testProject } from '../pipeline/fixture';
import { OwnerService } from './owners';

test('owners-lookup-service seeds pinned per-rule counts and previews newly exposed uses before a path swap', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const db = testProject();
  onTestFinished(() => db.db.close());
  const store = new OwnersStore(db);
  const service = new OwnerService({ repoDir: repo, mainBranch: 'main' }, store);
  const row = { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open(', 'close('], pureRoots: [] };
  const empty = commit(repo, { 'shared.txt': '', '.gitignore': 'ignored' });
  await expect(service.saveApproved({ base: empty, expectedRev: 0, rows: [row] })).rejects.toThrow(/committed code/);
  symlinkSync('io', join(repo, 'link'));
  const base = commit(repo, { 'io/run': 'open(); open()', 'io2/run': 'open(); open() // close()', binary: 'close()\0' });
  writeFileSync(join(repo, 'io2/run'), 'close()');
  const second = { ...row, id: 'other', job: 'Other', paths: ['io2/run'], protectedPatterns: ['open('] };
  const bad = { base, expectedRev: 0, rows: [{ ...row, paths: ['io/', 'IO/', 'link/', 'io2/run/'] }] };
  expect((await service.preview(bad)).missing).toMatchObject([{ path: 'IO/' }, { path: 'link/' }, { path: 'io2/run/' }]);
  await expect(service.saveApproved(bad)).rejects.toThrow(/path/);
  const saved = await service.saveApproved({ base, expectedRev: 0, rows: [row, second] });
  expect(saved.rows.map(item => item.counts)).toEqual([
    [{ pattern: 'open(', current: 2, ceiling: 2 }, { pattern: 'close(', current: 0, ceiling: 0 }],
    [{ pattern: 'open(', current: 2, ceiling: 2 }],
  ]);
  const swap = { base, expectedRev: 1, rows: [{ ...row, paths: ['io2/'] }] };
  const preview = await service.preview(swap, { limit: 1 });
  expect(preview.impacted).toMatchObject({ total: 2, sites: [{ id: 'io', path: 'io/run', column: 1 }] });
  expect((await service.preview(swap, { cursor: preview.impacted.nextCursor! })).impacted.sites)
    .toEqual([{ id: 'io', path: 'io/run', line: 1, column: 9, pattern: 'open(' }]);
  commit(repo, { added: 'open()' });
  await expect(service.saveApproved(swap)).rejects.toThrow(/target changed/);
  expect(store.read()).toEqual(saved);
});
