import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { addSlice, testProject, workflow } from '../pipeline/fixture';
import { RuntimeStore } from '../pipeline/runtime';
import { commit, read, sh, tempRepo, testWorktrees } from './fixture';
import { LOOK_CAP, LookPool } from '../index';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

const liveLooks = (conn: ReturnType<typeof testProject>): unknown =>
  conn.prepare("SELECT count(*) AS n FROM worktrees WHERE kind = 'look' AND removed_at IS NULL").get();

test('look clones are capped at 4, an idle one is reset to main and lent again, and a caller past the cap waits its turn', async () => {
  const conn = testProject();
  const pool = new LookPool(testWorktrees(conn, repo.root, repo.repo));

  const lent = await Promise.all(Array.from({ length: LOOK_CAP }, () => pool.acquire()));
  expect(new Set(lent.map((clone) => clone.path)).size).toBe(LOOK_CAP);

  // A reader leaves a mess behind, then main moves on: the next borrower sees main as it is now, and nothing else.
  const [first, ...rest] = lent;
  writeFileSync(join(first!.path, 'shared.txt'), 'scribbled');
  writeFileSync(join(first!.path, 'leftover.txt'), 'junk');
  const head = commit(repo.repo, { 'new.txt': 'fresh' });
  let fifth: string | null = null;
  const waiting = pool.acquire().then((clone) => (fifth = clone.path));
  expect(fifth).toBeNull();
  expect(liveLooks(conn)).toEqual({ n: LOOK_CAP });
  pool.release(first!);
  await waiting;
  expect(fifth).toBe(first!.path);
  expect(sh(fifth!, 'rev-parse', 'HEAD')).toBe(head);
  expect([read(fifth!, 'shared.txt'), read(fifth!, 'leftover.txt'), read(fifth!, 'new.txt')]).toEqual(['one\ntwo\nthree\n', null, 'fresh']);

  // Released clones go idle and are reused: no new clone is ever made past the cap.
  for (const clone of [...rest, first!]) pool.release(clone);
  await Promise.all(Array.from({ length: LOOK_CAP }, () => pool.acquire().then((clone) => pool.release(clone))));
  expect(conn.prepare("SELECT count(*) AS n FROM worktrees WHERE kind = 'look'").get()).toEqual({ n: LOOK_CAP });

  expect(await pool.pruneIdle()).toBe(LOOK_CAP);
  expect(liveLooks(conn)).toEqual({ n: 0 });
  expect(lent.some((clone) => existsSync(clone.path))).toBe(false);
});

test('build worktrees are isolated, report their changes, and leave the worktrees table clean however they end', async () => {
  const conn = testProject();
  addSlice(conn, 's1');
  const runId = conn.transaction(() => new RuntimeStore(conn).openRun('s1', workflow('feature'), 1));
  const worktrees = testWorktrees(conn, repo.root, repo.repo);

  const build = await worktrees.createBuild(runId, 'relay/s1');
  expect(worktrees.buildFor(runId)).toMatchObject({ id: build.id, state: 'ready', branch: 'relay/s1' });
  // A branch that already exists is never taken over, nor deleted when the worktree cannot be made.
  await expect(worktrees.createBuild(runId, 'main')).rejects.toThrow('already exists');
  await expect(worktrees.createBuild(runId, 'relay/s1')).rejects.toThrow('already exists');
  expect(sh(repo.repo, 'branch', '--list')).toBe('* main\n+ relay/s1');
  commit(build.path, { 'a.txt': 'committed' });
  writeFileSync(join(build.path, 'shared.txt'), 'edited');
  writeFileSync(join(build.path, 'b.txt'), 'untracked');
  expect(await worktrees.changedFiles(build)).toEqual(['a.txt', 'b.txt', 'shared.txt']);
  expect(await worktrees.diff(build)).toContain('+edited');
  expect(read(repo.repo, 'a.txt')).toBeNull();

  await worktrees.resetTo(build);
  expect(await worktrees.changedFiles(build)).toEqual([]);

  // A crash between writing the row and git making the folder leaves a `creating` row; recovery removes it.
  worktrees.reserve({ kind: 'build', runId, branch: 'relay/half-made' }, build.baseCommit);
  await worktrees.recover();
  await worktrees.removeForRun(runId);
  expect(conn.prepare('SELECT state, removed_at IS NOT NULL AS removed FROM worktrees ORDER BY rowid').all())
    .toEqual(Array.from({ length: 4 }, () => ({ state: 'removed', removed: 1 })));
  expect(existsSync(build.path)).toBe(false);
  expect(sh(repo.repo, 'branch', '--list', 'relay/*')).toBe('');
  expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
});
