import { spawn } from 'node:child_process';
import { renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { commit, guardInput, sh, tempRepo } from './fixture';

vi.mock('node:child_process', { spy: true });

test('reads pinned raw statuses, sizes and byte-framed blobs, preserving both sides of moves', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const name = '- :*\t雪\n ';
  const from = commit(repo, { old: 'moved', changed: 'file' });
  renameSync(join(repo, 'old'), join(repo, name));
  unlinkSync(join(repo, 'changed'));
  symlinkSync('./shared.txt', join(repo, 'changed'));
  const binary = Buffer.from([0, 255, 10, 0]);
  writeFileSync(join(repo, 'binary'), binary);
  const to = commit(repo, { 'shared.txt': 'after\n', empty: '' });
  writeFileSync(join(repo, 'shared.txt'), 'uncommitted');
  vi.mocked(spawn).mockClear();
  const input = await guardInput(repo, from, to);
  if (!input.complete) throw new Error(input.reason);
  expect(spawn).toHaveBeenCalledTimes(3);
  expect(input.changes.map(c => [c.path, c.status, c.before?.bytes, c.after?.bytes])).toEqual([
    [name, 'A', undefined, Buffer.from('moved')],
    ['binary', 'A', undefined, binary],
    ['changed', 'T', Buffer.from('file'), Buffer.from('./shared.txt')],
    ['empty', 'A', undefined, Buffer.alloc(0)],
    ['old', 'D', Buffer.from('moved'), undefined],
    ['shared.txt', 'M', Buffer.from('one\ntwo\nthree\n'), Buffer.from('after\n')],
  ]);
  expect(input.changes[2]?.after?.mode).toBe('120000');
});

test('refuses escaping links without passing a partial result', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const from = sh(repo, 'rev-parse', 'HEAD');
  const read = (to: string, base = from) => guardInput(repo, base, to);
  symlinkSync('../outside', join(repo, 'escape'));
  const escaped = commit(repo, { 'sub/file': '' });
  const unsafe = { complete: false, reason: expect.stringContaining('Unsafe') };
  expect(await read(escaped)).toMatchObject(unsafe);

  symlinkSync('escape/file', join(repo, 'alias'));
  const indirect = commit(repo, {});
  unlinkSync(join(repo, 'alias'));
  unlinkSync(join(repo, 'escape'));
  expect(await read(indirect, escaped)).toMatchObject(unsafe);

  symlinkSync('../shared.txt', join(repo, 'sub/link'));
  symlinkSync('sub/', join(repo, 'directory'));
  const fixed = commit(repo, {});
  expect(await read(fixed, escaped)).toMatchObject({ complete: true, changes: [
    { path: 'directory', status: 'A' },
    { path: 'escape', status: 'D' },
    { path: 'sub/link', status: 'A' },
  ] });
});

test('skips oversized binary and non-code files but refuses oversized source and links', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const from = sh(repo, 'rev-parse', 'HEAD');
  const text = 'x'.repeat(2 * 1024 * 1024 + 1);
  writeFileSync(join(repo, 'asset.bin'), Buffer.alloc(9 * 1024 * 1024));
  const names = ['mesh.obj', 'model.gltf', 'notebook.ipynb', 'package-lock.json', 'report.html', 'site.css'];
  const assets = commit(repo, Object.fromEntries(names.map(name => [name, text])));
  expect(await guardInput(repo, from, assets)).toMatchObject({ complete: true, changes: [
    { path: 'asset.bin', after: { bytes: null, skipped: true } },
    ...names.map(path => ({ path, after: { bytes: null, skipped: true } })),
  ] });

  for (const name of ['app.ts', 'tool.PY']) {
    const source = commit(repo, { [name]: text });
    expect(await guardInput(repo, assets, source))
      .toMatchObject({ complete: false, reason: expect.stringContaining(`"${name}" exceeds the check limit`) });
    // Removing an oversized source file needs no look at its contents.
    unlinkSync(join(repo, name));
    expect(await guardInput(repo, source, commit(repo, {}))).toMatchObject({ complete: true });
  }

  symlinkSync('../outside', join(repo, 'escape'));
  writeFileSync(join(repo, 'asset.bin'), Buffer.alloc(3 * 1024 * 1024));
  expect(await guardInput(repo, assets, commit(repo, {})))
    .toMatchObject({ complete: false, reason: expect.stringContaining('Unsafe') });
});

test('reaps a running Git child before reporting interruption or an incomplete deadline', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const from = sh(repo, 'rev-parse', 'HEAD');
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const deadline = new AbortController();
  const caller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  onTestFinished(() => timeout.mockRestore());
  for (const controller of [caller, deadline]) {
    const reason = new Error('interrupted');
    let closed = false;
    vi.mocked(spawn).mockImplementationOnce((...args) => {
      const child = real.spawn(...args);
      child.once('spawn', () => controller.abort(reason));
      child.once('close', () => { closed = true; });
      return child;
    });
    const run = guardInput(repo, from, from, controller === caller ? caller.signal : undefined);
    if (controller === caller) await expect(run).rejects.toBe(reason);
    else expect(await run).toEqual({ complete: false, reason: 'Git check timed out' });
    expect(closed).toBe(true);
  }
});
