// M43 resilience exit gate (M43/08): the assembled engine (real worktrees, merge queue, workflow runner, coordinator,
// ToolServer and Lead tools on a temp git repository, with an in-memory ACP runner) proves end to end that
//   1. a reviewer that gives no verdict is switched away from at once, then audited as a `review_fallback`, never repaired;
//   2. two slices editing one file (adjacent lines, so git cannot merge them) land: the second resolves its conflict
//      once (`resolve_conflict`), is re-checked, and merges;
//   3. the repair scope guard reverts a repair that edits an unrelated test (`scope_violation`), and the next repair lands;
//   4. Lead's `worker_read` inspects the failed review and check dispatches the pipeline left;
//   5. `efficiency.report` flags a check that runs more CPUs than its `test` lease's budget.
import type { SliceId } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { efficiencyReport } from '../efficiency/report';
import { commit, read, sh, tempRepo } from '../git/fixture';
import type { LeaseClient } from '../views/session';
import { addPlannedSlice, assembleEngine, seedProject, twoFamilyFlow, waitUntil, writeIn } from './assembled.fixture';
import type { ResourceBudget } from './containment';
import { sliceRow } from './fixture';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Fails while `app.js` says BROKEN, naming the test that failed; passes otherwise (and where there is no `app.js`). */
const APP_CHECK = `node -e "const fs=require('fs'); if (fs.existsSync('app.js') && fs.readFileSync('app.js','utf8').includes('BROKEN')) { console.log('FAIL app.test.js > status'); console.log('Tests  1 failed | 1 passed (2)'); process.exit(1); } console.log('Tests  2 passed (2)');"`;

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };
const valueOf = <T>(outcome: Outcome): T => {
  if (!outcome.ok) throw new Error(`Tool failed: ${JSON.stringify(outcome.error)}`);
  return outcome.value as T;
};

test('a silent reviewer is switched and audited without repair, a repair poisoning an unrelated test is reverted, and Lead reads both failed dispatches', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const reviews: Record<string, number> = {};
  const repairs: string[] = [];
  const engine = assembleEngine({
    root, repo,
    async onTurn({ cwd, prompt, say, callTool }) {
      const slice = /Slice (s-[\w-]+)/.exec(prompt)?.[1] ?? 'unknown';
      if (prompt.includes('Review the change')) {
        reviews[slice] = (reviews[slice] ?? 0) + 1;
        // s-review's first (rival-family) reviewer ends its turn without a verdict: a runner abort, not a ruling.
        if (slice === 's-review' && reviews[slice] === 1) {
          say('Reviewer hesitates over the boundary condition.');
          return;
        }
        await callTool('verdict', { verdict: 'approve', summary: 'Clean' });
        return;
      }
      if (prompt.includes('Repair this slice')) {
        repairs.push(prompt);
        // The first repair "fixes" the failure by skipping a test the failure never named; the second fixes app.js.
        if (repairs.length === 1) writeIn(cwd, 'other.test.ts', 'it.skip("everything", () => {});\n');
        else writeIn(cwd, 'app.js', 'export const status = "FIXED";\n');
        return;
      }
      if (slice === 's-scope') writeIn(cwd, 'app.js', 'export const status = "BROKEN";\n');
      else writeIn(cwd, 'review.txt', 'reviewed\n');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, APP_CHECK);
  const { conn } = engine;
  const dispatchesOf = (sliceId: string) => conn.prepare(`SELECT d.id, d.step_name AS step, d.model_id AS model, d.outcome, d.failure_kind AS kind
    FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE r.slice_id = ? ORDER BY d.rowid`).all(sliceId) as {
    id: string; step: string; model: string; outcome: string; kind: string | null;
  }[];

  // 1. Reviewer `no_verdict`: an immediate switch, then the builder's own family as the audited last resort; no repair.
  addPlannedSlice(conn, 's-review', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-review' as SliceId });
  await waitUntil(() => sliceRow(conn, 's-review').state === 'completed' || sliceRow(conn, 's-review').hold !== null);
  expect(sliceRow(conn, 's-review')).toMatchObject({ state: 'completed', hold: null });
  const reviewSteps = dispatchesOf('s-review');
  expect(reviewSteps.map(({ step, model, kind }) => ({ step, model, kind }))).toEqual([
    { step: 'build', model: 'opus', kind: null }, { step: 'test', model: null, kind: null },
    { step: 'review', model: 'gemini', kind: 'no_verdict' }, { step: 'review', model: 'opus', kind: null }, { step: 'merge', model: null, kind: null },
  ]);
  expect(conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE slice_id = 's-review' AND kind = 'review_fallback'").all())
    .toEqual([{ data: expect.stringContaining('"model":"opus"') }]);
  const tried = JSON.parse((conn.prepare("SELECT tried_routes_json AS tried FROM pipeline_runtime WHERE slice_id = 's-review'").get() as { tried: string } | undefined)?.tried ?? '[]') as unknown[];
  expect(tried).toEqual(expect.arrayContaining([expect.objectContaining({ step: 'review', executionFailed: true, route: expect.objectContaining({ model: 'gemini' }) })]));
  expect(read(repo, 'review.txt')).toBe('reviewed\n');

  // 3. Repair scope guard: the test-poisoning repair is reverted as `scope_violation`; the in-scope repair lands.
  addPlannedSlice(conn, 's-scope', 'feature', 'Implement app.js');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-scope' as SliceId });
  await waitUntil(() => sliceRow(conn, 's-scope').state === 'completed' || sliceRow(conn, 's-scope').hold !== null);
  expect(sliceRow(conn, 's-scope')).toMatchObject({ state: 'completed', hold: null });
  const scopeSteps = dispatchesOf('s-scope');
  const repairRows = scopeSteps.filter(({ step }) => step === 'repair');
  expect(repairRows.map(({ outcome, kind }) => ({ outcome, kind }))).toEqual([
    { outcome: 'failed', kind: 'scope_violation' }, { outcome: 'succeeded', kind: null },
  ]);
  expect(conn.prepare('SELECT last_error AS error FROM step_dispatches WHERE id = ?').get(repairRows[0]!.id)).toEqual({ error: expect.stringContaining('other.test.ts') });
  expect(read(repo, 'app.js')).toBe('export const status = "FIXED";\n');
  expect(read(repo, 'other.test.ts')).toBeNull();
  expect(sh(repo, 'log', '-1', '--format=%s', 'main')).toBe('Slice s-scope');
  // Neither slice's working code was ever repaired for a review that said nothing.
  expect(reviewSteps.some(({ step }) => step === 'repair')).toBe(false);

  // 4. Lead's read-only `worker_read` on the pipeline's failed review and failed check dispatches.
  const silent = reviewSteps.find(({ kind }) => kind === 'no_verdict')!;
  const reviewRead = valueOf<Record<string, unknown>>(await engine.tools.call(engine.leadToken, 'worker_read', { dispatchId: silent.id, limit: 20 }));
  expect(reviewRead).toMatchObject({
    kind: 'pipeline', sliceId: 's-review', stepName: 'review', stepType: 'review', state: 'failed', failureKind: 'no_verdict', verdict: null,
    route: { runner: 'claude', model: 'gemini' }, lastError: expect.stringContaining('Reviewer hesitates over the boundary condition.'), checkRuns: [],
  });
  const failedCheck = scopeSteps.find(({ step, outcome }) => step === 'test' && outcome === 'failed')!;
  const checkRead = valueOf<{ checkRuns: Record<string, unknown>[] } & Record<string, unknown>>(
    await engine.tools.call(engine.leadToken, 'worker_read', { dispatchId: failedCheck.id }));
  expect(checkRead).toMatchObject({ kind: 'pipeline', sliceId: 's-scope', stepType: 'command', state: 'failed', route: null });
  expect(checkRead.checkRuns).toEqual([expect.objectContaining({
    outcome: 'failed', classification: 'tests_failed', exitCode: 1, countsKnown: true, passed: 1, failed: 1,
    outputTail: expect.stringContaining('FAIL app.test.js > status'),
  })]);
  // Read-only: Lead may look, but a pipeline dispatch is not a worker of Lead's to stop.
  expect((await engine.tools.call(engine.leadToken, 'workers', { action: 'stop', dispatchId: failedCheck.id })).ok).toBe(false);
});

test('a conflict resolved in a workflow with no check step forgets its rollback refs once the merge lands', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  let built = 0;
  const engine = assembleEngine({
    root, repo,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false }, test: { enabled: false } })],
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

  expect(engine.conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_name = 'resolve_conflict'").get()).toEqual({ n: 1 });
  expect(sh(repo, 'for-each-ref', 'refs/relay/')).toBe('');
}, 60_000);

test('two slices editing one file both land through one conflict resolution and retest, and efficiency.report flags their oversubscribing check', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  // A bad-actor check: seven busy threads (six workers plus the main thread) sharing one 2.3 s wall-clock deadline,
  // whatever RELAY_CPU_BUDGET its lease set. Seven threads (not four) keep its measured parallelism well above the
  // advisor's 1.5x threshold even when the suite itself runs pinned to 4 cores (`taskset`) alongside other Vitest
  // workers; one shared deadline eliminates the staggered worker-boot tail past the 2 s sampler tick without bloating
  // runtime or starving neighbouring tests.
  commit(repo, {
    'hog.mjs': `import { Worker } from 'node:worker_threads';
const end = Date.now() + 2300;
const busy = 'const { workerData: end } = require("node:worker_threads"); while (Date.now() < end) {}';
const workers = Array.from({ length: 6 }, () => new Promise((done) => new Worker(busy, { eval: true, workerData: end }).once('exit', done)));
while (Date.now() < end) {}
await Promise.all(workers);
console.log('budget=' + process.env.RELAY_CPU_BUDGET);
console.log('Tests  1 passed (1)');
`,
  }, 'add the check');
  const CHECK = 'node hog.mjs';
  // The server's governor grants every `test` lease a one-core budget with no CPU set (no taskset to hold it to one core),
  // from one `test` slot, as a small host has: the two slices' checks queue for it rather than run at once, so each
  // hog's measured parallelism is its own, not halved by the other hog on the same pinned cores.
  const budget: ResourceBudget = { cpuCores: 1, nice: 0, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' };
  let testSlot: Promise<void> = Promise.resolve();
  const releases = new Map<string, () => void>();
  const pipelineLeases: LeaseClient = {
    requestLease: async (kind, runId) => {
      const leaseId = `${kind}:${runId}:${Math.random()}`;
      if (kind !== 'test') return { granted: true, leaseId };
      const previous = testSlot;
      testSlot = new Promise((release) => releases.set(leaseId, release));
      await previous;
      return { granted: true, leaseId, resourceBudget: budget };
    },
    renewLease: async () => 'granted',
    releaseLease: (leaseId) => {
      releases.get(leaseId)?.();
      releases.delete(leaseId);
    },
  };
  let built = 0;
  let resolutions = 0;
  const engine = assembleEngine({
    root, repo, pipelineLeases,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false } })],
    async onTurn({ cwd, prompt }) {
      if (prompt.includes('squashed and replayed onto the latest main')) {
        resolutions += 1;
        writeIn(cwd, 'shared.txt', 'left-one\nright-two\nthree\n');
        return;
      }
      // Adjacent lines of one file: disjoint edits git still cannot merge. Both builds start from the same main.
      if (prompt.includes('Slice s-left')) writeIn(cwd, 'shared.txt', 'left-one\ntwo\nthree\n');
      if (prompt.includes('Slice s-right')) writeIn(cwd, 'shared.txt', 'one\nright-two\nthree\n');
      built += 1;
      await waitUntil(() => built >= 2);
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, CHECK);
  const { conn } = engine;

  // 2. Both slices build at once; whichever merges second conflicts, resolves once, is re-checked and merges.
  addPlannedSlice(conn, 's-left', 'feature');
  addPlannedSlice(conn, 's-right', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-left' as SliceId });
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-right' as SliceId });
  const settled = (id: string): boolean => sliceRow(conn, id).state === 'completed' || sliceRow(conn, id).hold !== null;
  await waitUntil(() => settled('s-left') && settled('s-right'), 30_000);
  expect([sliceRow(conn, 's-left'), sliceRow(conn, 's-right')]).toMatchObject([{ state: 'completed', hold: null }, { state: 'completed', hold: null }]);
  expect(read(repo, 'shared.txt')).toBe('left-one\nright-two\nthree\n');
  expect(resolutions).toBe(1);

  const stepsOf = (sliceId: string) => conn.prepare(`SELECT d.id, d.step_name AS step, d.failure_kind AS kind FROM step_dispatches AS d
    JOIN runs AS r ON r.id = d.run_id WHERE r.slice_id = ? ORDER BY d.rowid`).all(sliceId) as { id: string; step: string; kind: string | null }[];
  const [first, second] = stepsOf('s-left').some(({ step }) => step === 'resolve_conflict') ? ['s-right', 's-left'] : ['s-left', 's-right'];
  expect(stepsOf(first!).map(({ step }) => step)).toEqual(['build', 'test', 'merge']);
  expect(stepsOf(second!).map(({ step, kind }) => [step, kind])).toEqual([
    ['build', null], ['test', null], ['merge', 'merge_conflict'], ['resolve_conflict', null], ['test', null], ['merge', null],
  ]);
  expect(conn.prepare('SELECT conflict_resolutions AS n, merge_queue_seq AS seq FROM pipeline_runtime WHERE slice_id = ?').get(second!))
    .toEqual({ n: 1, seq: null });
  expect(conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE slice_id = ? AND kind = 'resolve_conflict'").all(second!))
    .toEqual([{ data: JSON.stringify({ files: ['shared.txt'] }) }]);
  expect(sh(repo, 'log', '-2', '--format=%s', 'main').split('\n')).toEqual([`Slice ${second}`, `Slice ${first}`]);
  expect(sh(repo, 'for-each-ref', 'refs/relay/')).toBe('');

  // Every check ran under its one-core `test` lease, and was measured using more than that.
  const runs = conn.prepare('SELECT cpu_budget AS budget, cpu_ms AS cpuMs, duration_ms AS durationMs FROM check_runs WHERE command = ?').all(CHECK) as {
    budget: number; cpuMs: number | null; durationMs: number;
  }[];
  expect(runs).toHaveLength(3);
  for (const run of runs) expect(run).toMatchObject({ budget: 1, cpuMs: expect.any(Number) });

  // 5. The Efficiency Advisor (deterministic SQL + TypeScript, no model call) names the check as oversubscribed.
  const report = efficiencyReport(conn, Date.now, { since: 0 });
  const stats = report.checkStats.find((check) => check.command === CHECK);
  expect(stats).toMatchObject({ runs: 3, measuredRuns: 3, avgCpuBudget: 1 });
  expect(stats!.cpuParallelism).toBeGreaterThan(1.5);
  expect(report.suggestions).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'check_oversubscribed', command: CHECK })]));

  // Lead sees the same in the retest's dispatch: the budget it was given, and that the check ignored it.
  const retest = stepsOf(second!).filter(({ step }) => step === 'test').at(-1)!;
  const read4 = valueOf<{ checkRuns: Record<string, unknown>[] }>(await engine.tools.call(engine.leadToken, 'worker_read', { dispatchId: retest.id }));
  expect(read4.checkRuns).toEqual([expect.objectContaining({ outcome: 'passed', cpuBudget: 1, cpuMs: expect.any(Number), outputTail: expect.stringContaining('budget=1') })]);
}, 60_000);
