import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { cleanupSessionFiles } from './session-cleanup';

const touch = (path: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{}');
  return path;
};

const withHome = (run: (home: string) => void): void => {
  const home = mkdtempSync(join(tmpdir(), 'cleanup-home-'));
  try {
    run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

test('claude: removes the transcript, and a worktree folder once empty; keeps other transcripts and non-worktree folders', () => withHome((home) => {
  const folder = join(home, '.claude', 'projects', '-repo-worktrees-s1');
  const mine = touch(join(folder, 't1.jsonl'));
  cleanupSessionFiles({ runner: 'claude', externalThreadId: 't1', cwd: '/repo/worktrees/s1' }, home);
  expect([existsSync(mine), existsSync(folder)]).toEqual([false, false]);

  const other = touch(join(folder, 't2.jsonl'));
  touch(join(folder, 't1.jsonl'));
  cleanupSessionFiles({ runner: 'claude', externalThreadId: 't1', cwd: '/repo/worktrees/s1' }, home);
  expect(existsSync(other)).toBe(true);

  const plain = join(home, '.claude', 'projects', '-repo');
  touch(join(plain, 't1.jsonl'));
  cleanupSessionFiles({ runner: 'claude', externalThreadId: 't1', cwd: '/repo' }, home);
  expect(existsSync(plain)).toBe(true);
}));

test('codex: removes only the rollout ending in the thread id', () => withHome((home) => {
  const mine = touch(join(home, '.codex', 'sessions', '2026', '12', '28', 'rollout-2026-12-28T10-00-00-abc.jsonl'));
  const other = touch(join(home, '.codex', 'sessions', '2026', '12', '28', 'rollout-2026-12-28T10-00-00-xabc2.jsonl'));
  cleanupSessionFiles({ runner: 'codex', externalThreadId: 'abc', cwd: '/x' }, home);
  expect([existsSync(mine), existsSync(other)]).toEqual([false, true]);
}));

test('agy: removes the conversation database files and brain folder of the thread only', () => withHome((home) => {
  const root = join(home, '.gemini', 'antigravity-cli');
  const gone = [touch(join(root, 'conversations', 'c1.db')), touch(join(root, 'conversations', 'c1.db-wal')), touch(join(root, 'brain', 'c1', 'note.md'))];
  const kept = touch(join(root, 'conversations', 'c10.db'));
  cleanupSessionFiles({ runner: 'agy', externalThreadId: 'c1', cwd: '/x' }, home);
  expect(gone.map(existsSync)).toEqual([false, false, false]);
  expect(existsSync(kept)).toBe(true);
}));

test('missing folders, unknown runners and unsafe thread ids do nothing and never throw', () => withHome((home) => {
  const victim = touch(join(home, '.claude', 'projects', '-x', 'a.jsonl'));
  for (const runner of ['claude', 'codex', 'agy', 'other']) cleanupSessionFiles({ runner, externalThreadId: 'nope', cwd: '/x' }, home);
  cleanupSessionFiles({ runner: 'claude', externalThreadId: '../-x/a', cwd: '/x' }, home);
  expect(existsSync(victim)).toBe(true);
}));
