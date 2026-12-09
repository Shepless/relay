// Assembled-engine delivery workflow exit gate suite (M40/11): proves the real assembled engine components
// (`Worktrees` + `worktree-setup`, `liveAdapters`, `MergeQueue`, `WorkflowRunner`, `PipelineCoordinator`, `ToolServer`,
// `ChatRunner`, `WakeScheduler`, `coordTools`) end-to-end on real temp git repositories with a fast in-memory ACP runner.
import type { SliceId } from '@relay-v3/contract';
import { spawn as spawnChild } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { commit, read, sh, tempRepo } from '../git/fixture';
import type { LeaseClient } from '../views/session';
import { addPlannedSlice, assembleEngine, OPUS, seedProject, twoFamilyFlow, waitUntil, writeIn } from './assembled.fixture';
import { sliceRow, workflow } from './fixture';
import { isPidAlive } from './watchdog';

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
    ('s-docs', 1, 'docs-check', 'Docs check passes', 'tests', 0),
    ('s-docs', 2, 'guide-written', 'docs/guide.md added', 'git diff', 0)`).run();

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
    .toEqual([{ check_key: 'docs-check', met: 1 }, { check_key: 'guide-written', met: 1 }]);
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

test('feature slice runs build -> failing test -> single repair -> passing test -> review verdict + check rulings -> merge, and missing tool holds immediately as check_did_not_run', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  commit(repo, {
    '.gitignore': 'node_modules/\n',
    'package.json': '{"name":"demo","version":"1.0.0"}\n',
    'package-lock.json': '{"name":"demo","lockfileVersion":3}\n',
  }, 'add manifest');
  writeIn(repo, 'node_modules/pkg/index.js', 'module.exports = 1;\n');

  const checkScript = `node -e "const fs=require('fs'); const s=fs.readFileSync('app.js','utf8'); if(s.includes('BROKEN')){ console.log('Tests  1 failed | 1 passed (2)'); process.exit(1); } console.log('Tests  2 passed (2)');"`;
  const engine = assembleEngine({
    root, repo,
    async onTurn({ cwd, prompt, say, callTool }) {
      if (prompt.includes('Review the change')) {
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
    ['build', 'succeeded'], ['test', 'failed'], ['repair', 'succeeded'], ['test', 'succeeded'], ['review', 'succeeded'], ['merge', 'succeeded'],
  ]);
  expect(dispatches[4]?.verdict).toBe('approve');
  expect(JSON.parse(dispatches[4]?.findings_json ?? '[]')).toEqual(['[small] app.js:1 Looks solid']);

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
  engine.conn.prepare("UPDATE project_settings SET check_command = 'nonexistent_relay_exit_gate_tool --check' WHERE id = 1").run();
  addPlannedSlice(engine.conn, 's-missing', 'feature', 'Missing tool slice');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-missing' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-missing').hold?.code === 'check_did_not_run');

  expect(engine.conn.prepare("SELECT count(*) AS n FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE r.slice_id = 's-missing' AND d.step_type = 'repair'").get())
    .toEqual({ n: 0 });
  expect(engine.conn.prepare("SELECT classification, exit_code FROM check_runs WHERE slice_id = 's-missing'").get())
    .toEqual({ classification: 'did_not_run', exit_code: 127 });
});

test('omitted verdict and omitted report_done preserve last assistant text cleanly', async () => {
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
      if (prompt.includes('Silent check')) {
        say('Worker finished investigation without calling report_done.');
        return; // deliberately omits `report_done`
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
  // The rival-family reviewer (Gemini) first, then, audited, the builder's own family as the last resort.
  expect(engine.conn.prepare("SELECT model_id AS model, failure_kind AS kind FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
    .toEqual([{ model: 'gemini', kind: 'no_verdict' }, { model: 'opus', kind: 'no_verdict' }]);
  expect(engine.conn.prepare("SELECT count(*) AS n FROM pipeline_events WHERE slice_id = 's-noverdict' AND kind = 'review_fallback'").get()).toEqual({ n: 1 });
  expect(engine.conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_type = 'repair'").get()).toEqual({ n: 0 });

  const runRes = await engine.tools.call(engine.leadToken, 'workers', { action: 'create_run', objective: 'Check fallback' });
  expect(runRes.ok).toBe(true);
  const runId = (runRes.ok ? (runRes.value as { runId: string }).runId : '');
  const taskRes = await engine.tools.call(engine.leadToken, 'workers', { action: 'create_task', runId, title: 'Silent check', spec: 'Investigate silently', role: 'other' });
  expect(taskRes.ok).toBe(true);
  const taskId = (taskRes.ok ? (taskRes.value as { taskId: string }).taskId : '');
  const started = await engine.tools.call(engine.leadToken, 'workers', { action: 'start', taskId, agent: 'Researcher', worktree: 'current' });
  expect(started.ok).toBe(true);

  await waitUntil(() => (engine.conn.prepare("SELECT count(*) AS n FROM agent_mail WHERE recipient_session_id = 'lead'").get() as { n: number }).n >= 1);
  const mail = engine.conn.prepare("SELECT body FROM agent_mail WHERE recipient_session_id = 'lead' ORDER BY id DESC LIMIT 1").get() as { body: string };
  expect(mail.body).toContain('Worker finished investigation without calling report_done.');
});

test('main moving triggers rebase + retest preserving node_modules; a real conflict releases its queue slot, gets one rollback-safe resolution, and holds as merge_failed or lands', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  commit(repo, {
    '.gitignore': 'node_modules/\n',
    'package.json': '{"name":"demo","version":"1.0.0"}\n',
    'package-lock.json': '{"name":"demo","lockfileVersion":3}\n',
  }, 'add manifest');
  writeIn(repo, 'node_modules/pkg/index.js', 'module.exports = 42;\n');

  const checkDeps = `node -e "const fs=require('fs'); if(!fs.existsSync('node_modules/pkg/index.js')) process.exit(2);"`;
  let movedMainForRebase = false;
  let movedMainForConflict = false;
  const engine = assembleEngine({
    root, repo,
    workflows: [twoFamilyFlow('docs'), twoFamilyFlow('feature', { review: { enabled: false } })],
    onTurn({ cwd, prompt }) {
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
  // Save `recipe:build` with a failing `npm ci` to prove the hardlink fast path skipped it.
  engine.conn.prepare("INSERT INTO standing_consents (key, label, value, created_at) VALUES ('recipe:build', 'Build', ?, 1)")
    .run(JSON.stringify({ install: ['npm ci'], link: [], copy: [] }));

  // 1. Non-conflicting move on main -> rebase + retest preserving hardlinked node_modules -> lands cleanly.
  addPlannedSlice(engine.conn, 's-rebase', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-rebase' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-rebase').state === 'completed');
  expect(read(repo, 'rebased.txt')).toBe('from s-rebase\n');
  expect(read(repo, 'main-move.txt')).toBe('main moved cleanly\n');
  expect(engine.conn.prepare("SELECT count(*) AS n FROM check_runs WHERE slice_id = 's-rebase' AND outcome = 'passed'").get()).toEqual({ n: 2 });

  // 2. Conflicting move on main -> its one resolution leaves conflict markers -> rolled back to the tested tip with zero
  //    data loss, held as `merge_failed`, node_modules preserved, queue slot released for `s-after`.
  addPlannedSlice(engine.conn, 's-conflict', 'feature');
  addPlannedSlice(engine.conn, 's-after', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-conflict' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-conflict').hold?.code === 'merge_failed');

  const conflictWt = engine.conn.prepare("SELECT w.path, w.branch, w.base_commit AS base FROM worktrees AS w JOIN runs AS r ON r.id = w.run_id WHERE r.slice_id = 's-conflict'").get() as { path: string; branch: string; base: string };
  expect(existsSync(join(conflictWt.path, 'node_modules/pkg/index.js'))).toBe(true);
  expect(engine.conn.prepare("SELECT merge_queue_seq, conflict_resolutions FROM pipeline_runtime WHERE slice_id = 's-conflict'").get()).toEqual({ merge_queue_seq: null, conflict_resolutions: 1 });
  expect(sliceRow(engine.conn, 's-conflict')).toMatchObject({ step: 'merge', hold: { reason: expect.stringContaining('Conflict markers are left') } });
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
  expect(resolved.map((row) => row.step)).toEqual(['build', 'test', 'merge', 'resolve_conflict', 'test', 'merge']);
  expect(sh(repo, 'for-each-ref', 'refs/relay/')).toBe('');

  // 4. A resolution whose check fails: rolled back to the tested tip and base, held as `merge_failed` at the merge, main untouched.
  engine.conn.prepare("UPDATE project_settings SET check_command = ? WHERE id = 1").run(`test ! -f poison.txt && ${checkDeps}`);
  addPlannedSlice(engine.conn, 's-poison', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-poison' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-poison').hold?.code === 'merge_failed');
  expect(sliceRow(engine.conn, 's-poison')).toMatchObject({ step: 'merge', hold: { reason: expect.stringContaining('rolled back') } });
  const poisonWt = engine.conn.prepare("SELECT w.path, w.branch, w.base_commit AS base FROM worktrees AS w JOIN runs AS r ON r.id = w.run_id WHERE r.slice_id = 's-poison'").get() as { path: string; branch: string; base: string };
  expect(read(poisonWt.path, 'shared.txt')).toBe('main-conflict-line\npoison-two\nthree\n');
  expect(existsSync(join(poisonWt.path, 'poison.txt'))).toBe(false);
  expect(sh(poisonWt.path, 'rev-parse', `${poisonWt.branch}~1`)).toBe(poisonWt.base);
  expect(sh(repo, 'log', '-1', '--format=%s', 'main')).toBe('main moves conflicting a third time');
  expect(existsSync(join(repo, 'poison.txt'))).toBe(false);
  expect(sh(repo, 'for-each-ref', 'refs/relay/')).toBe('');
  const poisonSteps = engine.conn.prepare(`SELECT d.step_name AS step, d.failure_kind AS kind FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id
    WHERE r.slice_id = 's-poison' ORDER BY d.rowid`).all();
  expect(poisonSteps).toEqual([
    { step: 'build', kind: null }, { step: 'test', kind: null }, { step: 'merge', kind: 'merge_conflict' },
    { step: 'resolve_conflict', kind: null }, { step: 'test', kind: 'merge_conflict' },
  ]);

  // Verify parity-matrix.json records worktree dependency setup parity.
  const matrix = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'parity-matrix.json'), 'utf8')) as {
    entries: { id: string; verified: boolean }[];
    capabilities?: { id: string; verified: boolean; v3?: { target: string } }[];
  };
  expect(matrix.entries.find((e) => e.id === 'tool:build_recipe_save')?.verified).toBe(true);
  expect(matrix.capabilities?.find((c) => c.id === 'capability:worktree-dependency-setup')).toMatchObject({ verified: true });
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

test('worker report_done wakes an idle Lead immediately and a busy Lead once its turn ends', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const leadPrompts: string[] = [];
  let releaseLeadTurn: (() => void) | null = null;
  let holdNextLeadTurn = false;

  let task1 = '';
  let task2 = '';
  let reportFields: string[] = [];

  const engine = assembleEngine({
    root, repo,
    async onTurn({ prompt, token, callTool }) {
      // a worker knows neither its task nor its dispatch: report_done takes them from the session it runs in
      if (prompt.includes('Do worker task 1')) {
        reportFields = Object.keys(engine.tools.list(token)?.find(({ name }) => name === 'report_done')?.inputSchema.properties ?? {});
        const r = await callTool('report_done', { outcome: 'succeeded', summary: 'Task 1 finished cleanly' });
        expect(r.ok).toBe(true);
        return;
      }
      if (prompt.includes('Do worker task 2')) {
        const r = await callTool('report_done', { outcome: 'succeeded', summary: 'Task 2 finished while busy' });
        expect(r.ok).toBe(true);
        return;
      }
      leadPrompts.push(prompt);
      if (holdNextLeadTurn) {
        holdNextLeadTurn = false;
        await new Promise<void>((resolve) => { releaseLeadTurn = resolve; });
      }
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, 'true');

  const runRes = await engine.tools.call(engine.leadToken, 'workers', { action: 'create_run', objective: 'Wake check' });
  const runId = (runRes.ok ? (runRes.value as { runId: string }).runId : '');
  const t1 = await engine.tools.call(engine.leadToken, 'workers', { action: 'create_task', runId, title: 'Do worker task 1', spec: 'Run task 1', role: 'other' });
  const t2 = await engine.tools.call(engine.leadToken, 'workers', { action: 'create_task', runId, title: 'Do worker task 2', spec: 'Run task 2', role: 'other' });
  expect(t1.ok && t2.ok).toBe(true);
  task1 = (t1.ok ? (t1.value as { taskId: string }).taskId : '');
  task2 = (t2.ok ? (t2.value as { taskId: string }).taskId : '');

  const unreadLeadMail = (): number =>
    (engine.conn.prepare("SELECT count(*) AS n FROM agent_mail WHERE recipient_session_id = 'lead' AND read_at IS NULL").get() as { n: number }).n;

  // Case A: Lead is idle -> report_done wakes Lead immediately once.
  const w1 = await engine.tools.call(engine.leadToken, 'workers', { action: 'start', taskId: task1, agent: 'Researcher', worktree: 'current' });
  expect(w1.ok).toBe(true);
  await waitUntil(() => leadPrompts.length === 1 && unreadLeadMail() === 0 && !engine.chat.busy('lead'));
  expect(leadPrompts[0]).toContain('Task 1 finished cleanly');
  // a non-review worker is shown the standard report_done fields, never a review's verdict nor any id
  expect(reportFields.sort()).toEqual(['changes', 'doesNow', 'files', 'outcome', 'summary']);
  expect(unreadLeadMail()).toBe(0);

  // Case B: Lead is busy -> report_done queues unread mail, wakes Lead only after its turn ends.
  holdNextLeadTurn = true;
  const stored = engine.queue.store({ text: 'Owner talking to Lead' }, false, 'owner');
  engine.conn.transaction(() => engine.queue.append('lead', stored, false, 'owner'));
  const ownerTurn = engine.chat.sent('lead');
  await waitUntil(() => releaseLeadTurn !== null && engine.chat.busy('lead'));

  const w2 = await engine.tools.call(engine.leadToken, 'workers', { action: 'start', taskId: task2, agent: 'Researcher', worktree: 'current' });
  expect(w2.ok).toBe(true);
  await waitUntil(() => unreadLeadMail() === 1);
  // Flush two setImmediate ticks (WakeScheduler defers via setImmediate) to confirm busy Lead was not woken.
  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
  expect(leadPrompts).toHaveLength(2); // 1st wake + owner turn; no wake yet while busy

  releaseLeadTurn!();
  await ownerTurn;
  await waitUntil(() => leadPrompts.length === 3 && unreadLeadMail() === 0 && !engine.chat.busy('lead'));
  expect(leadPrompts[2]).toContain('Task 2 finished while busy');
  expect(unreadLeadMail()).toBe(0);
});

test('repair_then_replan: repairs running out replan once on the architecture design step, changing nothing, and a fresh run builds to the revised approach', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const checkScript = `node -e "process.exit(require('fs').readFileSync('app.js','utf8').includes('FIXED') ? 0 : 1)"`;
  const prompts: string[] = [];
  const engine = assembleEngine({
    root, repo,
    workflows: [twoFamilyFlow('feature', { repair: { max_retries: 0 } }), { ...workflow('architecture'), steps: workflow('architecture').steps.map((step) => ({ ...step, models: [OPUS] })) }],
    async onTurn({ cwd, prompt, say, callTool }) {
      prompts.push(prompt);
      if (prompt.includes('Review the change')) {
        await callTool('verdict', { verdict: 'approve', summary: 'Good' });
        return;
      }
      if (prompt.includes('its repairs ran out')) {
        say('Revised approach: write FIXED into app.js.');
        return;
      }
      writeIn(cwd, 'app.js', prompt.includes('Revised approach: write FIXED') ? 'export const status = "FIXED";\n' : 'export const status = "BROKEN";\n');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, checkScript);
  addPlannedSlice(engine.conn, 's-replan', 'feature', 'Implement app.js');

  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-replan' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-replan').state === 'completed');

  const runs = engine.conn.prepare("SELECT id, state FROM runs WHERE slice_id = 's-replan' ORDER BY created_at, rowid").all() as { id: string; state: string }[];
  expect(runs.map((run) => run.state)).toEqual(['replanned', 'completed']);
  const replan = engine.conn.prepare("SELECT run_id AS runId, outcome, head_commit AS head, role FROM step_dispatches WHERE step_name = 'replan'").all();
  expect(replan).toEqual([{ runId: runs[0]!.id, outcome: 'succeeded', head: null, role: 'architect' }]);
  const fresh = engine.conn.prepare('SELECT step_name AS step, outcome FROM step_dispatches WHERE run_id = ? ORDER BY rowid').all(runs[1]!.id);
  expect(fresh).toEqual([{ step: 'build', outcome: 'succeeded' }, { step: 'test', outcome: 'succeeded' }, { step: 'review', outcome: 'succeeded' }, { step: 'merge', outcome: 'succeeded' }]);
  expect(prompts.filter((prompt) => prompt.includes('Revised approach: write FIXED'))).toHaveLength(1);
  expect(read(repo, 'app.js')).toBe('export const status = "FIXED";\n');
  expect(engine.conn.prepare('SELECT count(*) AS n FROM worktrees WHERE removed_at IS NULL').get()).toEqual({ n: 0 });
});

test('a coordinated worker runs under an agent lease, and one that hangs is killed by the watchdog and its coordinator told', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const leaseEvents: string[] = [];
  const leases: LeaseClient = {
    requestLease: async (kind, runId) => (leaseEvents.push(`req:${kind}:${runId}`), { granted: true, leaseId: `${kind}:${runId}` }),
    renewLease: async () => 'granted',
    releaseLease: (leaseId) => void leaseEvents.push(`rel:${leaseId}`),
  };
  let skew = 0;
  let hung = false;
  const engine = assembleEngine({
    root, repo, leases, now: () => Date.now() + skew, watchdogIntervalMs: 5,
    onTurn({ prompt }) {
      if (!prompt.includes('Hang here')) return;
      hung = true;
      return new Promise<void>(() => {});
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, 'true');
  await engine.coordinator.recover();

  const created = await engine.tools.call(engine.leadToken, 'workers', { action: 'create_run', objective: 'Watchdog' });
  const runId = created.ok ? (created.value as { runId: string }).runId : '';
  const task = await engine.tools.call(engine.leadToken, 'workers', { action: 'create_task', runId, title: 'Hang here', spec: 'Never finish', role: 'other' });
  const taskId = task.ok ? (task.value as { taskId: string }).taskId : '';
  const started = await engine.tools.call(engine.leadToken, 'workers', { action: 'start', taskId, agent: 'Researcher', worktree: 'current' });
  const { dispatchId } = started.ok ? started.value as { dispatchId: string } : { dispatchId: '' };
  await waitUntil(() => hung);
  expect(leaseEvents).toEqual([`req:agent:${runId}`]);

  skew = 2 * 60 * 60_000; // past the worker's wall timeout
  const mail = (): string | undefined => (engine.conn.prepare("SELECT body FROM agent_mail WHERE recipient_session_id = 'lead' AND kind = 'report'").get() as { body: string } | undefined)?.body;
  await waitUntil(() => mail() !== undefined && leaseEvents.length === 2);

  expect(mail()).toContain(`Task ${taskId} "Hang here" failed: wall_timeout`);
  expect(leaseEvents[1]).toBe(`rel:agent:${runId}`);
  expect(engine.conn.prepare('SELECT outcome FROM step_dispatches WHERE id = ?').get(dispatchId)).toEqual({ outcome: 'timed_out' });
  const plan = JSON.parse((engine.conn.prepare('SELECT pipeline_json AS plan FROM runs WHERE id = ?').get(runId) as { plan: string }).plan) as { tasks: { state: string }[] };
  expect(plan.tasks[0]?.state).toBe('failed');
});
