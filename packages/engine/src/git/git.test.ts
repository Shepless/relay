import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { commit, read, sh, tempRepo } from './fixture';
import { backToBranch, currentBranch, gitTest, offlineGit, runGit } from './git';

test('backToBranch drops a conflicted rebase and leftovers, unless its signal is already aborted', async () => {
  const { repo, cleanup } = tempRepo();
  try {
    sh(repo, 'checkout', '--quiet', '-b', 'side');
    const tip = commit(repo, { 'shared.txt': 'mine\n' });
    sh(repo, 'checkout', '--quiet', 'main');
    commit(repo, { 'shared.txt': 'theirs\n' });
    sh(repo, 'checkout', '--quiet', 'side');
    expect(await gitTest(repo, ['rebase', '--quiet', 'main'])).toBe(false);
    writeFileSync(join(repo, 'left.txt'), 'left');

    await expect(backToBranch(repo, 'side', AbortSignal.abort())).rejects.toThrow('aborted');
    expect([await currentBranch(repo), existsSync(join(repo, 'left.txt'))]).toEqual([null, true]);

    await backToBranch(repo, 'side');
    expect([await currentBranch(repo), sh(repo, 'rev-parse', 'HEAD'), sh(repo, 'status', '--porcelain'), read(repo, 'left.txt')])
      .toEqual(['refs/heads/side', tip, '', null]);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(false);
  } finally {
    cleanup();
  }
});

test('a stopped git command rejects with the reason it was stopped for', async () => {
  const { repo, cleanup } = tempRepo();
  try {
    const reason = new Error('reaped');
    await expect(runGit(repo, ['status'], AbortSignal.abort(reason))).rejects.toBe(reason);
  } finally {
    cleanup();
  }
});

test('tempRepo copies are independent repositories that start from the same main commit and config', () => {
  const a = tempRepo();
  const b = tempRepo();
  try {
    const start = (dir: string) => [sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), sh(dir, 'rev-parse', 'HEAD'), sh(dir, 'config', 'user.email'), sh(dir, 'config', 'commit.gpgsign')];
    expect(start(a.repo)).toEqual(start(b.repo));
    expect(start(a.repo)[0]).toBe('main');
    const before = start(b.repo)[1];
    sh(a.repo, 'checkout', '--quiet', '-b', 'side');
    commit(a.repo, { 'only-a.txt': 'a' });
    expect([sh(b.repo, 'rev-parse', 'HEAD'), sh(b.repo, 'branch', '--list', 'side'), read(b.repo, 'only-a.txt')]).toEqual([before, '', null]);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test('offline listing ignores object replacements and preserves cancellation reasons', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const base = sh(repo, 'rev-parse', 'HEAD');
  const next = commit(repo, { extra: 'new' });
  sh(repo, 'replace', base, next);
  const args = ['ls-tree', '-z', '--name-only', base];
  expect(sh(repo, ...args)).toContain('extra');
  expect(await offlineGit.records(repo, args, AbortSignal.timeout(5000), 10)).toEqual(['shared.txt']);
  const reason = new Error('cancelled');
  await expect(offlineGit.records(repo, args, AbortSignal.abort(reason), 10)).rejects.toBe(reason);
});

test('a slow consumer of streamed git output is not mistaken for git going silent', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(() => {
    vi.useRealTimers();
    cleanup();
  });
  commit(repo, { 'big.bin': 'x'.repeat(4 * 1_048_576) });
  const oid = sh(repo, 'rev-parse', 'HEAD:big.bin');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let bytes = 0;
  for await (const chunk of offlineGit.objects(repo, `${oid}\n`, new AbortController().signal)) {
    if (bytes === 0) vi.advanceTimersByTime(120_000);
    bytes += chunk.length;
  }
  expect(bytes).toBeGreaterThan(4 * 1_048_576);
});
