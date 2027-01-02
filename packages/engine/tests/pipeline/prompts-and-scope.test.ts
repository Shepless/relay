import type { SliceId } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { dispatchProject } from '../_helpers/acp';
import { addPlannedSlice, assembleEngine, seedProject, waitUntil, writeIn } from '../_helpers/assembled';
import { tempRepo } from '../_helpers/git';
import { addSlice, runtimeRow, scriptedAdapters, sliceRow, testProject, testRunner, workflow } from '../_helpers/pipeline';
import { settleDefectRound } from '../../src/pipeline/defect-rounds';
import { mergeLookClosely, mergeRulings, MOST_LOOK_CLOSELY, reviewRound } from '../../src/pipeline/dual-review';
import { excerptFailures, extractHighlights } from '../../src/pipeline/log-excerpt';
import { keepsRecords, lanesOf, parkedStepName, roundOf, shownAttemptOf, stepStatusOf } from '../../src/pipeline/playbook-steps';
import { loadReviewHistory, PRIOR_REVIEWS, rereviewSection, REVIEWED_COMMIT_BEFORE, SCOPE_WARNINGS_SINCE, scopeWarningsSection } from '../../src/pipeline/review-scope';
import { checkRepairScope, pathsIn, type ScopeInput } from '../../src/pipeline/scope-guard';
import { attachmentsSection, buildSliceTask } from '../../src/pipeline/slice-prompt';
import { LEAD_INSTRUCTIONS, stepCoreInstructions, stepIdentity } from '../../src/pipeline/step-prompts';

describe('slice-prompt', () => {
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const slice = { id: 's1', title: 'Slice s1', plan: '  Build the thing.\n' };

function project() {
  const conn = testProject();
  addSlice(conn, 's1');
  const dataDir = mkdtempSync(join(tmpdir(), 'relay-slice-prompt-'));
  dirs.push(dataDir);
  const recordsDir = join(dataDir, 'records'); // `uploads/` is its sibling in the project's data folder
  mkdirSync(join(recordsDir, 'designs'), { recursive: true });
  writeFileSync(join(recordsDir, 'designs', 'home.html'), '<p>home</p>');
  const attach = (owner: 'slice_id' | 'milestone_id', id: string, path: string, note = ''): void => {
    conn.prepare(`INSERT INTO record_attachments (${owner}, path, note, created_at) VALUES (?, ?, ?, 1)`).run(id, path, note);
  };
  return { conn, recordsDir, attach };
}

test('with nothing attached, or no records folder, the prompt is the plain slice-and-step text', async () => {
  const { conn, recordsDir, attach } = project();
  const plain = '# Slice: Slice s1\n\nBuild the thing.\n\n# Step\n\nDo it.';
  expect(await buildSliceTask(conn, recordsDir, slice, 'build', 'Do it.')).toBe(plain);
  expect(await attachmentsSection(conn, recordsDir, 's1', 'build')).toBe('');
  attach('slice_id', 's1', 'designs/home.html');
  expect(await buildSliceTask(conn, undefined, slice, 'build', 'Do it.')).toBe(plain);
});

test('attached records are named by absolute path, kind, source and note, a missing file marked and never failing, and left out for a conflict resolution', async () => {
  const { conn, recordsDir, attach } = project();
  attach('slice_id', 's1', 'designs/home.html', 'Match the header');
  attach('slice_id', 's1', 'qa/gone.png');
  attach('milestone_id', 'm1', 'reports/spec.md', 'Rules');
  attach('milestone_id', 'm1', 'docs/rules.md');
  attach('milestone_id', 'm1', 'uploads/brief.pdf', 'Client brief');
  mkdirSync(join(recordsDir, 'reports'));
  mkdirSync(join(recordsDir, '..', 'uploads'));
  writeFileSync(join(recordsDir, '..', 'uploads', 'brief.pdf'), 'pdf');
  writeFileSync(join(recordsDir, 'reports', 'spec.md'), '# Spec');

  const task = await buildSliceTask(conn, recordsDir, slice, 'build', 'Do it.');
  expect(task).toBe([
    '# Slice: Slice s1', '', 'Build the thing.', '',
    '# Attached records', '',
    'Work from these saved records (open them from disk; an HTML design is a mock-up to match):',
    `- Design: ${join(recordsDir, 'designs/home.html')} (from slice) — Match the header`,
    `- Screenshot: ${join(recordsDir, 'qa/gone.png')} (from slice) (missing on disk)`,
    `- Doc: ${join(recordsDir, 'docs/rules.md')} (from milestone) (missing on disk)`,
    `- Spec: ${join(recordsDir, 'reports/spec.md')} (from milestone) — Rules`,
    `- Upload: ${join(recordsDir, '..', 'uploads', 'brief.pdf')} (from milestone) — Client brief`,
    '', '# Step', '', 'Do it.',
  ].join('\n'));
  expect(await buildSliceTask(conn, recordsDir, slice, 'review', 'Review.')).toContain('check it against them');
  expect(await buildSliceTask(conn, recordsDir, slice, 'none', 'Resolve.')).toBe('# Slice: Slice s1\n\nBuild the thing.\n\n# Step\n\nResolve.');
});
});

describe('step-prompts', () => {
test("Lead's instructions carry Relay's operating rules and name neither the retired agent tool nor an agents screen", () => {
  expect(LEAD_INSTRUCTIONS).toMatch(/Relay tools \(the relay MCP server\) and their instructions/);
  expect(LEAD_INSTRUCTIONS).toMatch(/video or audio file has no extracted frames or transcript[^]*say so plainly/);
  expect(LEAD_INSTRUCTIONS).toMatch(/never change the project's files yourself/);
  expect(LEAD_INSTRUCTIONS).toMatch(/slice_run "build"/);
  expect(LEAD_INSTRUCTIONS).toMatch(/Default to slice_run "quick" for any small, self-contained fix[^]*1-2 files[^]*full planned slice[^]*adversarial review[^]*save_batch[^]*A \(the shared contract\) → \{B, C\}[^]*never because of list order/);
  expect(LEAD_INSTRUCTIONS).toMatch(/Never call your CLI's built-in timer, background-task, or delegation tools[^]*schedule[^]*invoke_subagent[^]*define_subagent[^]*run_workflow[^]*swarm[^]*hold this turn open inside the CLI and vanish on restart/);
  expect(LEAD_INSTRUCTIONS).toMatch(/Never recommend runner-specific CLI slash commands[^]*\/goal[^]*\/schedule/);
  expect(LEAD_INSTRUCTIONS).toMatch(/workflow "run"[^]*research, architecture, ui_design/);
  expect(LEAD_INSTRUCTIONS).not.toMatch(/\bagents?\b/i);
});

test('owner-facing words are plain and technical detail stays exact in the role prompts', () => {
  expect(LEAD_INSTRUCTIONS).toMatch(/outcomes and checks are for the owner: everyday English[^]*only in a slice's tasks/);
  expect(stepCoreInstructions({ step_name: 'review', step_type: 'review' })).toMatch(/`summary`: write it in plain everyday English\. Findings and check reasons stay exact/);
  expect(stepCoreInstructions({ step_name: 'release_notes', step_type: 'agent', output: 'report' })).toMatch(/no file paths, code names or internal ids/);
});

test.each([
  { name: 'a review', step: { step_name: 'review', step_type: 'review' }, expected: /adversarial reviewer[^]*Never edit files[^]*one relay `verdict` tool call[^]*Challenge a weak or redundant test as firmly as a missing one/ },
  { name: 'a step that outputs a verdict', step: { step_name: 'x', step_type: 'agent', output: 'verdict' }, expected: /adversarial reviewer/ },
  { name: 'a repair', step: { step_name: 'repair', step_type: 'repair' }, expected: /root causes[^]*targeted checks only[^]*`task_done`/ },
  { name: 'a design agent', step: { step_name: 'x', step_type: 'agent', output: 'design' }, expected: /Never edit the project's source files[^]*`save_design`[^]*`visual_qa`/ },
  { name: 'a delivery build', step: { step_name: 'build', step_type: 'agent' }, expected: /`ask_user`[^]*Test the changed behaviour/ },
  { name: 'any other agent', step: { step_name: 'x', step_type: 'agent', output: 'report' }, expected: /`ask_user`/ },
  { name: 'the release notes step', step: { step_name: 'release_notes', step_type: 'agent', output: 'report' }, expected: /release notes[^]*final message is the notes themselves/ },
] as const)('$name gets its own core mechanics', ({ step, expected }) => {
  const instructions = stepCoreInstructions(step, true);
  expect(instructions).toMatch(expected);
  expect(instructions).not.toMatch(/Testing rules:|extend an existing test|Never scrape source/i);
});

test('a step runs as itself with its core mechanics, never a host agent', () => {
  const step = { step_name: 'mockup', step_type: 'agent', output: 'design' } as const;
  expect(stepIdentity(step)).toEqual({ name: 'mockup', instructions: stepCoreInstructions(step) });
});
});

describe('review-scope', () => {
/** Run `r1` of slice `s1`, with its running review `d1` (no verdict yet) and the dispatches `rows` ended before it, in order. */
function history(rows: {
  id: string; type: 'agent' | 'repair' | 'review'; verdict?: string; outcome?: string;
  runner?: string; model?: string; effort?: string; speed?: string; findings?: string[]; commit?: string;
}[]): SqlConnection {
  const conn = dispatchProject('review');
  const insert = conn.prepare(`INSERT INTO step_dispatches
    (id, run_id, step_name, step_type, state, outcome, runner_kind, model_id, effort, speed, verdict, summary, findings_json, head_commit, created_at, updated_at)
    VALUES (?, 'r1', ?, ?, 'ended', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  rows.forEach((row, at) => insert.run(
    row.id, row.id, row.type, row.outcome ?? 'succeeded', row.runner ?? null, row.model ?? null, row.effort ?? null, row.speed ?? null,
    row.verdict ?? null, row.verdict ? `${row.id} said ${row.verdict}` : null, row.findings ? JSON.stringify(row.findings) : null, row.commit ?? null, at + 2, at + 2,
  ));
  return conn;
}

const warn = (conn: SqlConnection, dispatchId: string, files: string[]): void => {
  conn.prepare("INSERT INTO pipeline_events (slice_id, run_id, dispatch_id, kind, data_json, at) VALUES ('s1', 'r1', ?, 'repair_scope_warning', ?, 1)").run(dispatchId, JSON.stringify({ step: 'repair', files }));
};

test('a first review, also after runner aborts that never ruled, has no history, yet still loads pre-review scope warnings', () => {
  const conn = history([{ id: 'b1', type: 'agent', commit: 'aaa' }, { id: 'p0', type: 'repair', commit: 'bbb' }, { id: 'v0', type: 'review' }, { id: 'v0b', type: 'review' }]);
  expect(loadReviewHistory(conn, 'r1')).toEqual({ round: 1, previous: null, scopeWarnedFiles: [] });
  warn(conn, 'p0', ['other.test.ts', 'extra.ts']);
  warn(conn, 'p0', ['other.test.ts']);
  expect(loadReviewHistory(conn, 'r1')).toEqual({ round: 1, previous: null, scopeWarnedFiles: ['extra.ts', 'other.test.ts'] });
  expect(scopeWarningsSection(['extra.ts', 'other.test.ts']))
    .toBe('Out-of-scope files a repair touched (audit these carefully for test-weakening or scope drift):\n- extra.ts\n- other.test.ts');
});

test('the next review is round N+1 of the judged ones, shown the latest one, the commit it reviewed and the files repairs strayed into since', () => {
  const conn = history([
    { id: 'b1', type: 'agent', commit: 'aaa111' },
    { id: 'v1', type: 'review', verdict: 'changes_needed', findings: ['[must] a.ts:1 Bug'] },
    { id: 'p1', type: 'repair', commit: 'bbb222' },
    { id: 'v2', type: 'review', verdict: 'changes_needed', findings: ['[must] a.ts:9 Still'] },
    { id: 'p2', type: 'repair', commit: 'ccc333' },
    { id: 'v3', type: 'review' },
  ]);
  conn.prepare("UPDATE step_dispatches SET config_json = ? WHERE id = 'v2'").run(JSON.stringify({ defectKeys: ['class:stale-read', 'class:lost-write'] }));
  warn(conn, 'p1', ['old.ts']);
  warn(conn, 'p2', ['z.ts', 'y.ts']);
  warn(conn, 'p2', ['z.ts']);

  expect(loadReviewHistory(conn, 'r1')).toEqual({
    round: 3,
    previous: { round: 2, verdict: 'changes_needed', summary: 'v2 said changes_needed', findings: ['[must] a.ts:9 Still'], defectKeys: ['class:stale-read', 'class:lost-write'], reviewedCommit: 'bbb222' },
    scopeWarnedFiles: ['y.ts', 'z.ts'],
  });
});

test('a re-review section names what to verify, what changed since and the rules; a missing diff or commit is said', () => {
  const previous = { round: 1, verdict: 'changes_needed' as const, summary: 'Nearly', findings: ['[must] a.ts:1 Bug'], defectKeys: [], reviewedCommit: 'abcdef0123456789' };
  const section = rereviewSection({ round: 2, previous, repairFiles: ['a.ts'], scopeWarnedFiles: ['other.ts'] });
  expect(section).not.toContain('Prior blocking keys');
  expect(section).toContain('Re-review (round 2):');
  expect(section).toContain('Files changed since the last review (abcdef012345..HEAD):\n- a.ts');
  expect(section).toContain('Out-of-scope files a repair touched (audit these carefully for test-weakening or scope drift):\n- other.ts');
  expect(section).toContain('Prior review (round 1, verdict: changes_needed) findings to verify:\nNearly\n- [must] a.ts:1 Bug');
  expect(section).toContain('On code the repair did not touch, add no new findings');
  expect(rereviewSection({ round: 2, previous: { ...previous, reviewedCommit: null, summary: null, findings: [] }, repairFiles: undefined, scopeWarnedFiles: [] }))
    .toContain('they could not be listed; inspect the last review directly.');
});

test('interrupted reviews with a verdict are ignored, and per-route history distinguishes effort and speed', () => {
  const conn = history([
    { id: 'b1', type: 'agent', commit: 'aaa111' },
    { id: 'v1', type: 'review', outcome: 'interrupted', runner: 'claude', model: 'opus', effort: 'high', verdict: 'changes_needed', findings: ['[must] interrupted'] },
    { id: 'v2', type: 'review', runner: 'claude', model: 'opus', effort: 'high', verdict: 'changes_needed', findings: ['[must] high only'] },
  ]);
  conn.prepare("UPDATE step_dispatches SET config_json = ? WHERE id = 'v2'").run(JSON.stringify({
    defectKeys: ['check:fresh', 'check:peer'], own: { summary: 'High', findings: ['[must] high only'], defectKeys: ['check:fresh'] },
  }));
  expect(loadReviewHistory(conn, 'r1', { runner: 'claude', model: 'opus', effort: 'high' })).toEqual({
    round: 2,
    previous: { round: 1, verdict: 'changes_needed', summary: 'High', findings: ['[must] high only'], defectKeys: ['check:fresh'], reviewedCommit: 'aaa111' },
    scopeWarnedFiles: [],
  });
  // Same runner/model with different effort or speed does not collide with the high-effort slot.
  expect(loadReviewHistory(conn, 'r1', { runner: 'claude', model: 'opus', effort: 'low' })).toEqual({ round: 1, previous: null, scopeWarnedFiles: [] });
  expect(loadReviewHistory(conn, 'r1', { runner: 'claude', model: 'opus', effort: 'high', speed: 'fast' })).toEqual({ round: 1, previous: null, scopeWarnedFiles: [] });
});

test.each([[PRIOR_REVIEWS, ['r1', 'claude', 'opus', null, null]], [REVIEWED_COMMIT_BEFORE, ['r1', 5]], [SCOPE_WARNINGS_SINCE, ['r1', 0]], [SCOPE_WARNINGS_SINCE, ['r1', 5]]])('%s seeks by index: no table scan, no sort', (sql, params) => {
  const conn = history([]);
  const plan = (conn.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((row) => row.detail);
  expect(plan.filter((detail) => /\bSCAN\b|TEMP B-TREE/.test(detail))).toEqual([]);
});
});

describe('scope-guard', () => {
const scope = (patch: Partial<ScopeInput>): ScopeInput => ({
  changed: [], buildFiles: ['src/app.ts', 'src/app.test.ts'], planPaths: ['docs/'], failurePaths: [], failureKind: 'tests_failed', failureText: 'Step test failed', auditor: 'none', ...patch,
});

test('a repair within the build, the plan or the failure is in scope, including subfolder suffixes and named directories', () => {
  expect(checkRepairScope(scope({ changed: ['src/app.ts', 'src/app.test.ts', 'docs/guide.md'] }))).toEqual({ kind: 'ok' });
  // a test the failure names is implicated, so a repair may change it
  expect(checkRepairScope(scope({ changed: ['src/other.test.ts'], failurePaths: ['src/other.test.ts'] }))).toEqual({ kind: 'ok' });
  // a trace naming the absolute path still implicates the relative one
  expect(checkRepairScope(scope({ changed: ['src/other.test.ts'], failurePaths: ['home/ci/repo/src/other.test.ts'] }))).toEqual({ kind: 'ok' });
  // a trace printed from a subfolder/Makefile matches the repo-relative path it suffixes
  expect(checkRepairScope(scope({ changed: ['backend/tests/unit/foo.py', 'pkg/scripts/x.test.mjs'], failurePaths: ['tests/unit/foo.py', 'scripts/x.test.mjs'] }))).toEqual({ kind: 'ok' });
  // explicit relative directory paths named in plans or findings authorize files inside them (without polluting implementation pairing)
  const dirPaths = pathsIn('Update `packages/web/src/components/` and ./packages/engine/src/pipeline/.');
  expect(checkRepairScope(scope({ changed: ['packages/web/src/components/Button.tsx'], planPaths: dirPaths }))).toEqual({ kind: 'ok' });
  expect(checkRepairScope(scope({ changed: ['packages/web/src/components-extra/Button.tsx'], planPaths: dirPaths, auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: ['packages/web/src/components-extra/Button.tsx'] });
});

test('editing unrelated test files on a timeout or flaky failure blocks the repair under both auditors', () => {
  expect(checkRepairScope(scope({ changed: ['src/app.ts', 'src/slow.test.ts'], failureText: 'Test timed out in 5000ms', auditor: 'review' })))
    .toEqual({ kind: 'block', unrelated: ['src/slow.test.ts'], reason: expect.stringContaining('timeout or flaky') });
  expect(checkRepairScope(scope({ changed: ['tests/test_api.py'], failureKind: 'timed_out', failureText: '', auditor: 'review' })))
    .toMatchObject({ kind: 'block', reason: expect.stringContaining('timeout or flaky') });
  expect(checkRepairScope(scope({ changed: ['src/x.spec.tsx'], failureText: 'a flaky assertion', auditor: 'none' })))
    .toMatchObject({ kind: 'block', reason: expect.stringContaining('timeout or flaky') });
});

test('unrelated test edits block when auditor is none and warn when auditor is review', () => {
  expect(checkRepairScope(scope({ changed: ['pkg/other_test.go'], auditor: 'none' })))
    .toEqual({ kind: 'block', unrelated: ['pkg/other_test.go'], reason: expect.stringContaining('pkg/other_test.go') });
  expect(checkRepairScope(scope({ changed: ['src/__tests__/util.ts'], failureKind: null, failureText: 'no review', auditor: 'none' })))
    .toEqual({ kind: 'block', unrelated: ['src/__tests__/util.ts'], reason: expect.stringContaining('src/__tests__/util.ts') });
  expect(checkRepairScope(scope({ changed: ['pkg/other_test.go'], auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: ['pkg/other_test.go'] });
  expect(checkRepairScope(scope({ changed: ['src/__tests__/util.ts'], auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: ['src/__tests__/util.ts'] });
});

test('a test beside an in-scope implementation file is related: a review repair may update it', () => {
  const review = scope({ failureKind: null, failureText: 'the reviewer gave changes_needed', failurePaths: ['src/util.ts'], auditor: 'review' });
  expect(checkRepairScope({ ...review, changed: ['src/util.ts', 'src/util.test.ts', 'src/__tests__/util.ts'] })).toEqual({ kind: 'ok' });
  expect(checkRepairScope({ ...review, changed: ['pkg/user_test.go'], planPaths: ['pkg/user.go'] })).toEqual({ kind: 'ok' });
  // a trace's absolute prefix still pairs them, and a root file never pairs with another folder's test
  expect(checkRepairScope({ ...review, changed: ['src/util.test.ts'], failurePaths: ['/ci/repo/src/util.ts'] })).toEqual({ kind: 'ok' });
  expect(checkRepairScope({ ...review, changed: ['lib/util.test.ts'] })).toMatchObject({ kind: 'warn' });
});

test('unrelated source files block when auditor is none and warn under review without a file-count cliff', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `lib/f${i}.ts`);
  expect(checkRepairScope(scope({ changed: ['src/app.ts', ...files(1)], auditor: 'none' })))
    .toEqual({ kind: 'block', unrelated: ['lib/f0.ts'], reason: expect.stringContaining('lib/f0.ts') });
  expect(checkRepairScope(scope({ changed: ['lib/a.ts', 'lib/b.ts'], failureKind: null, auditor: 'none' })))
    .toEqual({ kind: 'block', unrelated: ['lib/a.ts', 'lib/b.ts'], reason: expect.stringContaining('lib/a.ts, lib/b.ts') });
  expect(checkRepairScope(scope({ changed: ['src/app.ts', ...files(1)], auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: ['lib/f0.ts'] });
  expect(checkRepairScope(scope({ changed: files(5), auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: files(5) });
  expect(checkRepairScope(scope({ changed: files(12), auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: [...files(12)].sort() });
});

test('pathsIn reads the file and explicit relative directory paths a plan, a trace or a finding names', () => {
  expect(pathsIn('Edit `packages/engine/src/a.ts` and ./docs/b.md; see src/c.test.ts:12:4, v1.2.3 and https://x.io/y.html'))
    .toEqual(['packages/engine/src/a.ts', 'docs/b.md', 'src/c.test.ts']);
  expect(pathsIn('Touch `packages/web/src/components/`, ./src/utils/., and ignore tests/, /abs/dir/sub/, https://x.io/a/b/, 2026/12/20/, and/or, src/env/.env, src/a/../b'))
    .toEqual(['packages/web/src/components/', 'src/utils/']);
});
});

describe('repair-scope-blob', () => {
// A multi-gate check that fails early and then passes later gates still names the failing file in `last_error` (failure-aware
// excerpt); the repair scope guard and the repair prompt read the check's output blob as well.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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
        await callTool('verdict', { verdict: 'approve', summary: 'Clean' });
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
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-blob' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-blob').state === 'completed' || sliceRow(engine.conn, 's-blob').hold !== null);

  expect(sliceRow(engine.conn, 's-blob')).toMatchObject({ state: 'completed', hold: null });
  expect(engine.conn.prepare("SELECT outcome, failure_kind AS kind FROM step_dispatches WHERE step_name = 'check_repair' ORDER BY rowid").all())
    .toEqual([{ outcome: 'succeeded', kind: null }, { outcome: 'succeeded', kind: null }]);
  const warnings = engine.conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE slice_id = 's-blob' AND kind = 'repair_scope_warning'").all() as { data: string }[];
  expect(warnings.map(({ data }) => JSON.parse(data) as unknown)).toEqual([{ step: 'check_repair', files: ['other.test.js'] }]);
  expect(reviewPrompts.at(-1)).toContain('Out-of-scope files a repair touched (audit these carefully for test-weakening or scope drift):\n- other.test.js');
  const tail = (engine.conn.prepare("SELECT last_error AS error FROM step_dispatches WHERE step_type = 'merge' AND outcome = 'failed'").get() as { error: string }).error;
  expect(tail).toContain('FAIL gate.test.js > early gate');
  for (const prompt of repairs) expect(prompt).toContain('FAIL gate.test.js > early gate');
}, 60_000);
});

describe('log-excerpt', () => {
const numbered = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, index) => `${prefix} ${index}`);

test('output within the budget is returned untouched', () => {
  expect(excerptFailures('ok\n\u001b[31mFAIL\u001b[0m x\n', 100)).toBe('ok\n\u001b[31mFAIL\u001b[0m x\n');
});

test('an early failing backend test survives 200+ lines of passing frontend build after it', () => {
  const log = [
    ...numbered('[guards] ok', 20),
    ' FAIL  backend/orders.test.ts > totals > adds tax',
    'AssertionError: expected 12 to be 13',
    '  at orders.test.ts:42:7',
    ...numbered('[backend] pass', 300),
    ...numbered('[frontend] vite built chunk', 250),
    '[frontend] build complete',
    '',
  ].join('\n');
  const excerpt = excerptFailures(log, 2_000);
  expect(excerpt.length).toBeLessThanOrEqual(2_000);
  expect(excerpt).toContain('FAIL  backend/orders.test.ts > totals > adds tax');
  expect(excerpt).toContain('AssertionError: expected 12 to be 13');
  expect(excerpt).toMatch(/… \d+ lines omitted …/);
  expect(excerpt.endsWith('[frontend] build complete\n')).toBe(true);
});

test('overlapping failure contexts merge into one block, with colour codes stripped', () => {
  const log = [...numbered('pass', 400), '\u001b[31mFAIL\u001b[0m a', 'Error: boom', 'TypeError: x is undefined', ...numbered('pass', 400)].join('\n');
  const excerpt = excerptFailures(log, 1_500);
  expect(excerpt).not.toContain('\u001b');
  expect(excerpt.match(/FAIL a/g)).toHaveLength(1);
  expect(excerpt.match(/Error: boom/g)).toHaveLength(1);
  expect(excerpt.match(/lines omitted/g)).toHaveLength(2);
});

test('many failure blocks never push the output past the budget', () => {
  const log = Array.from({ length: 200 }, (_, index) => `FAIL test ${index}: ${'x'.repeat(80)}`).join('\n');
  const excerpt = excerptFailures(log, 3_000);
  expect(excerpt.length).toBeLessThanOrEqual(3_000);
  expect(excerpt).toContain('FAIL test 0:');
  expect(excerpt).toContain('FAIL test 199:');
});

test('a small budget (many failing checks sharing 4 KB) still keeps the failure and the end, and a long line fits', () => {
  const log = [...numbered('pass', 100), `Error: ${'z'.repeat(400)}`, ...numbered('pass', 100), 'done'].join('\n');
  const excerpt = excerptFailures(log, 250);
  expect(excerpt.length).toBeLessThanOrEqual(250);
  expect(excerpt).toContain('Error: zzz');
  expect(excerpt.endsWith('done')).toBe(true);
});

test('output over budget only because of colour codes is returned whole without them', () => {
  expect(excerptFailures('a\n\u001b[31mFAIL\u001b[0m b\nc', 12)).toBe('a\nFAIL b\nc');
});

test('a log with no failure marker keeps its start and its end', () => {
  const excerpt = excerptFailures([...numbered('line', 2_000), 'done'].join('\n'), 1_500);
  expect(excerpt.startsWith('line 0\n')).toBe(true);
  expect(excerpt.endsWith('done')).toBe(true);
  expect(excerpt.length).toBeLessThanOrEqual(1_500);
});

test('passing summaries such as "0 failed" are not mistaken for failures', () => {
  const log = [...numbered('noise', 300), 'Tests  12 passed, 0 failed, 0 errors', ...numbered('noise', 300)].join('\n');
  expect(excerptFailures(log, 1_500)).not.toContain('0 failed');
});

test('a single very long line is cut and still within budget', () => {
  const excerpt = excerptFailures(`Error: ${'y'.repeat(50_000)}\nlast`, 1_000);
  expect(excerpt.length).toBeLessThanOrEqual(1_000);
  expect(excerpt.endsWith('last')).toBe(true);
});

test('one huge line without a newline keeps most of the budget rather than 300 characters', () => {
  const excerpt = excerptFailures('x'.repeat(30_000), 12_000);
  expect(excerpt.length).toBeGreaterThan(11_000);
  expect(excerpt.length).toBeLessThanOrEqual(12_000);
});

test('a runner verdict outranks the bare `Error:` lines a passing test of an error path prints', () => {
  const noisy = Array.from({ length: 20 }, (_, index) => [`Error: expected rejection ${index}`, ...numbered('pass', 10)]).flat();
  const excerpt = excerptFailures([...noisy, '--- FAIL: TestAddsTax (0.00s)', ...numbered('pass', 200)].join('\n'), 1_500);
  expect(excerpt).toContain('--- FAIL: TestAddsTax (0.00s)');
});

test('extractHighlights prefers runner verdicts, strips ANSI, falls back cleanly, and bounds results', () => {
  const vitest = [
    'Error: expected rejection during happy test',
    '\u001b[31mFAIL\u001b[0m src/a.test.ts > adds tax',
    'AssertionError: expected 12 to be 13',
    'FAIL src/a.test.ts > adds tax',
    '✗ src/b.test.ts > subtracts tax',
    'error TS2322: bad type',
    '--- FAIL: TestGo (0.01s)',
    'not ok 4 - extra',
  ].join('\n');
  expect(extractHighlights(vitest, 5)).toEqual([
    'FAIL src/a.test.ts > adds tax',
    'AssertionError: expected 12 to be 13',
    '✗ src/b.test.ts > subtracts tax',
    'error TS2322: bad type',
    '--- FAIL: TestGo (0.01s)',
  ]);
  expect(extractHighlights('noise\nError: missing config\nmore', 5)).toEqual(['Error: missing config']);
  expect(extractHighlights('… 12 lines omitted …\nfetcher broke\nsecond line', 2)).toEqual(['fetcher broke', 'second line']);
});
});

describe('defect-rounds', () => {
const blocked = (dispatchId: string, ...keys: string[]) => ({
  dispatchId, blockingKeys: new Set(keys), outcome: 'blocked' as const, stepName: 'review', lastError: 'Changes needed',
});

test('three primary reviews pause on a shared blocker even when other findings change', () => {
  const first = blocked('1', 'A', 'B');
  const second = blocked('2', 'B', 'C');
  expect(settleDefectRound('review', [], first)).toEqual({ settledIds: ['1'], hold: null });
  expect(settleDefectRound('review', [first], second)).toEqual({ settledIds: ['1', '2'], hold: null });
  expect(settleDefectRound('review', [first, second], second)).toEqual({ settledIds: ['1', '2'], hold: null });
  expect(settleDefectRound('review', [first, second], blocked('3', 'C', 'A', 'B'))).toEqual({
    settledIds: ['2', '3'],
    hold: {
      code: 'escalation_exhausted', reason: expect.stringMatching(/three reviews in a row.*root cause/u),
      detail: {
        code: 'escalation_exhausted', stepName: 'review', attempts: 3, lastError: 'Changes needed',
        repeatedClass: { lane: 'review', key: 'B' },
      },
    },
  });
});

test('A,B,A and pairwise overlaps continue, and a pass clears the lane', () => {
  const first = blocked('1', 'A');
  const second = blocked('2', 'B');
  expect(settleDefectRound('review', [first, second], blocked('3', 'A'))).toEqual({ settledIds: ['2', '3'], hold: null });
  expect(settleDefectRound('review', [blocked('1', 'A', 'B'), blocked('2', 'B', 'C')], blocked('3', 'C', 'A')).hold).toBeNull();
  expect(settleDefectRound('review', [first, blocked('2', 'A')], { outcome: 'passed' })).toEqual({ settledIds: [], hold: null });
});

test('a repeated command identifies the check without claiming identical defects', () => {
  const result = settleDefectRound('check', [blocked('1', 'X'), blocked('2', 'X')], {
    ...blocked('3', 'X'), stepName: 'merge', lastError: 'Command failed',
  });
  expect(result.hold).toMatchObject({
    reason: expect.stringMatching(/same check failed three times.*root cause/u),
    detail: { repeatedClass: { lane: 'check', key: 'X' } },
  });
});
});

describe('dual-review', () => {
test('dual-review callouts are taken in turn from each reviewer, attributed, a shared hunk kept once, capped at 5', () => {
  const a = { by: 'opus', items: [1, 2, 3, 4].map((n) => ({ file: `a${n}.ts`, note: 'a' })) };
  const b = { by: 'gpt', items: [{ file: 'a1.ts', note: 'dup' }, ...[1, 2, 3].map((n) => ({ file: `b${n}.ts`, note: 'b' }))] };
  const merged = mergeLookClosely([a, b]);
  expect(merged).toHaveLength(MOST_LOOK_CLOSELY);
  expect(merged.map(({ file, by }) => `${by}:${file}`)).toEqual(['opus:a1.ts', 'opus:a2.ts', 'gpt:b1.ts', 'opus:a3.ts', 'gpt:b2.ts']);
  expect(mergeLookClosely([{ by: 'x', items: [] }])).toEqual([]);
});

test('a merged summary leads with the most blocking reviewer, equals in owner order', () => {
  const of = (verdict: 'approve' | 'approve_with_fixes' | 'changes_needed' | 'needs_decision', summary: string) => ({ verdict, summary, findings: [] });
  expect(mergeRulings([of('approve', 'Approved.'), of('changes_needed', 'Fix the leak.')]))
    .toMatchObject({ primary: 1, verdict: 'changes_needed', summary: 'Fix the leak.\n\nApproved.' });
  expect(mergeRulings([of('approve', 'A'), of('changes_needed', 'B'), of('needs_decision', 'C')]).summary).toBe('C\n\nB\n\nA');
  expect(mergeRulings([of('approve', 'A'), of('approve_with_fixes', 'B'), of('approve', 'C')]).summary).toBe('B\n\nA\n\nC');
});

test('a review round keeps prior approvals still configured and runs only the rest; with every slot approved all review afresh', () => {
  const [a, b, c] = [{ runner: 'claude', model: 'a' }, { runner: 'codex', model: 'b' }, { runner: 'claude', model: 'c' }] as const;
  expect(reviewRound([], [a, b, c], 2)).toEqual({ kept: [], lanes: 2 });
  expect(reviewRound([a], [a, b, c], 2)).toEqual({ kept: [a], lanes: 1 });
  expect(reviewRound([c], [a, b], 2)).toEqual({ kept: [], lanes: 2 });
  expect(reviewRound([a, b], [a, b, c], 2)).toEqual({ kept: [], lanes: 2 });
  expect(reviewRound([a], [a], 2)).toEqual({ kept: [], lanes: 1 });
  expect(reviewRound([], [a, b, c], 3)).toEqual({ kept: [], lanes: 3 });
  expect(reviewRound([a, b], [a, b, c], 3)).toEqual({ kept: [a, b], lanes: 1 });
  expect(reviewRound([a, b, c], [a, b, c], 3)).toEqual({ kept: [], lanes: 3 });
});

test('runner-third-repeat-stop: a peer blocker counts once per merged review across restarts', async () => {
  const conn = testProject();
  const models = ['first', 'second', 'third'].map(model => ({ runner: 'claude' as const, model }));
  const { adapters, calls } = scriptedAdapters();
  const record = conn.prepare("UPDATE step_dispatches SET config_json = json_set(config_json, '$.defectKeys', json(?)) WHERE id = ?");
  const runner = () => testRunner(conn, { ...adapters, review: {
    async run(context) {
      const route = models[context.reserved?.length ?? 0]!;
      context.routed(route);
      const key = route.model === 'second' ? 'class:stale-read' : 'class:other-' + context.attempt;
      record.run(JSON.stringify([key]), context.dispatchId);
      return { outcome: 'succeeded', route, verdict: 'changes_needed' };
    },
  } });
  addSlice(conn, 's1');
  runner().start('s1', workflow('feature', {}, { review: { models, parallelModels: 3 }, repair: { max_retries: 4 } }));
  await runner().advance('s1');
  await runner().advance('s1');
  const first = runtimeRow(conn, 's1');
  expect(JSON.parse(String(first.settled_review_json))).toHaveLength(1);
  expect(loadReviewHistory(conn, String(first.run_id), models[0]!).previous?.defectKeys).toEqual(['class:other-1']);
  expect(await runner().run('s1')).toEqual({ status: 'held' });
  expect(calls).toEqual(['build', 'repair', 'repair']);
  // Side-by-side lanes share their round's number; only a genuine re-review reads as a second attempt.
  const events = conn.prepare(`SELECT json_extract(data_json, '$.attempt') AS attempt, json_extract(data_json, '$.lane') AS lane FROM pipeline_events
    WHERE kind = 'dispatch' AND json_extract(data_json, '$.step') = 'review' ORDER BY id`).all();
  expect(events).toEqual([1, 2, 3].flatMap((attempt) => [1, 2, 3].map((lane) => ({ attempt, lane }))));
  expect(sliceRow(conn, 's1')).toMatchObject({
    state: 'active', step: 'review',
    hold: { code: 'escalation_exhausted', detail: { repeatedClass: { lane: 'review', key: 'class:stale-read' } } },
  });
  expect(conn.prepare("SELECT count(*) AS n FROM pipeline_events WHERE kind = 'hold'").get()).toEqual({ n: 1 });
});
});

describe('playbook-steps', () => {
const attempt = (stepName: string, outcome: string | null, lane: number | null = null, round: string | null = lane === null ? null : 'r1') =>
  ({ stepName, outcome, endedAt: outcome === null ? null : 5, round, lane, sessionId: `s-${lane ?? 0}`, summary: `lane ${lane}` });
const open = { state: 'awaiting_gate', endedAt: null };
const ended = { state: 'completed', endedAt: 9 };

test('a round with a failed last lane and a succeeded peer reads succeeded, and its gate is the next step', () => {
  const attempts = [attempt('design', 'succeeded', 0), attempt('design', 'failed', 1), attempt('design', 'failed', 2)];
  expect(roundOf(attempts, 'design')).toHaveLength(3);
  expect(stepStatusOf(roundOf(attempts, 'design'), ended, false)).toBe('succeeded');
  expect(parkedStepName(open, ['design', 'approve'], attempts)).toBe('approve');
  expect(shownAttemptOf(roundOf(attempts, 'design'))?.sessionId).toBe('s-0');
});

test('a sent-back round with a failed peer, or a drained one, is unfinished and shows no attempt or records', () => {
  const sentBack = roundOf([attempt('design', 'revised', 0), attempt('design', 'failed', 1)], 'design');
  expect(stepStatusOf(sentBack, { state: 'running', endedAt: null }, false)).toBe('pending');
  expect(stepStatusOf(sentBack, { state: 'stopped', endedAt: 9 }, true)).toBe('waiting');
  expect(parkedStepName(open, ['design', 'approve'], sentBack)).toBe('design');
  expect(shownAttemptOf(sentBack)).toBeUndefined();
  expect(sentBack.map(keepsRecords)).toEqual([false, true]);
  const drained = roundOf([attempt('design', 'interrupted', 0), attempt('design', 'failed', 1)], 'design');
  expect(stepStatusOf(drained, { state: 'running', endedAt: null }, false)).toBe('pending');
  expect(stepStatusOf(drained, ended, false)).toBe('failed');
});

test('a round reads running while any lane is open, failed when every lane failed, and a reopened lane replaces its earlier attempt', () => {
  const running = [attempt('design', 'succeeded', 0), attempt('design', null, 1)];
  expect(stepStatusOf(roundOf(running, 'design'), { state: 'running', endedAt: null }, false)).toBe('running');
  const failed = [attempt('design', 'failed', 0), attempt('design', 'failed', 1)];
  expect(stepStatusOf(roundOf(failed, 'design'), ended, false)).toBe('failed');
  expect(parkedStepName(open, ['design'], failed)).toBe('design');
  const reopened = [attempt('design', 'interrupted', 0), attempt('design', 'succeeded', 1), attempt('design', 'succeeded', 0)];
  expect(roundOf(reopened, 'design').map((each) => each.outcome)).toEqual(['succeeded', 'succeeded']);
});

test('a single-model step has no lanes and reads from its latest attempt; an older round does not count', () => {
  const single = [attempt('design', 'failed'), attempt('design', 'succeeded')];
  expect(lanesOf(roundOf(single, 'design'))).toBeUndefined();
  expect(stepStatusOf(roundOf(single, 'design'), ended, false)).toBe('succeeded');
  const redo = [attempt('design', 'succeeded', 0), { ...attempt('design', 'failed', 0), round: 'r2' }];
  expect(stepStatusOf(roundOf(redo, 'design'), ended, false)).toBe('failed');
});

test('every lane is listed with its own state and session', () => {
  const lanes = lanesOf(roundOf([attempt('design', 'succeeded', 0), attempt('design', 'timeout', 1)], 'design'));
  expect(lanes?.map(({ lane, state, sessionId }) => [lane, state, sessionId])).toEqual([[0, 'succeeded', 's-0'], [1, 'failed', 's-1']]);
});
});
