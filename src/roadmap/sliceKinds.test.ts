import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import { kindGaps, SLICE_KINDS } from '../shared/sliceKinds';
import { loadWorkspaceRoadmap, parseSliceSpec } from './Roadmap';
import { saveMilestoneFiles, saveSliceFiles, withFront } from './RoadmapEdit';
import { sliceLinks } from './SliceSpec';
import { PLAN_TOOLS } from '../runtime/orchestration/planTools';

const plan = (check: string, tasks: number) => `## Outcome\n\nIt works.\n\n## Acceptance\n\n- [ ] It does it (${check})\n\n## Tasks\n\n${Array.from({ length: tasks }, (_, n) => `- [ ] Step ${n + 1}`).join('\n')}\n`;

suite('Slice kinds', () => {
  test('the least each kind needs', () => {
    const spec = (kind: string | null, tasks: number) => ({ acceptance: [{ kind }], tasks: Array.from({ length: tasks }) });
    assert.deepStrictEqual(SLICE_KINDS, ['feature', 'bug', 'tidy', 'chore']);
    assert.deepStrictEqual(kindGaps('feature', spec('tests', 3)), []);
    assert.deepStrictEqual(kindGaps('feature', spec('product', 3)), []);
    assert.match(kindGaps('feature', spec('hand', 3)).join(), /tests or in the product/);
    assert.match(kindGaps('feature', spec('tests', 2)).join(), /three tasks \(it has 2\)/);
    assert.match(kindGaps('bug', spec('product', 1)).join(), /proved by tests/);
    assert.match(kindGaps('tidy', spec(null, 1)).join(), /proved by tests/);
    assert.deepStrictEqual(kindGaps('chore', spec('hand', 1)), []);
    assert.deepStrictEqual(kindGaps(null, spec(null, 1)), []);
  });

  test('withFront sets or replaces a key', () => {
    assert.strictEqual(withFront('# A\n', { kind: 'bug' }), '---\nkind: bug\n---\n# A\n');
    assert.strictEqual(withFront('---\nkind: bug\nfollows: x.md\n---\n# A\n', { kind: 'chore' }), '---\nfollows: x.md\nkind: chore\n---\n# A\n');
  });

  test('saving: kind needed by the tool, its minimum, kept, changed', async () => {
    const tool = PLAN_TOOLS.find((candidate) => candidate.name === 'slice_save');
    const refused = await tool?.run({} as never, 'x', { milestone: 'M1', title: 'T', plan: plan('proof: tests', 3) } as never);
    assert.ok(refused && !refused.ok && /feature, bug, tidy, chore/.test(String(refused.detail)));

    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-kinds-'));
    try {
      saveMilestoneFiles(root, { title: 'Scientific', status: 'active' });
      const load = () => loadWorkspaceRoadmap(root);
      const none = () => undefined;
      const problemOf = (made: object) => ('problem' in made ? made.problem : '');
      assert.match(String(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', title: 'F', kind: 'feature', plan: plan('proof: tests', 2) }, none))), /a feature needs three tasks \(it has 2\)/);
      assert.match(String(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', title: 'F', kind: 'feature', plan: plan('proof: by hand', 3) }, none))), /a feature needs a check proved by tests or in the product/);
      assert.match(String(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', title: 'B', kind: 'bug', plan: plan('proof: in the product', 1) }, none))), /a bug needs a check proved by tests/);
      const chore = saveSliceFiles(root, load(), { milestone: 'M1', title: 'C', kind: 'chore', plan: plan('proof: by hand', 1) }, none);
      assert.ok(!('problem' in chore));
      const file = nodePath.join(root, (chore as { specPath: string }).specPath);
      assert.match(fs.readFileSync(file, 'utf8'), /^---\nkind: chore\n---\n/);

      // kept through a later save of its plan, and in the plan view
      const specPath = (chore as { specPath: string }).specPath;
      assert.ok(!('problem' in saveSliceFiles(root, load(), { milestone: 'M1', slice: specPath, plan: plan('proof: by hand', 2) }, none)));
      const spec = parseSliceSpec(fs.readFileSync(file, 'utf8'), 'p.md');
      assert.deepStrictEqual(sliceLinks(spec), { follows: null, reverts: null, kind: 'chore' });

      // changed with only slice and kind; refused when the plan lacks what the new kind needs
      assert.match(String(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', slice: specPath, kind: 'bug' }, none))), /a bug needs a check proved by tests/);
      assert.ok(!('problem' in saveSliceFiles(root, load(), { milestone: 'M1', slice: specPath, plan: plan('proof: tests', 2) }, none)));
      assert.ok(!('problem' in saveSliceFiles(root, load(), { milestone: 'M1', slice: specPath, kind: 'bug' }, none)));
      assert.strictEqual(parseSliceSpec(fs.readFileSync(file, 'utf8'), 'p.md').kind, 'bug');

      // a slice from before kinds has none and can still be saved without one
      const old = nodePath.join(root, '.relay/milestones/M1/09-old.md');
      fs.writeFileSync(old, plan('proof: by hand', 1));
      fs.appendFileSync(nodePath.join(root, '.relay/milestones/M1/roadmap.md'), '- [ ] `09-old.md` Old\n');
      assert.strictEqual(sliceLinks(parseSliceSpec(fs.readFileSync(old, 'utf8'), 'p.md')).kind, null);
      assert.ok(!('problem' in saveSliceFiles(root, load(), { milestone: 'M1', slice: '09-old.md', plan: plan('proof: by hand', 1) }, none)));
      assert.ok(parseSliceSpec('---\nkind: epic\n---\n# x\n', 'p.md').errors.some((error) => /epic/.test(error)));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
