// M54 rebase self-healing (M54/05): on the assembled engine over a real temp git repository, a build whose tests pass on
// its own base but fail once the merge queue rebases it onto a moved main is repaired there (`post_rebase_repair`), never
// fast-forwarded untested, and either lands with its rollback refs cleared or holds cleanly at the merge for the owner,
// whose retry re-tests at the merge and repairs the rebased build again if it still fails.
import type { SliceId } from '@relay-v3/contract';
import { type openProjectDatabase, writeSetup } from '@relay-v3/storage';
import { chmodSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { addOrigin, commit, read, sh, tempRepo, testWorktrees } from '../git/fixture';
import { addPlannedSlice, assembleEngine, seedProject, twoFamilyFlow, waitUntil, writeIn } from './assembled.fixture';
import { addSlice, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from './fixture';
import { liveAdapters, type LiveDeps } from './adapters';
import { pendingResolution, prepareRebase, prepareResolution } from './resolve-conflict';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Fails once main ships `api-<name>.txt` while the slice's `<name>.txt` still uses api v1. */
const CHECK = 'for f in heal stuck; do if [ -f api-$f.txt ] && [ -f $f.txt ] && ! grep -q v2 $f.txt; then echo "FAIL $f.txt: still on api v1"; exit 1; fi; done';

test('a rebased build failing its tests is repaired and lands; one its repairs cannot fix holds at the merge, and a retry re-tests it, repairs it again and lands', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const prompts: string[] = [];
  let stuckAttempts = 0;
  const engine = assembleEngine({
    root, repo,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false } })],
    onTurn({ cwd, prompt }) {
      const name = prompt.includes('Slice s-heal') ? 'heal' : 'stuck';
      if (prompt.includes('where its tests now fail')) {
        prompts.push(prompt);
        if (name === 'heal') return writeIn(cwd, 'heal.txt', 'api v2\n');
        stuckAttempts++;
        if (stuckAttempts === 4) writeIn(cwd, 'stuck.txt', read(cwd, 'stuck.txt')!.replace('v1', 'v2'));
        else if (stuckAttempts > 1) writeIn(cwd, 'stuck.txt', `api v1, attempt ${stuckAttempts}\n`);
        return;
      }
      // The build would pass on its own; main then moves to api v2 under it.
      writeIn(cwd, `${name}.txt`, 'api v1\n');
      commit(repo, { [`api-${name}.txt`]: 'v2\n' }, `main moves to api v2 for ${name}`);
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, CHECK);
  const steps = (sliceId: string): unknown[] => engine.conn.prepare(`SELECT d.step_name AS step, d.failure_kind AS kind FROM step_dispatches AS d
    JOIN runs AS r ON r.id = d.run_id WHERE r.slice_id = ? ORDER BY d.rowid`).all(sliceId);
  const rollbackRefs = (): string => sh(repo, 'for-each-ref', 'refs/relay/');

  // (i) Post-rebase tests_failed -> post_rebase_repair on the rebased build (told the failing output) -> merge re-checks and lands.
  addPlannedSlice(engine.conn, 's-heal', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-heal' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-heal').state === 'completed');
  expect(steps('s-heal')).toEqual([
    { step: 'build', kind: null }, { step: 'merge', kind: 'tests_failed' },
    { step: 'post_rebase_repair', kind: null }, { step: 'merge', kind: null },
  ]);
  expect(prompts[0]).toContain('FAIL heal.txt: still on api v1');
  expect([read(repo, 'heal.txt'), read(repo, 'api-heal.txt')]).toEqual(['api v2\n', 'v2\n']);
  expect(rollbackRefs()).toBe('');

  // (ii) One repair that changes nothing holds at once with nothing to re-test, then a clean merge_failed hold at the merge, main untouched by the slice.
  addPlannedSlice(engine.conn, 's-stuck', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-stuck' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-stuck').hold !== null);
  expect(sliceRow(engine.conn, 's-stuck')).toMatchObject({ state: 'active', step: 'merge', hold: { code: 'merge_failed' } });
  expect(steps('s-stuck')).toEqual([
    { step: 'build', kind: null }, { step: 'merge', kind: 'tests_failed' },
    { step: 'post_rebase_repair', kind: 'empty_build' },
  ]);
  expect(runtimeRow(engine.conn, 's-stuck')).toMatchObject({ rebase_repairs: 1, merge_queue_seq: null });
  expect(read(repo, 'stuck.txt')).toBeNull();

  // The empty repair still gets a fresh check. Two substantive repairs then exhaust the rebased lane.
  const retry = async () => {
    const settled = new Promise<void>((resolve) => {
      const stop = (engine.conn as ReturnType<typeof openProjectDatabase>).onChange(({ table }) => {
        if (table !== 'slices') return;
        const row = sliceRow(engine.conn, 's-stuck');
        if (!row.hold && row.state !== 'completed') return;
        stop();
        resolve();
      });
    });
    await engine.coordinator.handlers['pipeline.retry']({ target: 'slice', sliceId: 's-stuck' as SliceId });
    await settled;
  };
  await retry();
  expect(sliceRow(engine.conn, 's-stuck')).toMatchObject({
    step: 'merge', hold: { code: 'escalation_exhausted', detail: { repeatedClass: { lane: 'check' } } },
  });
  const held = steps('s-stuck').length;
  await retry();
  expect(steps('s-stuck').slice(held)).toEqual([
    { step: 'merge', kind: 'tests_failed' }, { step: 'post_rebase_repair', kind: null }, { step: 'merge', kind: null },
  ]);
  expect([read(repo, 'stuck.txt'), read(repo, 'api-stuck.txt')]).toEqual(['api v2, attempt 3\n', 'v2\n']);
  expect(rollbackRefs()).toBe('');
}, 30_000);

test('a build failing its check at the merge on an unmoved main is repaired in place, never rebased, and lands on the next merge', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const repairs: string[] = [];
  let buildTip = '';
  const engine = assembleEngine({
    root, repo,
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
  const main = sh(repo, 'rev-parse', 'main');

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
  expect(sh(repo, 'merge-base', buildTip, main)).toBe(main);
  expect(sh(repo, 'rev-list', '--count', `${main}..${buildTip}`)).toBe('1');
  expect(sh(repo, 'for-each-ref', 'refs/relay/')).toBe('');
  expect(read(repo, 'fix.txt')).toBe('fixed\n');
  expect(runtimeRow(engine.conn, 's-fix')).toMatchObject({ check_repairs: 1, rebase_repairs: 0 });
}, 30_000);

test('under milestone_branch delivery, conflict resolution and rebase repair replay onto the milestone branch, not main', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  let milestoneDir = '';
  const recoveries: string[] = [];
  const engine = assembleEngine({
    root, repo,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false } })],
    onTurn({ cwd, prompt }) {
      const conflicts = read(cwd, 'shared.txt')?.includes('<<<<<<<');
      if (conflicts || prompt.includes('where its tests now fail')) recoveries.push(prompt);
      if (prompt.includes('where its tests now fail')) return writeIn(cwd, 'heal.txt', 'api v2\n');
      if (conflicts) return writeIn(cwd, 'shared.txt', 'one\nBOTH\nthree\n');
      // A sibling lands on the milestone branch while this slice builds; main never moves.
      // Milestone m1 ('Delivery', no code) gets a human-friendly branch on first use.
      milestoneDir = String((engine.conn.prepare("SELECT path FROM worktrees WHERE branch = 'milestone-m1/delivery'").get() as { path: string }).path);
      if (prompt.includes('Slice s-clash')) {
        writeIn(cwd, 'shared.txt', 'one\nSLICE\nthree\n');
        commit(milestoneDir, { 'shared.txt': 'one\nSIBLING\nthree\n' }, 'sibling edits shared');
      } else {
        writeIn(cwd, 'heal.txt', 'api v1\n');
        commit(milestoneDir, { 'api-heal.txt': 'v2\n' }, 'sibling moves to api v2');
      }
    },
  });
  cleanups.push(() => engine.close());
  // Each setup logs the shared line its tree holds; each check copies that log, so it shows what had run by then.
  const setups = join(root, 'setups');
  seedProject(engine.conn, `${CHECK}; cp '${setups}' '${setups}.at-check'`);
  engine.conn.transaction(() => writeSetup(engine.conn, { workspaceCommand: `sed -n 2p shared.txt >> '${setups}' 2>/dev/null; true` }));
  engine.conn.db.exec("UPDATE project_settings SET delivery_mode = 'milestone_branch' WHERE id = 1");
  const main = sh(repo, 'rev-parse', 'main');
  const run = async (id: string): Promise<unknown[]> => {
    addPlannedSlice(engine.conn, id, 'feature');
    await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: id as SliceId });
    await waitUntil(() => sliceRow(engine.conn, id).state === 'completed');
    return engine.conn.prepare(`SELECT d.step_name FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id
      WHERE r.slice_id = ? ORDER BY d.rowid`).all(id).map((row) => (row as { step_name: string }).step_name);
  };

  expect(await run('s-clash')).toEqual(['build', 'merge', 'resolve_conflict', 'merge']);
  expect(read(milestoneDir, 'shared.txt')).toBe('one\nBOTH\nthree\n');
  // The replayed, resolved tree was set up once, before the merge checked it.
  expect(read(root, 'setups.at-check')!.split('\n').filter((line) => line === 'BOTH')).toEqual(['BOTH']);
  expect(engine.conn.prepare("SELECT last_error AS why FROM step_dispatches WHERE failure_kind = 'merge_conflict'").get())
    .toEqual({ why: expect.stringContaining('conflicts with milestone-m1/delivery at') });
  expect(await run('s-heal')).toEqual(['build', 'merge', 'post_rebase_repair', 'merge']);
  expect([read(milestoneDir, 'heal.txt'), read(milestoneDir, 'api-heal.txt')]).toEqual(['api v2\n', 'v2\n']);
  expect(sh(repo, 'rev-parse', 'main')).toBe(main);
  // Each Coder is told the other side is its milestone branch's, never main's.
  expect(recoveries).toEqual([
    expect.stringMatching(/replayed onto the latest milestone branch, and it conflicts there.*keeping both that branch's changes/),
    expect.stringContaining('replayed onto the latest milestone branch, where its tests now fail'),
  ]);
  expect(recoveries.join('\n')).not.toMatch(/latest main|main's changes/);
}, 30_000);

test('under pull_request delivery, conflict resolution and rebase repair replay onto origin\'s main when the local main is behind it', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  // Someone else's work reaches origin's main only, through another clone: the local main never moves.
  const origin = addOrigin(root, repo);
  const other = `${root}/other`;
  sh(root, 'clone', '--quiet', origin, other);
  sh(other, 'config', 'user.name', 'Someone Else');
  sh(other, 'config', 'user.email', 'else@test.invalid');
  const theirs = (files: Record<string, string>): void => {
    commit(other, files, 'theirs');
    sh(other, 'push', '--quiet', 'origin', 'main');
  };
  const engine = assembleEngine({
    root, repo,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false } })],
    onTurn({ cwd, prompt }) {
      if (prompt.includes('where its tests now fail')) return writeIn(cwd, 'heal.txt', 'api v2\n');
      if (read(cwd, 'shared.txt')?.includes('<<<<<<<')) return writeIn(cwd, 'shared.txt', 'one\nBOTH\nthree\n');
      if (prompt.includes('Slice s-clash')) {
        writeIn(cwd, 'shared.txt', 'one\nSLICE\nthree\n');
        theirs({ 'shared.txt': 'one\nTHEIRS\nthree\n' });
      } else {
        writeIn(cwd, 'heal.txt', 'api v1\n');
        theirs({ 'api-heal.txt': 'v2\n' });
      }
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, CHECK);
  engine.conn.db.exec("UPDATE project_settings SET delivery_mode = 'pull_request' WHERE id = 1");
  const main = sh(repo, 'rev-parse', 'main');
  // A stand-in `gh`: the bare origin is not on GitHub, and the real one must never run from a test.
  writeIn(root, 'bin/gh', '#!/bin/sh\ncase "$2" in list) echo "[]";; create) echo https://github.com/o/r/pull/1;; esac\n');
  chmodSync(`${root}/bin/gh`, 0o755);
  vi.stubEnv('PATH', `${root}/bin${delimiter}${process.env.PATH}`);
  cleanups.push(() => { vi.unstubAllEnvs(); });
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

  expect(await run('s-clash')).toEqual(['build', 'merge', 'resolve_conflict', 'merge']);
  expect(pushed('s-clash', 'shared.txt')).toBe('one\nBOTH\nthree');
  expect(await run('s-heal')).toEqual(['build', 'merge', 'post_rebase_repair', 'merge']);
  expect([pushed('s-heal', 'heal.txt'), pushed('s-heal', 'api-heal.txt')]).toEqual(['api v2', 'v2']);
  // Each new build starts from origin's main, so local main followed it as s-heal started (taking s-clash's teammate
  // commit), stays behind what was pushed during s-heal, and never takes either slice's own commits.
  expect(sh(repo, 'rev-parse', 'main')).toBe(sh(origin, 'rev-parse', 'main~1'));
  expect(sh(repo, 'merge-base', '--is-ancestor', main, 'main')).toBe('');
  expect(sh(repo, 'ls-tree', '--name-only', 'main')).not.toMatch(/heal\.txt/);
}, 30_000);

test('a recovery replays onto the local main under direct delivery, and under pull_request delivery with no origin to read', async () => {
  const { conn, repo, worktrees, runId } = await builtRun();
  const { steps } = liveAdapters({ conn, worktrees } as unknown as LiveDeps);
  const template = workflow('feature').steps[0]!;
  for (const mode of ['direct', 'pull_request']) {
    conn.db.exec(`UPDATE project_settings SET delivery_mode = '${mode}' WHERE id = 1`);
    const main = commit(repo, { [`${mode}.txt`]: 'x\n' }, `main moves (${mode})`);
    const result = await steps.agent.run({
      sliceId: 's1', runId, dispatchId: 'd1', step: { ...template, step_name: 'resolve_conflict' }, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: null,
      decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
    } as unknown as Parameters<typeof steps.agent.run>[0]);
    expect(result.summary).toContain(`Squashed onto main at ${main.slice(0, 12)} and replayed cleanly`);
  }
});

test('prepareRebase recovers from a crash before commit via rollback, while preserving committed edits across normal attempts', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = testProject();
  cleanups.push(() => conn.db.close());
  addSlice(conn, 's-crash');
  testRunner(conn, scriptedAdapters().adapters, testClock()).start('s-crash', workflow('feature'));
  const runId = String(runtimeRow(conn, 's-crash').run_id);
  const worktrees = testWorktrees(conn, root, repo);
  const build = await worktrees.createBuild(runId, 'relay/s-crash');
  commit(build.path, { 'shared.txt': 'one\nSLICE\nthree\n', 'slice.txt': 'v1\n' }, 'slice build');
  // Main conflicts on shared.txt, so prepareRebase leaves uncommitted conflicts and refs/heads/relay/s-crash at main.
  commit(repo, { 'shared.txt': 'one\nMAIN\nthree\n' }, 'main edits shared');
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
  commit(repo, { 'other.txt': 'from main\n' }, 'main moves cleanly');
  const next = await prepareRebase(worktrees, worktrees.buildFor(runId)!, 'slice build', signal);
  expect(next.conflicted).toEqual([]);
  expect([read(next.build.path, 'shared.txt'), read(next.build.path, 'slice.txt'), read(next.build.path, 'other.txt')])
    .toEqual(['one\nMERGED\nthree\n', 'v2\n', 'from main\n']);
});

/** Slice `s1`'s run, its build worktree committed on \`relay/s1\`. */
async function builtRun() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = testProject();
  cleanups.push(() => conn.db.close());
  addSlice(conn, 's1');
  testRunner(conn, scriptedAdapters().adapters, testClock()).start('s1', workflow('feature'));
  const runId = String(runtimeRow(conn, 's1').run_id);
  const worktrees = testWorktrees(conn, root, repo);
  const build = await worktrees.createBuild(runId, 'relay/s1');
  commit(build.path, { 'slice.txt': 'v1\n' }, 'slice build');
  return { conn, repo, worktrees, build, runId };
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
  const { repo, worktrees, build } = await builtRun();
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
  commit(repo, { 'other.txt': 'from main\n' }, 'main moves');
  const prepared = await prepareResolution(worktrees, build, 'slice build', signal);
  expect(read(prepared.build.path, 'slice.txt')).toBe('edited\n');
});
