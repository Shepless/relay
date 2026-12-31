import { chmodSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { listTree, readBlobs } from './blobs';
import { commit, sh, tempRepo } from './fixture';

test('only regular files supply blobs, with byte framing across unusual names and binary content', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const name = 'a\tline\nß';
  writeFileSync(join(repo, name), 'π\0\n');
  chmodSync(join(repo, name), 0o755);
  symlinkSync(name, join(repo, 'link'));
  commit(repo, { empty: '' });
  sh(repo, 'update-index', '--add', '--cacheinfo', '160000', sh(repo, 'rev-parse', 'HEAD'), 'module');
  sh(repo, 'commit', '--quiet', '-m', 'add gitlink');
  const base = sh(repo, 'rev-parse', 'HEAD');
  const stop = AbortSignal.timeout(5000);
  const entries = await listTree(repo, base, stop, 10);
  expect(entries.map(entry => entry.mode)).toContain('160000');
  const files = entries.filter(entry => 'oid' in entry);
  expect(files.map(file => file.mode)).toEqual(['100755', '100644', '100644']);
  const seen = new Map<string, string>();
  await readBlobs(repo, files, stop, (path, bytes) => seen.set(path, bytes.toString()));
  expect([...seen]).toEqual([[name, 'π\0\n'], ['empty', ''], ['shared.txt', 'one\ntwo\nthree\n']]);
  await expect(readBlobs(repo, [{ ...files[0]!, size: 1 }], stop, () => {})).rejects.toThrow(/truncated/);
  const controller = new AbortController();
  await expect(readBlobs(repo, files, controller.signal, () => controller.abort())).rejects.toThrow(/abort/i);
});

test('rejects unsafe committed paths before sampling', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const base = commit(repo, { 'dir\\escape': 'ignored' });
  await expect(listTree(repo, base, AbortSignal.timeout(5000), 10)).rejects.toThrow(/Unsafe/);
});
