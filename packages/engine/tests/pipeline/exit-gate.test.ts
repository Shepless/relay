// Assembled-engine delivery workflow exit gate suite (M40/11): proves the real assembled engine components
// (`Worktrees` + `worktree-setup`, `liveAdapters`, `MergeQueue`, `WorkflowRunner`, `PipelineCoordinator`, `ToolServer`,
// `ChatRunner`, `WakeScheduler`) end-to-end on real temp git repositories with a fast in-memory ACP runner.
import type { SliceId } from '@relay-v3/contract';
import { writeSetup } from '@relay-v3/storage';
import { spawn as spawnChild } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { commit, read, sh, tempRepo } from '../_helpers/git';
import { addPlannedSlice, assembleEngine, OPUS, seedProject, twoFamilyFlow, waitUntil, writeIn } from '../_helpers/assembled';
import { sliceRow, workflow } from '../_helpers/pipeline';
import { RuntimeStore } from '../../src/pipeline/runtime';
import { isPidAlive } from '../../src/pipeline/watchdog';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test('golden docs slice runs build -> docs-scoped check -> merge unattended in <= 15 s with commit SHAs and worktree cleanup', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const mainBefore = sh(repo, 'rev-parse', 'HEAD');
  const engine = assembleEngine({
    root, repo,
    onTurn({ cwd, say }) {
      writeIn(cwd, 'docs/guide.md', '# Guide\n\nShipped cleanly.\n');
      say('Wrote docs/guide.md.');
    },
  });
  cleanups.push(() => engine.close());
  // Failing check command proves docs-scoped check skipped the full project check.
  seedProject(engine.conn, 'exit 99');
  addPlannedSlice(engine.conn, 's-docs', 'docs', 'Write docs/guide.md');
  engine.conn.prepare(`INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met) VALUES
    ('s-docs', 1, 'guide-written', 'docs/guide.md added', 'git diff', 0)`).run();

  const started = performance.now();
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-docs' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-docs').state === 'completed');
  const elapsedMs = performance.now() - started;

  expect(elapsedMs).toBeLessThanOrEqual(15_000);
  expect(read(repo, 'docs/guide.md')).toBe('# Guide\n\nShipped cleanly.\n');
  const mainAfter = sh(repo, 'rev-parse', 'HEAD');
  expect(mainAfter).not.toBe(mainBefore);
  expect(sh(repo, 'log', '-1', '--format=%s')).toBe('Slice s-docs');
  expect(sh(repo, 'log', '-1', '--format=%b').trim()).toBe('Slice: s-docs');
  expect(engine.conn.prepare('SELECT check_key, met FROM acceptance_checks WHERE slice_id = ? ORDER BY position').all('s-docs'))
    .toEqual([{ check_key: 'guide-written', met: 1 }]);
  expect(engine.conn.prepare('SELECT landed_from, landed_to FROM slices WHERE id = ?').get('s-docs'))
    .toEqual({ landed_from: mainBefore, landed_to: mainAfter });

  const build = engine.conn.prepare("SELECT head_commit AS head, outcome FROM step_dispatches WHERE step_name = 'build'").get() as { head: string; outcome: string };
  expect(build.outcome).toBe('succeeded');
  expect(build.head).toMatch(/^[0-9a-f]{40}$/);
  expect(engine.conn.prepare('SELECT command, outcome FROM check_runs WHERE slice_id = ?').all('s-docs'))
    .toEqual([{ command: 'docs-scoped-check', outcome: 'passed' }]);

  const wt = engine.conn.prepare('SELECT path, state, removed_at FROM worktrees').get() as { path: string; state: string; removed_at: number | null };
  expect(wt.state).toBe('merged');
  expect(wt.removed_at).not.toBeNull();
  expect(existsSync(wt.path)).toBe(false);
});

test('a slice proved by an existing check and a docs diff in a review-less workflow runs the real check, is told how long it took last time, and merges unattended; one that also asks for a review holds before the merge', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const prompts: string[] = [];
  const flow = twoFamilyFlow('docs', { build: { step_name: 'implement', output: 'code' } });
  const start = () => assembleEngine({
    root, repo, workflows: [flow],
    onTurn({ cwd, prompt, say }) {
      prompts.push(prompt);
      writeIn(cwd, 'docs/guide.md', `# Guide ${prompts.length}\n`);
      say('Wrote docs/guide.md.');
    },
  });
  let engine = start();
  cleanups.push(() => engine.close());
  seedProject(engine.conn, 'true');
  engine.conn.prepare("UPDATE project_settings SET target_branch = 'main'").run();
  engine.conn.prepare("INSERT INTO check_runs (command, outcome, duration_ms, created_at) VALUES ('true', 'passed', 95000, 1)").run();
  addPlannedSlice(engine.conn, 's-check', 'docs', 'Write docs/guide.md');
  engine.conn.prepare(`INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met) VALUES
    ('s-check', 1, 'still-passes', 'The project check still passes', 'check', 0),
    ('s-check', 2, 'guide-written', 'docs/guide.md added', 'git diff', 0)`).run();

  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-check' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-check').state === 'completed');

  expect(prompts[0]).toContain('Recent passing run took 95 s');
  expect(prompts[0]).toContain('Test the changed behaviour');
  expect(prompts[0]).not.toContain('Testing rules:');
  expect(engine.conn.prepare('SELECT command, outcome FROM check_runs WHERE slice_id = ?').all('s-check')).toEqual([{ command: 'true', outcome: 'passed' }]);
  expect(engine.conn.prepare("SELECT step_name FROM step_dispatches WHERE step_name IN ('test', 'merge')").all()).toEqual([{ step_name: 'merge' }]);
  expect(engine.conn.prepare('SELECT check_key, met FROM acceptance_checks WHERE slice_id = ? ORDER BY position').all('s-check'))
    .toEqual([{ check_key: 'still-passes', met: 1 }, { check_key: 'guide-written', met: 1 }]);

  // The same proofs beside requests for a review that name a changed doc or say `git diff`: a passing check never answers those.
  const landed = sh(repo, 'rev-parse', 'HEAD');
  addPlannedSlice(engine.conn, 's-mixed', 'docs', 'Rewrite docs/guide.md');
  engine.conn.prepare(`INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met) VALUES
    ('s-mixed', 1, 'still-passes', 'The project check still passes', 'tests', 0),
    ('s-mixed', 2, 'guide-written', 'docs/guide.md updated', 'git diff', 0),
    ('s-mixed', 3, 'reads-well', 'The guide reads well', 'review of docs/guide.md', 0),
    ('s-mixed', 4, 'accurate', 'docs/guide.md is accurate', 'review the git diff', 0),
    ('s-mixed', 5, 'human-review', 'docs/guide.md is accurate', '人工审核 git diff', 0),
    ('s-mixed', 6, 'verify-links', 'docs/guide.md links work', 'git diff 人工审核', 0)`).run();
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-mixed' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-mixed').hold !== null);

  expect(sliceRow(engine.conn, 's-mixed')).toMatchObject({
    state: 'active',
    hold: {
      code: 'owner_requested',
      reason: 'Confirm these checks before merging: The guide reads well; docs/guide.md is accurate; '
        + 'docs/guide.md is accurate; docs/guide.md links work',
    },
  });
  await engine.close();
  engine = start();
  await engine.coordinator.recover();
  expect(new RuntimeStore(engine.conn).load('s-mixed')?.holdDetail).toMatchObject({
    code: 'owner_requested', kind: 'checks_sign_off', destination: { mode: 'direct', branch: 'main' },
    checks: [{ checkId: 'reads-well' }, { checkId: 'accurate' }, { checkId: 'human-review' }, { checkId: 'verify-links' }],
  });
  expect(sh(repo, 'rev-parse', 'HEAD')).toBe(landed);
  // The hold sits at the merge, after its check passed: approving lands the tested build without running the check again.
  expect(sliceRow(engine.conn, 's-mixed').step).toBe('merge');
  const ran = engine.conn.prepare('SELECT count(*) AS n FROM check_runs WHERE slice_id = ?').get('s-mixed');
  expect(ran).toEqual({ n: 1 });
  const dispatches = () => engine.conn.prepare(`SELECT d.step_name, d.outcome, json_extract(d.config_json, '$.checked') AS checked, d.head_commit
    FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE r.slice_id = ? AND d.step_name IN ('test', 'merge') ORDER BY d.rowid`)
    .all('s-mixed') as { step_name: string; outcome: string | null; checked: number | null; head_commit: string | null }[];
  const [held] = dispatches();
  expect(dispatches()).toHaveLength(1);
  expect(held).toMatchObject({ step_name: 'merge', outcome: 'failed', checked: 1 });
  expect(held!.head_commit).toMatch(/^[0-9a-f]{40}$/);

  const resolve = engine.coordinator.handlers['pipeline.resolve'];
  const approval = { of: 'failure', sliceId: 's-mixed' as SliceId, settle: 'accept' } as const;
  const missing = await resolve(approval);
  expect(missing).toMatchObject({ ok: false, stale: { holdDetail: { kind: 'checks_sign_off' } } });
  const detail = missing.stale?.holdDetail;
  if (detail?.code !== 'owner_requested') throw new Error('Expected pending checks');
  engine.conn.prepare("UPDATE acceptance_checks SET text = 'Verify all links' WHERE slice_id = 's-mixed' AND check_key = 'verify-links'").run();
  const retry = await resolve({ ...approval, settle: 'retry', expectedHold: detail.expectedHold });
  expect(retry).toMatchObject({ ok: false, stale: { holdDetail: { checks: expect.arrayContaining([expect.objectContaining({ text: 'Verify all links' })]) } } });
  const refreshed = retry.stale?.holdDetail;
  if (refreshed?.code !== 'owner_requested') throw new Error('Expected refreshed checks');
  expect(await resolve({ ...approval, expectedHold: refreshed.expectedHold })).toEqual({ ok: true });
  await waitUntil(() => sliceRow(engine.conn, 's-mixed').state === 'completed');
  expect(sh(repo, 'rev-parse', 'HEAD')).toBe(held!.head_commit);
  expect(engine.conn.prepare('SELECT count(*) AS n FROM check_runs WHERE slice_id = ?').get('s-mixed')).toEqual(ran);
  expect(dispatches().map((dispatch) => dispatch.step_name)).toEqual(['merge', 'merge']);
});

test('feature slice runs build -> review verdict + check rulings -> merge failing its check -> single check repair -> merge passing its check, and missing tool holds immediately as check_did_not_run', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  commit(repo, {
    '.gitignore': 'node_modules/\n',
    'package.json': '{"name":"demo","version":"1.0.0"}\n',
    'package-lock.json': '{"name":"demo","lockfileVersion":3,"packages":{"":{}}}\n',
  }, 'add manifest');
  writeIn(repo, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
  writeIn(repo, 'node_modules/.package-lock.json', '{"name":"demo","lockfileVersion":3,"packages":{"":{}}}\n'); // npm's record of what is installed

  const checkScript = `node -e "const fs=require('fs'); const s=fs.readFileSync('app.js','utf8'); if(s.includes('BROKEN')){ console.log('Tests  1 failed | 1 passed (2)'); process.exit(1); } console.log('Tests  2 passed (2)');"`;
  const engine = assembleEngine({
    root, repo,
    async onTurn({ cwd, prompt, say, callTool }) {
      if (prompt.includes('Review the change')) {
        // The missing-tool slice is reviewed before its merge's check runs; it has no check to rule on.
        if (prompt.includes('Slice s-missing')) return void await callTool('verdict', { verdict: 'approve', summary: 'Fine' });
        const res = await callTool('verdict', {
          verdict: 'approve',
          summary: 'Clean fix with passing tests',
          findings: [{ text: 'Looks solid', file: 'app.js', line: 1, severity: 'small' }],
          checks: [{ checkId: 'code-clean', met: true }],
        });
        expect(res).toEqual({ ok: true, value: { verdict: 'approve' } });
        say('Approved.');
        return;
      }
      if (prompt.includes('Repair this slice')) {
        expect(prompt).toContain('The project check');
        writeIn(cwd, 'app.js', 'export const status = "FIXED";\n');
        say('Fixed app.js.');
        return;
      }
      writeIn(cwd, 'app.js', 'export const status = "BROKEN";\n');
      say('Initial build.');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, checkScript);
  addPlannedSlice(engine.conn, 's-feat', 'feature', 'Implement app.js');
  engine.conn.prepare(`INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met) VALUES
    ('s-feat', 1, 'tests-pass', 'Tests pass', 'tests', 0),
    ('s-feat', 2, 'code-clean', 'Code is clean', 'review', 0)`).run();

  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-feat' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-feat').state === 'completed');

  const dispatches = engine.conn.prepare('SELECT step_name, outcome, verdict, findings_json FROM step_dispatches ORDER BY rowid').all() as {
    step_name: string; outcome: string; verdict: string | null; findings_json: string | null;
  }[];
  expect(dispatches.map((d) => [d.step_name, d.outcome])).toEqual([
    ['build', 'succeeded'], ['review', 'succeeded'], ['merge', 'failed'], ['check_repair', 'succeeded'], ['merge', 'succeeded'],
  ]);
  expect(dispatches[1]?.verdict).toBe('approve');
  expect(JSON.parse(dispatches[1]?.findings_json ?? '[]')).toEqual(['[small] app.js:1 Looks solid']);

  const checks = engine.conn.prepare('SELECT outcome, exit_code, classification, counts_known, passed, failed, output_hash FROM check_runs WHERE slice_id = ? ORDER BY id').all('s-feat') as {
    outcome: string; exit_code: number; classification: string; counts_known: number; passed: number; failed: number; output_hash: string | null;
  }[];
  expect(checks).toHaveLength(2);
  expect(checks[0]).toMatchObject({ outcome: 'failed', exit_code: 1, classification: 'tests_failed', counts_known: 1, passed: 1, failed: 1 });
  expect(checks[0]?.output_hash).toBeTruthy();
  expect(engine.blobs.read(checks[0]!.output_hash!)).toContain('1 failed | 1 passed');
  expect(checks[1]).toMatchObject({ outcome: 'passed', exit_code: 0, classification: 'passed', counts_known: 1, passed: 2, failed: 0 });
  expect(engine.conn.prepare('SELECT check_key, met FROM acceptance_checks WHERE slice_id = ? ORDER BY check_key').all('s-feat'))
    .toEqual([{ check_key: 'code-clean', met: 1 }, { check_key: 'tests-pass', met: 1 }]);
  expect(read(repo, 'app.js')).toBe('export const status = "FIXED";\n');

  // Part 2: missing-tool fault holds immediately as `check_did_not_run` with 0 repair dispatches.
  engine.conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'nonexistent_relay_exit_gate_tool --check')").run();
  addPlannedSlice(engine.conn, 's-missing', 'feature', 'Missing tool slice');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-missing' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-missing').hold?.code === 'check_did_not_run');

  expect(engine.conn.prepare("SELECT count(*) AS n FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE r.slice_id = 's-missing' AND d.step_type = 'repair'").get())
    .toEqual({ n: 0 });
  expect(engine.conn.prepare("SELECT classification, exit_code FROM check_runs WHERE slice_id = 's-missing'").get())
    .toEqual({ classification: 'did_not_run', exit_code: 127 });
});

test('an omitted verdict preserves the reviewer\'s last assistant text cleanly', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const engine = assembleEngine({
    root, repo,
    workflows: [twoFamilyFlow('feature', { review: { max_retries: 0 } })],
    onTurn({ cwd, prompt, say }) {
      if (prompt.includes('Review the change')) {
        say('Reviewer noticed a subtle boundary condition.');
        return; // deliberately omits `verdict`
      }
      writeIn(cwd, 'file.txt', 'hello\n');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, 'true');
  addPlannedSlice(engine.conn, 's-noverdict', 'feature');

  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-noverdict' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-noverdict').hold !== null);
  const reviewDispatch = engine.conn.prepare("SELECT last_error FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid DESC LIMIT 1").get() as { last_error: string };
  expect(reviewDispatch.last_error).toContain('The reviewer gave no verdict. Its last words: Reviewer noticed a subtle boundary condition.');
  // No verdict is a runner abort, not a verdict on the work: no repair ran, and with every reviewer route spent the slice holds.
  expect(sliceRow(engine.conn, 's-noverdict')).toMatchObject({ step: 'review', hold: { code: 'escalation_exhausted' } });
  // The owner's order: the first reviewer (Opus, the builder's own model), then the next slot.
  expect(engine.conn.prepare("SELECT model_id AS model, failure_kind AS kind FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
    .toEqual([{ model: 'opus', kind: 'no_verdict' }, { model: 'gemini', kind: 'no_verdict' }]);
  expect(engine.conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_type = 'repair'").get()).toEqual({ n: 0 });
});

test('main moving triggers rebase + retest preserving node_modules; a real conflict releases its queue slot, gets one rollback-safe resolution, and holds as merge_failed or lands', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  commit(repo, {
    '.gitignore': 'node_modules/\n',
    'package.json': '{"name":"demo","version":"1.0.0"}\n',
    'package-lock.json': '{"name":"demo","lockfileVersion":3,"packages":{"":{}}}\n',
  }, 'add manifest');
  writeIn(repo, 'node_modules/pkg/index.js', 'module.exports = 42;\n');
  writeIn(repo, 'node_modules/.package-lock.json', '{"name":"demo","lockfileVersion":3,"packages":{"":{}}}\n'); // npm's record of what is installed

  const checkDeps = `node -e "const fs=require('fs'); if(!fs.existsSync('node_modules/pkg/index.js')) process.exit(2);"`;
  let movedMainForRebase = false;
  let movedMainForConflict = false;
  const engine = assembleEngine({
    root, repo,
    workflows: [twoFamilyFlow('docs'), twoFamilyFlow('feature', { review: { enabled: false } })],
    onTurn({ cwd, prompt }) {
      // A rebase repair of s-poison's resolved build: drops what breaks its check.
      if (prompt.includes('where its tests now fail')) return rmSync(join(cwd, 'poison.txt'));
      // The one conflict resolution: s-conflict's Coder leaves the markers; s-resolve's resolves them.
      if (prompt.includes('squashed and replayed onto the latest main')) {
        if (prompt.includes('Slice s-resolve')) writeIn(cwd, 'shared.txt', 'main-conflict-line\nresolved-line\nthree\n');
        if (prompt.includes('Slice s-poison')) {
          writeIn(cwd, 'shared.txt', 'poison-resolved\nmain-three-line\nthree\n');
          writeIn(cwd, 'poison.txt', 'breaks the check\n');
        }
        return;
      }
      if (prompt.includes('Slice s-poison')) {
        writeIn(cwd, 'shared.txt', 'main-conflict-line\npoison-two\nthree\n');
        commit(repo, { 'shared.txt': 'main-conflict-line\nmain-three-line\nthree\n' }, 'main moves conflicting a third time');
        return;
      }
      if (prompt.includes('Slice s-resolve')) {
        writeIn(cwd, 'shared.txt', 'main-conflict-line\nresolve-two\nthree\n');
        commit(repo, { 'shared.txt': 'main-conflict-line\nmain-two\nthree\n' }, 'main moves conflicting again');
        return;
      }
      if (prompt.includes('Slice s-rebase')) {
        writeIn(cwd, 'rebased.txt', 'from s-rebase\n');
        if (!movedMainForRebase) {
          movedMainForRebase = true;
          commit(repo, { 'main-move.txt': 'main moved cleanly\n' }, 'main moves non-conflicting');
        }
        return;
      }
      if (prompt.includes('Slice s-conflict')) {
        writeIn(cwd, 'shared.txt', 'slice-conflict-line\ntwo\nthree\n');
        if (!movedMainForConflict) {
          movedMainForConflict = true;
          commit(repo, { 'shared.txt': 'main-conflict-line\ntwo\nthree\n' }, 'main moves conflicting');
        }
        return;
      }
      writeIn(cwd, 'after.txt', 'merged after conflict\n');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, checkDeps);
  // Workspace setup puts the dependencies in place, as it must again after every rebase moves the build.
  engine.conn.transaction(() => writeSetup(engine.conn, { workspaceCommand: 'mkdir -p node_modules/pkg && cp "$PROJECT_ROOT/node_modules/pkg/index.js" node_modules/pkg/' }));

  // 1. Non-conflicting move on main -> rebase + retest preserving node_modules -> lands cleanly.
  addPlannedSlice(engine.conn, 's-rebase', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-rebase' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-rebase').state === 'completed');
  expect(read(repo, 'rebased.txt')).toBe('from s-rebase\n');
  expect(read(repo, 'main-move.txt')).toBe('main moved cleanly\n');
  expect(engine.conn.prepare("SELECT count(*) AS n FROM check_runs WHERE slice_id = 's-rebase' AND outcome = 'passed'").get()).toEqual({ n: 1 });

  // 2. Conflicting move on main -> its one resolution leaves conflict markers -> rolled back to the tested tip with zero
  //    data loss, held as `merge_failed`, node_modules preserved, queue slot released for `s-after`.
  addPlannedSlice(engine.conn, 's-conflict', 'feature');
  addPlannedSlice(engine.conn, 's-after', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-conflict' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-conflict').hold?.code === 'merge_failed');

  const conflictWt = engine.conn.prepare("SELECT w.path, w.branch, w.base_commit AS base FROM worktrees AS w JOIN runs AS r ON r.id = w.run_id WHERE r.slice_id = 's-conflict'").get() as { path: string; branch: string; base: string };
  expect(existsSync(join(conflictWt.path, 'node_modules/pkg/index.js'))).toBe(true);
  expect(engine.conn.prepare("SELECT merge_queue_seq, conflict_resolutions FROM pipeline_runtime WHERE slice_id = 's-conflict'").get()).toEqual({ merge_queue_seq: null, conflict_resolutions: 1 });
  expect(sliceRow(engine.conn, 's-conflict')).toMatchObject({ step: 'merge', hold: {
    reason: 'Its changes clash with newer work on the main branch, and Relay couldn’t combine them automatically. Open the build to see the files, then try again.',
    detail: { lastError: expect.stringContaining('Conflict markers are left') },
  } });
  // Rolled back: the branch holds the slice's own commit on its old base again, the worktree is clean, nothing is left half-resolved.
  expect(read(conflictWt.path, 'shared.txt')).toBe('slice-conflict-line\ntwo\nthree\n');
  expect(sh(conflictWt.path, 'status', '--porcelain')).toBe('');
  expect(sh(conflictWt.path, 'rev-parse', `${conflictWt.branch}~1`)).toBe(conflictWt.base);
  expect(sh(repo, 'for-each-ref', 'refs/relay/')).toBe('');

  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-after' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-after').state === 'completed');
  expect(read(repo, 'after.txt')).toBe('merged after conflict\n');

  // 3. A conflict the Coder resolves: squashed onto the fresh main, verified, re-checked and landed as one commit.
  addPlannedSlice(engine.conn, 's-resolve', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-resolve' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-resolve').state === 'completed');
  expect(read(repo, 'shared.txt')).toBe('main-conflict-line\nresolved-line\nthree\n');
  expect(sh(repo, 'log', '-1', '--format=%s', 'main')).toBe('Slice s-resolve');
  const resolved = engine.conn.prepare(`SELECT d.step_name AS step, d.outcome FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id
    WHERE r.slice_id = 's-resolve' ORDER BY d.rowid`).all();
  expect(resolved.map((row) => row.step)).toEqual(['build', 'merge', 'resolve_conflict', 'merge']);
  expect(sh(repo, 'for-each-ref', 'refs/relay/')).toBe('');

  // 4. A resolution whose check fails: kept, not rolled back, and repaired on the resolved build (`post_rebase_repair`),
  //    re-checked by the merge and landed, its rollback refs cleared.
  engine.conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)").run(`test ! -f poison.txt && ${checkDeps}`);
  addPlannedSlice(engine.conn, 's-poison', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-poison' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-poison').state === 'completed');
  expect(read(repo, 'shared.txt')).toBe('poison-resolved\nmain-three-line\nthree\n');
  expect(existsSync(join(repo, 'poison.txt'))).toBe(false);
  expect(sh(repo, 'for-each-ref', 'refs/relay/')).toBe('');
  const poisonSteps = engine.conn.prepare(`SELECT d.step_name AS step, d.failure_kind AS kind FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id
    WHERE r.slice_id = 's-poison' ORDER BY d.rowid`).all();
  expect(poisonSteps).toEqual([
    { step: 'build', kind: null }, { step: 'merge', kind: 'merge_conflict' },
    { step: 'resolve_conflict', kind: null }, { step: 'merge', kind: 'tests_failed' }, { step: 'post_rebase_repair', kind: null },
    { step: 'merge', kind: null },
  ]);
}, 30_000);

test('simulated engine restart mid-step recovers without stuck slices, orphaned processes, or duplicate agents', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const dbPath = join(root, 'project.db');
  const orphan = spawnChild(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { detached: true, stdio: 'ignore' });
  orphan.unref();
  const orphanPid = orphan.pid!;
  cleanups.push(() => {
    try { process.kill(-orphanPid, 'SIGKILL'); } catch { /* already reaped */ }
  });
  let reachedBuild = false;
  const engine1 = assembleEngine({
    root, repo, dbPath,
    runnerPid: () => orphanPid,
    onTurn() {
      reachedBuild = true;
      return new Promise<never>(() => {}); // hangs mid-build until crash
    },
  });
  seedProject(engine1.conn, 'true');
  addPlannedSlice(engine1.conn, 's-crash', 'docs');
  await engine1.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-crash' as SliceId });
  await waitUntil(() => reachedBuild);
  expect(isPidAlive(orphanPid)).toBe(true);
  expect(engine1.conn.prepare('SELECT pid FROM active_processes').all()).toEqual([{ pid: orphanPid }]);
  const oldDispatch = engine1.conn.prepare('SELECT id, run_id FROM step_dispatches WHERE ended_at IS NULL').get() as { id: string; run_id: string };
  engine1.crashClose();

  const engine2 = assembleEngine({
    root, repo, dbPath,
    onTurn({ cwd }) {
      writeIn(cwd, 'docs/recovered.md', '# Recovered\n');
    },
  });
  cleanups.push(() => engine2.close());
  await engine2.coordinator.recover();
  expect(isPidAlive(orphanPid)).toBe(false);
  expect(engine2.conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  expect(engine2.conn.prepare("SELECT count(*) AS n FROM sessions WHERE is_primary_lead = 0 AND state <> 'closed'").get()).toEqual({ n: 0 });
  expect(engine2.conn.prepare("SELECT count(*) AS n FROM turns WHERE state = 'running'").get()).toEqual({ n: 0 });

  engine2.coordinator.resume();
  await waitUntil(() => sliceRow(engine2.conn, 's-crash').state === 'completed');

  expect(engine2.conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  expect(engine2.conn.prepare("SELECT count(*) AS n FROM turns WHERE state = 'running'").get()).toEqual({ n: 0 });
  expect(engine2.conn.prepare('SELECT outcome, ended_at IS NOT NULL AS ended FROM step_dispatches WHERE id = ?').get(oldDispatch.id))
    .toEqual({ outcome: 'interrupted', ended: 1 });
  expect(engine2.conn.prepare("SELECT attempt, outcome FROM step_dispatches WHERE step_name = 'build' ORDER BY attempt").all())
    .toEqual([{ attempt: 1, outcome: 'interrupted' }, { attempt: 2, outcome: 'succeeded' }]);
  expect(engine2.conn.prepare('SELECT count(*) AS n FROM step_dispatches WHERE ended_at IS NULL').get()).toEqual({ n: 0 });
  expect(engine2.conn.prepare("SELECT count(*) AS n FROM runs WHERE slice_id = 's-crash'").get()).toEqual({ n: 1 });
  expect(read(repo, 'docs/recovered.md')).toBe('# Recovered\n');
});

test('repair_then_replan: check repairs running out at the merge pause for the owner with the reviewed build intact, never a replan', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const checkScript = `node -e "process.exit(require('fs').readFileSync('app.js','utf8').includes('FIXED') ? 0 : 1)"`;
  const prompts: string[] = [];
  const engine = assembleEngine({
    root, repo,
    workflows: [twoFamilyFlow('feature', { repair: { max_retries: 0 } }), { ...workflow('architecture'), steps: workflow('architecture').steps.map((step) => ({ ...step, models: [OPUS] })) }],
    async onTurn({ cwd, prompt, callTool }) {
      prompts.push(prompt);
      if (prompt.includes('Review the change')) {
        await callTool('verdict', { verdict: 'approve', summary: 'Good' });
        return;
      }
      // Each broken attempt edits app.js, so the repair spends its repairs rather than holding as one that changed nothing.
      writeIn(cwd, 'app.js', `export const status = "BROKEN"; // attempt ${prompts.length}\n`);
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, checkScript);
  addPlannedSlice(engine.conn, 's-replan', 'feature', 'Implement app.js');

  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-replan' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-replan').hold !== null);

  expect(sliceRow(engine.conn, 's-replan')).toMatchObject({ state: 'active', step: 'merge', hold: {
    code: 'merge_failed', reason: expect.stringContaining('still fails the project’s checks after 1 automatic repair'),
  } });
  expect(engine.conn.prepare("SELECT state FROM runs WHERE slice_id = 's-replan'").all()).toEqual([{ state: 'active' }]);
  const steps = engine.conn.prepare("SELECT step_name AS step FROM step_dispatches ORDER BY rowid").all().map((row) => (row as { step: string }).step);
  expect(steps).not.toContain('replan');
  expect(steps.filter((step) => step === 'check_repair')).toHaveLength(1);
  expect(prompts.filter((prompt) => prompt.includes('its repairs ran out'))).toHaveLength(0);
  expect(engine.conn.prepare('SELECT count(*) AS n FROM worktrees WHERE removed_at IS NULL').get()).toEqual({ n: 1 });
});
