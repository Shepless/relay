import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadWorkspaceRoadmap, parseSliceSpec } from '../roadmap/Roadmap';
import { saveMilestoneFiles, saveSliceFiles } from '../roadmap/RoadmapEdit';
import { sliceLinks } from '../roadmap/SliceSpec';
import type { RelayActions } from '../runtime/orchestration/relayActions';
import { callTool } from '../runtime/orchestration/tools';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import type { Session } from '../shared/contracts/journal';
import { planSliceSchema } from '../shared/contracts/plan';
import { traceActions } from './traceActions';

const PLAN = '## Outcome\n\nIt works.\n\n## Acceptance\n\n- [ ] It does it (proof: tests)\n\n## Tasks\n\n- [ ] One\n- [ ] Two\n- [ ] Three\n';

suite('A slice says what it came from', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  let lead: Session;
  let root: string;
  /** Where a slice stands, as the plan service would say: being built when named here. */
  let building: Set<string>;

  setup(async () => {
    world = new TestWorld();
    runtime = await world.start();
    lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic' });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-links-'));
    saveMilestoneFiles(root, { title: 'Scientific', status: 'active' });
    building = new Set();
    const plan = { get: () => ({ milestones: [{ id: 'M1' }, { id: 'M2' }] }) } as never;
    runtime.relayActions = {
      ...traceActions(runtime, plan, () => root),
      // (the plan service's own saveSlice, without the rest of the service: the same files are written)
      async saveSlice(_who, input) {
        const saved = saveSliceFiles(root, loadWorkspaceRoadmap(root), input, (specPath) => (building.has(specPath) ? 'building' : undefined));
        return 'problem' in saved ? { problem: saved.problem } : { problem: null, said: saved.specPath };
      },
    } as RelayActions;
    const trace = runtime.sliceRecords.trace;
    trace.ask({ project: root, milestone: 'M1', question: 'Does X fit?', mode: 'look' });
    trace.decide({ project: root, milestone: 'M1', sentence: 'Use X.', reason: 'It fits.' });
  });
  teardown(async () => {
    await world.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const call = (args: Record<string, unknown>) => callTool(runtime.tools, lead.id, 'slice_save', { milestone: 'M1', ...args });
  const save = async (args: Record<string, unknown>) => {
    const done = await call(args);
    assert.equal(done.isError, false, done.text);
    return done.text.trim();
  };
  const specOf = (specPath: string) => parseSliceSpec(fs.readFileSync(path.join(root, specPath), 'utf8'), 'p.md');
  const frontOf = (specPath: string) => /^---\n([\s\S]*?)\n---\n/.exec(fs.readFileSync(path.join(root, specPath), 'utf8'))?.[1] ?? '';

  test('link-kept: a decision, an investigation or both are kept in its front matter and in the plan view', async () => {
    const fromDecision = await save({ title: 'From a decision', kind: 'feature', plan: PLAN, from_decision: 'M1/d1' });
    assert.match(frontOf(fromDecision), /^from-decision: M1\/d1$/m);
    assert.deepEqual(sliceLinks(specOf(fromDecision)), { follows: null, reverts: null, fromDecision: 'M1/d1', kind: 'feature' });

    const fromQuestion = await save({ title: 'From a question', kind: 'feature', plan: PLAN, from_investigation: 'M1/i1' });
    assert.match(frontOf(fromQuestion), /^from-investigation: M1\/i1$/m);
    assert.doesNotMatch(frontOf(fromQuestion), /from-decision/);
    assert.deepEqual(sliceLinks(specOf(fromQuestion)), { follows: null, reverts: null, fromInvestigation: 'M1/i1', kind: 'feature' });

    const both = await save({ title: 'From both', kind: 'feature', plan: PLAN, from_decision: 'M1/d1', from_investigation: 'M1/i1' });
    const links = sliceLinks(specOf(both));
    assert.deepEqual([links.fromDecision, links.fromInvestigation], ['M1/d1', 'M1/i1']);
    // (the plan view's schema carries them)
    const row = planSliceSchema.pick({ fromDecision: true, fromInvestigation: true }).parse(links);
    assert.deepEqual(row, { fromDecision: 'M1/d1', fromInvestigation: 'M1/i1' });

    const plain = await save({ title: 'From nothing', kind: 'feature', plan: PLAN });
    assert.deepEqual(sliceLinks(specOf(plain)), { follows: null, reverts: null, kind: 'feature' });
  });

  test('link-checked: an id that is not this project\'s is refused with the ones there are, and nothing is written', async () => {
    const list = () => fs.readFileSync(path.join(root, '.relay/milestones/M1/roadmap.md'), 'utf8');
    const before = list();
    assert.match((await call({ title: 'Another', kind: 'feature', plan: PLAN, from_decision: 'M1/d9' })).text, /there is no decision "M1\/d9" in this project\. M1's decisions: M1\/d1/);
    assert.match((await call({ title: 'Another', kind: 'feature', plan: PLAN, from_decision: 'M1/i1' })).text, /there is no decision "M1\/i1"/);
    assert.match((await call({ title: 'Another', kind: 'feature', plan: PLAN, from_investigation: 'M1/d1' })).text, /there is no question "M1\/d1" in this project\. M1's questions: M1\/i1/);
    assert.match((await call({ title: 'Another', kind: 'feature', plan: PLAN, from_investigation: 'M2/i1' })).text, /there is no question "M2\/i1" in this project\. M2's questions: none/);
    assert.match((await call({ title: 'Another', kind: 'feature', plan: PLAN, from_decision: 'M1/d1', from_investigation: 'X9/i1' })).text, /there is no question "X9\/i1" in this project\. M1's questions: M1\/i1/);
    assert.equal(list(), before);
  });

  test('link-survives: a later save of the plan keeps the links, and they can be set on a slice being built', async () => {
    const specPath = await save({ title: 'Kept', kind: 'feature', plan: PLAN, from_decision: 'M1/d1' });
    await save({ slice: specPath, plan: PLAN.replace('One', 'One, first') });
    assert.equal(specOf(specPath).fromDecision, 'M1/d1');
    assert.match(fs.readFileSync(path.join(root, specPath), 'utf8'), /One, first/);

    building.add(specPath);
    await save({ slice: specPath, from_investigation: 'M1/i1' });
    const spec = specOf(specPath);
    assert.deepEqual([spec.fromDecision, spec.fromInvestigation, spec.kind], ['M1/d1', 'M1/i1', 'feature']);
    assert.match((await call({ slice: specPath, plan: PLAN })).text, /being worked on/);
  });
});
