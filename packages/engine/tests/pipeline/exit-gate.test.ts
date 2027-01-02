// Assembled-engine delivery workflow exit gate suite (M40/11): proves the real assembled engine components
// (`Worktrees` + `worktree-setup`, `liveAdapters`, `MergeQueue`, `WorkflowRunner`, `PipelineCoordinator`, `ToolServer`,
// `ChatRunner`, `WakeScheduler`) end-to-end on real temp git repositories with a fast in-memory ACP runner.
import type { SliceId } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { sh, tempRepo } from '../_helpers/git';
import { addPlannedSlice, assembleEngine, seedProject, twoFamilyFlow, waitUntil, writeIn } from '../_helpers/assembled';
import { sliceRow } from '../_helpers/pipeline';
import { RuntimeStore } from '../../src/pipeline/runtime';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test('a slice proved by an existing check and a docs diff in a review-less workflow runs the real check and merges unattended; one that also asks for a review holds before the merge', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  let turns = 0;
  const flow = twoFamilyFlow('docs', { build: { step_name: 'implement', output: 'code' } });
  const start = () => assembleEngine({
    root, repo, workflows: [flow],
    onTurn({ cwd, say }) {
      writeIn(cwd, 'docs/guide.md', `# Guide ${++turns}\n`);
      say('Wrote docs/guide.md.');
    },
  });
  let engine = start();
  cleanups.push(() => engine.close());
  seedProject(engine.conn, 'true');
  engine.conn.prepare("UPDATE project_settings SET target_branch = 'main'").run();
  addPlannedSlice(engine.conn, 's-check', 'docs', 'Write docs/guide.md');
  engine.conn.prepare(`INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met) VALUES
    ('s-check', 1, 'still-passes', 'The project check still passes', 'check', 0),
    ('s-check', 2, 'guide-written', 'docs/guide.md added', 'git diff', 0)`).run();

  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-check' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-check').state === 'completed');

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

// A multi-gate check that fails early and then passes later gates still names the failing file in `last_error` (failure-aware
// excerpt); the repair scope guard and the repair prompt read the check's output blob as well.

/** Gate one fails (naming its test file) while `app.js` says BROKEN; gate two then passes ~8 KB of tests, which a tail-only 4 KB error would push gate one out of. */
const CHECK = `node -e "const fs=require('fs'); const bad=fs.existsSync('app.js') && fs.readFileSync('app.js','utf8').includes('BROKEN'); if (bad) console.log('FAIL gate.test.js > early gate'); for (let i = 0; i < 200; i++) console.log('PASS later-' + i + '.spec.js > passing test number ' + i); process.exit(bad ? 1 : 0);"`;

test('a failure pushed out of the check\'s error tail by passing output still authorizes its test file and is shown to the repair, while an unrelated test is warned and spotlighted to Round 1 review', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const repairs: string[] = [];
  const reviewPrompts: string[] = [];
  const engine = assembleEngine({
    root, repo,
    async onTurn({ cwd, prompt, callTool }) {
      if (prompt.includes('Review the change')) {
        reviewPrompts.push(prompt);
        await callTool('verdict', { verdict: 'approve', summary: 'Clean', checks: [{ checkId: 'code-clean', met: true }] });
        return;
      }
      if (prompt.includes('Repair this slice')) {
        repairs.push(prompt);
        if (repairs.length === 1) writeIn(cwd, 'other.test.js', 'it.skip("everything", () => {});\n');
        else {
          writeIn(cwd, 'gate.test.js', 'it("early gate", () => {});\n');
          writeIn(cwd, 'app.js', 'export const status = "FIXED";\n');
        }
        return;
      }
      writeIn(cwd, 'app.js', 'export const status = "BROKEN";\n');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, CHECK);
  addPlannedSlice(engine.conn, 's-blob', 'feature', 'Implement app.js');
  engine.conn.prepare(`INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met) VALUES
    ('s-blob', 1, 'tests-pass', 'Tests pass', 'tests', 0),
    ('s-blob', 2, 'code-clean', 'Code is clean', 'review', 0)`).run();
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-blob' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-blob').state === 'completed' || sliceRow(engine.conn, 's-blob').hold !== null);

  expect(sliceRow(engine.conn, 's-blob')).toMatchObject({ state: 'completed', hold: null });
  expect(engine.conn.prepare("SELECT outcome, failure_kind AS kind FROM step_dispatches WHERE step_name = 'check_repair' ORDER BY rowid").all())
    .toEqual([{ outcome: 'succeeded', kind: null }, { outcome: 'succeeded', kind: null }]);
  expect(engine.conn.prepare('SELECT check_key, met FROM acceptance_checks WHERE slice_id = ? ORDER BY check_key').all('s-blob'))
    .toEqual([{ check_key: 'code-clean', met: 1 }, { check_key: 'tests-pass', met: 1 }]);
  const warnings = engine.conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE slice_id = 's-blob' AND kind = 'repair_scope_warning'").all() as { data: string }[];
  expect(warnings.map(({ data }) => JSON.parse(data) as unknown)).toEqual([{ step: 'check_repair', files: ['other.test.js'] }]);
  expect(reviewPrompts.at(-1)).toContain('Out-of-scope files a repair touched (audit these carefully for test-weakening or scope drift):\n- other.test.js');
  const tail = (engine.conn.prepare("SELECT last_error AS error FROM step_dispatches WHERE step_type = 'merge' AND outcome = 'failed'").get() as { error: string }).error;
  expect(tail).toContain('FAIL gate.test.js > early gate');
  for (const prompt of repairs) expect(prompt).toContain('FAIL gate.test.js > early gate');
}, 60_000);
