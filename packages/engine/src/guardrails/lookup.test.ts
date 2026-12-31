import { renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { commit, sh, tempRepo } from '../git/fixture';
import { lookupOwner } from './lookup';

test('owners-lookup-service pages one live job, binds cursors to content and refuses escaped workspace paths', async ({ onTestFinished }) => {
  const { repo, root, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const io = { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] };
  const list = { rev: 1, rows: [io, { ...io, id: 'other', job: 'Other', paths: ['other/', 'io/asset.bin'], protectedPatterns: ['send('] }] };
  const base = commit(repo, {
    'io/asset.bin': '\0'.repeat(3 * 1024 * 1024),
    'io2/client.test.ts': 'open()', 'fixtures/client.ts': 'open()',
    'io/run': 'open()', 'io2/client.ts': 'send()', removed: 'open()', '.gitignore': 'ignored\n',
  });
  unlinkSync(join(repo, 'removed'));
  writeFileSync(join(repo, 'ignored'), 'open()');
  writeFileSync(join(repo, 'staged'), 'open()');
  sh(repo, 'add', 'staged');
  writeFileSync(join(repo, 'io2/client.ts'), 'send()\nopen(); open()');
  writeFileSync(join(repo, 'new file'), 'open()');
  writeFileSync(join(repo, 'relay.config.js'), 'open()'.repeat(512 * 1024));
  const first = await lookupOwner(repo, list, 'io', { limit: 2 });
  expect(first).toMatchObject({ paths: ['io/'], total: 4, sites: [
    { path: 'io2/client.ts', pattern: 'open(', line: 2, column: 1 },
    { path: 'io2/client.ts', pattern: 'open(', line: 2, column: 9 },
  ] });
  const cursor = first.nextCursor!;
  expect(await lookupOwner(repo, list, 'io', { cursor })).toMatchObject({
    snapshot: first.snapshot, total: 4, sites: [{ path: 'new file' }, { path: 'staged' }], nextCursor: null,
  });
  expect(await lookupOwner(repo, list, 'io', { base })).toMatchObject({ total: 1, sites: [{ path: 'removed' }] });
  await expect(lookupOwner(repo, list, 'other', { cursor })).rejects.toThrow(/Stale/);
  writeFileSync(join(repo, 'new file'), 'open(1)');
  await expect(lookupOwner(repo, list, 'io', { cursor })).rejects.toThrow(/Stale/);
  renameSync(join(repo, 'io2'), join(root, 'outside'));
  symlinkSync(join(root, 'outside'), join(repo, 'io2'));
  await expect(lookupOwner(repo, list, 'io')).rejects.toThrow(/Unsafe/);
});

test('live lookup respects the global excludes file for untracked matches', async ({ onTestFinished }) => {
  const { repo, root, cleanup } = tempRepo();
  onTestFinished(cleanup);
  process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
  const excludes = join(root, 'custom ignores');
  writeFileSync(excludes, 'ignored.ts\n');
  sh(repo, 'config', '--global', 'core.excludesFile', excludes);
  writeFileSync(join(repo, 'ignored.ts'), 'open()');
  writeFileSync(join(repo, 'visible.ts'), 'open()');
  const io = { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] };
  expect(await lookupOwner(repo, { rev: 1, rows: [io] }, 'io')).toMatchObject({
    total: 1, sites: [{ path: 'visible.ts' }],
  });
});
