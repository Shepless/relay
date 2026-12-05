import * as assert from 'node:assert/strict';
import type { PlanData, PlanList, PlanSpec } from '../../shared/planData';
import type { Runtime } from '../Runtime';
import { TestWorld } from '../testing/harness';

const P = '/proj-real';
const T0 = 1_000_000_000_000;

const spec = (path: string): PlanSpec => ({
  path, problem: null, title: `Title ${path}`, milestone: null, slice: null, issue: null, agreedHash: null, lanes: [], reviewers: [], follows: null, reverts: null, restoreData: null,
  outcome: null, bodyHash: '', errors: [], checks: [], tasks: [], front: '', body: '', revision: 1, createdAt: T0, updatedAt: T0,
});
const list = (id: string, files: string[]): PlanList => ({
  path: `.relay/milestones/${id}/roadmap.md`, problem: null, present: true, title: id, milestone: null, ownTitle: null, plannedSlices: null, errors: [],
  slices: files.map((file, i) => ({ sliceId: '', specFile: file, title: file, checked: false, depends: [], lanes: [], line: i + 1, lead: '', lineText: `- [ ] ${file}` })), tail: '',
});

suite('the efficiency query over a plan saved by the plan store', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const m12 = '.relay/milestones/M12/a.md';
  const side = '.relay/milestones/side-requests/s.md';

  setup(async () => {
    world = new TestWorld();
    runtime = await world.start();
    const data: PlanData = {
      project: { hasRoadmap: true, problem: null, title: 'P', updated: null, head: '', errors: [] },
      milestones: [{ id: 'M12', title: 'Efficiency', status: null, subRoadmap: null, meta: {}, summary: [], line: 1, section: '' }],
      lists: [list('M12', ['a.md', 'b.md']), list('side-requests', ['s.md'])],
      specs: [spec(m12), spec('.relay/milestones/M12/b.md'), spec(side)],
    };
    runtime.planRows.write(P, data, (listPath, file) => listPath.replace(/[^/]*$/, file));
    const core = runtime['core'];
    for (const [id, path] of [['a', m12], ['s', side]]) {
      core.run('INSERT INTO slices (id, project, spec_path, state, run_id, merged_at, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)', id, runtime.planRows.keyOf(P), path, 'done', T0 + 1, T0, T0);
    }
  });
  teardown(() => world.shutdown());

  test('real-plan-rows: a merged slice counts in its milestone, out of the planned two', () => {
    const rows = runtime.sliceRecords.efficiency.milestones();
    assert.deepEqual(rows.map((r) => [r.milestoneId, r.name, r.slicesMerged, r.allMerged]), [['M12', 'Efficiency', 1, false]]);
  });

  test('real-plan-report: the report lists the slice with its spec path, and its usage answers', () => {
    const { efficiency } = runtime.sliceRecords;
    assert.deepEqual(efficiency.report('M12')?.slices.map((s) => [s.sliceId, s.specPath]), [['a', m12]]);
    assert.equal(efficiency.slice(m12)?.sliceId, 'a');
  });

  test('side-requests-kept: a side request is in no milestone row but its usage answers', () => {
    const { efficiency } = runtime.sliceRecords;
    assert.ok(!efficiency.milestones().some((r) => r.milestoneId === 'side-requests'));
    assert.equal(efficiency.slice(side)?.sliceId, 's');
  });
});
