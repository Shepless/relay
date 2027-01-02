// Merge recoveries, on a real repository: where a rebased or failing build is repaired, and what a rollback keeps.
import type { SliceId } from '@relay-v3/contract';
import { writeSetup } from '@relay-v3/storage';
import { chmodSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { addOrigin, commit, read, sh, tempRepo, testWorktrees } from '../_helpers/git';
import { liveAdapters, type LiveDeps } from '../../src/pipeline/adapters';
import { addPlannedSlice, assembleEngine, seedProject, twoFamilyFlow, waitUntil, writeIn } from '../_helpers/assembled';
import { addSlice, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from '../_helpers/pipeline';
import { pendingResolution, prepareRebase, prepareResolution } from '../../src/pipeline/resolve-conflict';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  repo.cleanup();
});

/** Fails once main ships `api-<name>.txt` while the slice's `<name>.txt` still uses api v1. */
const CHECK = 'for f in heal stuck; do if [ -f api-$f.txt ] && [ -f $f.txt ] && ! grep -q v2 $f.txt; then echo "FAIL $f.txt: still on api v1"; exit 1; fi; done';

test('a rebased build a repair leaves unchanged holds at the merge with main untouched, and a retry re-tests it, repairs it and lands', async () => {
  const { root, repo: dir } = repo;
  const prompts: string[] = [];
  const engine = assembleEngine({
    root, repo: dir,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false } })],
    onTurn({ cwd, prompt }) {
      if (prompt.includes('where its tests now fail')) {
        // The first repair changes nothing.
        if (prompts.push(prompt) > 1) writeIn(cwd, 'stuck.txt', 'api v2\n');
        return;
      }
      // The build would pass on its own; main then moves to api v2 under it.
      writeIn(cwd, 'stuck.txt', 'api v1\n');
      commit(dir, { 'api-stuck.txt': 'v2\n' }, 'main moves to api v2');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, CHECK);
  const steps = (): unknown[] => engine.conn.prepare(`SELECT d.step_name AS step, d.failure_kind AS kind FROM step_dispatches AS d
    JOIN runs AS r ON r.id = d.run_id WHERE r.slice_id = 's-stuck' ORDER BY d.rowid`).all();
  const rollbackRefs = (): string => sh(dir, 'for-each-ref', 'refs/relay/');

  addPlannedSlice(engine.conn, 's-stuck', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-stuck' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-stuck').hold !== null);
  expect(sliceRow(engine.conn, 's-stuck')).toMatchObject({ state: 'active', step: 'merge', hold: { code: 'merge_failed' } });
  const held = [{ step: 'build', kind: null }, { step: 'merge', kind: 'tests_failed' }, { step: 'post_rebase_repair', kind: 'empty_build' }];
  expect(steps()).toEqual(held);
  expect(prompts[0]).toContain('FAIL stuck.txt: still on api v1');
  expect(runtimeRow(engine.conn, 's-stuck')).toMatchObject({ rebase_repairs: 1, merge_queue_seq: null });
  expect(read(dir, 'stuck.txt')).toBeNull();

  await engine.coordinator.handlers['pipeline.retry']({ target: 'slice', sliceId: 's-stuck' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-stuck').state === 'completed');
  expect(steps().slice(held.length)).toEqual([
    { step: 'merge', kind: 'tests_failed' }, { step: 'post_rebase_repair', kind: null }, { step: 'merge', kind: null },
  ]);
  expect([read(dir, 'stuck.txt'), read(dir, 'api-stuck.txt')]).toEqual(['api v2\n', 'v2\n']);
  expect(rollbackRefs()).toBe('');
}, 30_000);

test('a build failing its check at the merge on an unmoved main is repaired in place, never rebased, and lands on the next merge', async () => {
  const { root, repo: dir } = repo;
  const repairs: string[] = [];
  let buildTip = '';
  const engine = assembleEngine({
    root, repo: dir,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false } })],
    onTurn({ cwd, prompt }) {
      if (prompt.includes('Slice s-fix') && read(cwd, 'fix.txt') === null) return writeIn(cwd, 'fix.txt', 'broken\n');
      repairs.push(prompt);
      // The repair runs on the build exactly as merged-and-checked: no rebase moved its tip.
      buildTip = sh(cwd, 'rev-parse', 'HEAD');
      writeIn(cwd, 'fix.txt', 'fixed\n');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, 'if ! grep -q fixed fix.txt; then echo "FAIL fix.txt: not fixed"; exit 1; fi');
  const main = sh(dir, 'rev-parse', 'main');

  addPlannedSlice(engine.conn, 's-fix', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-fix' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-fix').state === 'completed');
  const dispatches = engine.conn.prepare(`SELECT d.step_name AS step, d.failure_kind AS kind, json_extract(d.config_json, '$.mergeCheck.basis') AS basis
    FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE r.slice_id = 's-fix' ORDER BY d.rowid`).all();
  expect(dispatches).toEqual([
    { step: 'build', kind: null, basis: null }, { step: 'merge', kind: 'tests_failed', basis: 'as_built' },
    { step: 'check_repair', kind: null, basis: null }, { step: 'merge', kind: null, basis: 'as_built' },
  ]);
  expect(repairs).toHaveLength(1);
  expect(repairs[0]).toContain('FAIL fix.txt: not fixed');
  expect(repairs[0]).not.toMatch(/replayed onto|rebased/i);
  // The repair started from the build's own commit on the unmoved main, with no rollback refs saved for a replay.
  expect(sh(dir, 'merge-base', buildTip, main)).toBe(main);
  expect(sh(dir, 'rev-list', '--count', `${main}..${buildTip}`)).toBe('1');
  expect(sh(dir, 'for-each-ref', 'refs/relay/')).toBe('');
  expect(read(dir, 'fix.txt')).toBe('fixed\n');
  expect(runtimeRow(engine.conn, 's-fix')).toMatchObject({ check_repairs: 1, rebase_repairs: 0 });
}, 30_000);

test('under milestone_branch delivery, a conflict is resolved on the milestone branch, not main', async () => {
  const { root, repo: dir } = repo;
  let milestoneDir = '';
  const recoveries: string[] = [];
  const engine = assembleEngine({
    root, repo: dir,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false } })],
    onTurn({ cwd, prompt }) {
      if (read(cwd, 'shared.txt')?.includes('<<<<<<<')) {
        recoveries.push(prompt);
        return writeIn(cwd, 'shared.txt', 'one\nBOTH\nthree\n');
      }
      // A sibling lands on the milestone branch while this slice builds; main never moves.
      // Milestone m1 ('Delivery', no code) gets a human-friendly branch on first use.
      milestoneDir = String((engine.conn.prepare("SELECT path FROM worktrees WHERE branch = 'milestone-m1/delivery'").get() as { path: string }).path);
      writeIn(cwd, 'shared.txt', 'one\nSLICE\nthree\n');
      commit(milestoneDir, { 'shared.txt': 'one\nSIBLING\nthree\n' }, 'sibling edits shared');
    },
  });
  cleanups.push(() => engine.close());
  // Each setup logs the shared line its tree holds; each check copies that log, so it shows what had run by then.
  const setups = join(root, 'setups');
  seedProject(engine.conn, `cp '${setups}' '${setups}.at-check'`);
  engine.conn.transaction(() => writeSetup(engine.conn, { workspaceCommand: `sed -n 2p shared.txt >> '${setups}' 2>/dev/null; true` }));
  engine.conn.db.exec("UPDATE project_settings SET delivery_mode = 'milestone_branch' WHERE id = 1");
  const main = sh(dir, 'rev-parse', 'main');
  addPlannedSlice(engine.conn, 's-clash', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-clash' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-clash').state === 'completed');
  expect(engine.conn.prepare(`SELECT d.step_name AS step FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id
    WHERE r.slice_id = 's-clash' ORDER BY d.rowid`).all().map((row) => row['step'])).toEqual(['build', 'merge', 'resolve_conflict', 'merge']);
  expect(read(milestoneDir, 'shared.txt')).toBe('one\nBOTH\nthree\n');
  // The replayed, resolved tree was set up once, before the merge checked it.
  expect(read(root, 'setups.at-check')!.split('\n').filter((line) => line === 'BOTH')).toEqual(['BOTH']);
  expect(engine.conn.prepare("SELECT last_error AS why FROM step_dispatches WHERE failure_kind = 'merge_conflict'").get())
    .toEqual({ why: expect.stringContaining('conflicts with milestone-m1/delivery') });
  expect(sh(dir, 'rev-parse', 'main')).toBe(main);
  // The Coder is told the other side is its milestone branch's, never main's.
  expect(recoveries).toEqual([expect.stringMatching(/replayed onto the latest milestone branch, and it conflicts there.*keeping both that branch's changes/)]);
  expect(recoveries.join('\n')).not.toMatch(/latest main|main's changes/);
}, 30_000);

test('under pull_request delivery, a rebase repair replays onto origin\'s main when the local main is behind it', async () => {
  const { root, repo: dir } = repo;
  // Someone else's work reaches origin's main only, through another clone: the local main never moves.
  const origin = addOrigin(root, dir);
  const other = `${root}/other`;
  sh(root, 'clone', '--quiet', origin, other);
  sh(other, 'config', 'user.name', 'Someone Else');
  sh(other, 'config', 'user.email', 'else@test.invalid');
  const engine = assembleEngine({
    root, repo: dir,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false } })],
    onTurn({ cwd, prompt }) {
      if (prompt.includes('where its tests now fail')) return writeIn(cwd, 'heal.txt', 'api v2\n');
      writeIn(cwd, 'heal.txt', 'api v1\n');
      commit(other, { 'api-heal.txt': 'v2\n' }, 'theirs');
      sh(other, 'push', '--quiet', 'origin', 'main');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, CHECK);
  engine.conn.db.exec("UPDATE project_settings SET delivery_mode = 'pull_request' WHERE id = 1");
  const main = sh(dir, 'rev-parse', 'main');
  // A stand-in `gh`: the bare origin is not on GitHub, and the real one must never run from a test.
  writeIn(root, 'bin/gh', '#!/bin/sh\ncase "$2" in list) echo "[]";; create) echo https://github.com/o/r/pull/1;; esac\n');
  chmodSync(`${root}/bin/gh`, 0o755);
  vi.stubEnv('PATH', `${root}/bin${delimiter}${process.env.PATH}`);
  const run = async (id: string): Promise<unknown[]> => {
    addPlannedSlice(engine.conn, id, 'feature');
    await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: id as SliceId });
    await waitUntil(() => sliceRow(engine.conn, id).state === 'completed');
    return engine.conn.prepare(`SELECT d.step_name FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id
      WHERE r.slice_id = ? ORDER BY d.rowid`).all(id).map((row) => (row as { step_name: string }).step_name);
  };
  // The pull request's branch is the build's own human-friendly one, never a `-2` copy of it.
  const pushed = (id: string, file: string): string => {
    expect(engine.conn.prepare('SELECT delivery_branch AS branch FROM slices WHERE id = ?').get(id)).toEqual({ branch: `quick/slice-${id}` });
    return sh(origin, 'show', `quick/slice-${id}:${file}`);
  };

  expect(await run('s-heal')).toEqual(['build', 'merge', 'post_rebase_repair', 'merge']);
  expect([pushed('s-heal', 'heal.txt'), pushed('s-heal', 'api-heal.txt')]).toEqual(['api v2', 'v2']);
  // Local main stays behind what was pushed during the build, and never takes the slice's own commits.
  expect(sh(dir, 'rev-parse', 'main')).toBe(main);
}, 30_000);

test('prepareRebase recovers from a crash before commit via rollback, while preserving committed edits across normal attempts', async () => {
  const conn = testProject();
  addSlice(conn, 's-crash');
  testRunner(conn, scriptedAdapters().adapters, testClock()).start('s-crash', workflow('feature'));
  const runId = String(runtimeRow(conn, 's-crash').run_id);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const build = await worktrees.createBuild(runId, 'relay/s-crash');
  commit(build.path, { 'shared.txt': 'one\nSLICE\nthree\n', 'slice.txt': 'v1\n' }, 'slice build');
  // Main conflicts on shared.txt, so prepareRebase leaves uncommitted conflicts and refs/heads/relay/s-crash at main.
  commit(repo.repo, { 'shared.txt': 'one\nMAIN\nthree\n' }, 'main edits shared');
  const signal = new AbortController().signal;

  const first = await prepareRebase(worktrees, build, 'slice build', signal);
  expect(first.conflicted).toEqual(['shared.txt']);
  expect(await pendingResolution(worktrees, runId)).toBe(true);

  // Crash before finishResolution commits: on restart prepareRebase rolls back to the saved pre-resolve tip and replays
  // cleanly instead of dropping the uncommitted cherry-pick and failing with an empty diff.
  const recovered = await prepareRebase(worktrees, worktrees.buildFor(runId)!, 'slice build', signal);
  expect(recovered.conflicted).toEqual(['shared.txt']);
  expect(read(recovered.build.path, 'slice.txt')).toBe('v1\n');

  // Normal attempt: resolve and commit edits on the rebased branch, then main moves cleanly; the next prepareRebase
  // keeps those committed edits instead of rolling back to pre-resolve.
  commit(recovered.build.path, { 'shared.txt': 'one\nMERGED\nthree\n', 'slice.txt': 'v2\n' }, 'attempt 1 edit');
  commit(repo.repo, { 'other.txt': 'from main\n' }, 'main moves cleanly');
  const next = await prepareRebase(worktrees, worktrees.buildFor(runId)!, 'slice build', signal);
  expect(next.conflicted).toEqual([]);
  expect([read(next.build.path, 'shared.txt'), read(next.build.path, 'slice.txt'), read(next.build.path, 'other.txt')])
    .toEqual(['one\nMERGED\nthree\n', 'v2\n', 'from main\n']);
});

/** Slice `s1`'s run, its build worktree committed on `relay/s1`. */
async function builtRun() {
  const conn = testProject();
  addSlice(conn, 's1');
  testRunner(conn, scriptedAdapters().adapters, testClock()).start('s1', workflow('feature'));
  const runId = String(runtimeRow(conn, 's1').run_id);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const build = await worktrees.createBuild(runId, 'relay/s1');
  commit(build.path, { 'slice.txt': 'v1\n' }, 'slice build');
  return { conn, worktrees, build, runId };
}

test('a recovery whose rollback fails says the build was not restored', async () => {
  const { conn, worktrees, runId } = await builtRun();
  // Both the replay and the rollback re-record the worktree's base.
  worktrees.setBase = () => { throw new Error('disk full'); };
  const { steps } = liveAdapters({ conn, worktrees } as unknown as LiveDeps);
  const template = workflow('feature').steps[0]!;
  for (const name of ['resolve_conflict', 'post_rebase_repair']) {
    const result = await steps.agent.run({
      sliceId: 's1', runId, dispatchId: 'd1', step: { ...template, step_name: name }, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
      decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
    } as unknown as Parameters<typeof steps.agent.run>[0]);
    expect(result.summary).toContain('rollback failed, the build was not restored: disk full');
    expect(result.summary).not.toContain('rolled back');
  }
});

test('a resolution never discards uncommitted tracked changes to switch back to the build\'s branch', async () => {
  const { worktrees, build } = await builtRun();
  const signal = new AbortController().signal;
  sh(build.path, 'checkout', '--quiet', '--detach', 'HEAD~1');
  // Git cannot carry an edit of `slice.txt` onto a branch that has its own: the replay is refused and the edit stays.
  writeIn(build.path, 'slice.txt', 'uncommitted\n');
  sh(build.path, 'add', 'slice.txt');
  await expect(prepareResolution(worktrees, build, 'slice build', signal)).rejects.toThrow('left untouched');
  expect(read(build.path, 'slice.txt')).toBe('uncommitted\n');

  // On the branch itself, an uncommitted edit is committed into the build and replayed with it.
  sh(build.path, 'reset', '--quiet', '--hard');
  sh(build.path, 'checkout', '--quiet', 'relay/s1');
  writeIn(build.path, 'slice.txt', 'edited\n');
  commit(repo.repo, { 'other.txt': 'from main\n' }, 'main moves');
  const prepared = await prepareResolution(worktrees, build, 'slice build', signal);
  expect(read(prepared.build.path, 'slice.txt')).toBe('edited\n');
});

test('two slices editing one file both land through one conflict resolution, which forgets its rollback refs with no check step to do it', async () => {
  const { root, repo: dir } = repo;
  let built = 0;
  const engine = assembleEngine({
    root, repo: dir,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false } })],
    async onTurn({ cwd, prompt }) {
      if (prompt.includes('squashed and replayed onto the latest main')) return writeIn(cwd, 'shared.txt', 'left-one\nright-two\nthree\n');
      // Adjacent lines of one file git cannot merge; both builds start from the same main.
      writeIn(cwd, 'shared.txt', prompt.includes('Slice s-left') ? 'left-one\ntwo\nthree\n' : 'one\nright-two\nthree\n');
      built += 1;
      await waitUntil(() => built >= 2);
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn);
  for (const id of ['s-left', 's-right']) {
    addPlannedSlice(engine.conn, id, 'feature');
    await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: id as SliceId });
  }
  await waitUntil(() => ['s-left', 's-right'].every((id) => sliceRow(engine.conn, id).state === 'completed'), 30_000);

  expect(read(dir, 'shared.txt')).toBe('left-one\nright-two\nthree\n');
  expect(engine.conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_name = 'resolve_conflict'").get()).toEqual({ n: 1 });
  expect(sh(dir, 'for-each-ref', 'refs/relay/')).toBe('');
}, 60_000);
