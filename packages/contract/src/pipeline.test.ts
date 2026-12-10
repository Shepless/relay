import { expect, test } from 'vitest';
import {
  BUILT_IN_WORKFLOW_SLUGS,
  DEFAULT_WORKFLOW_TEMPLATES,
  REVIEW_VERDICTS,
  SLICE_KINDS,
  type ReviewVerdict,
  withoutRepeatedSlots,
  workflowMerges,
  workflowProblems,
  type WorkflowDefinition,
  type WorkflowStep,
} from './index';

const { feature, research, release } = DEFAULT_WORKFLOW_TEMPLATES;
const step = (workflow: WorkflowDefinition, name: string): WorkflowStep => workflow.steps.find((s) => s.step_name === name)!;
const without = (workflow: WorkflowDefinition, name: string): WorkflowStep[] => workflow.steps.filter((s) => s.step_name !== name);

test('all eight built-in workflows validate, and only the delivery ones merge', () => {
  expect([...BUILT_IN_WORKFLOW_SLUGS]).toEqual(['feature', 'bugfix', 'docs', 'revert', 'research', 'architecture', 'ui_design', 'release']);
  expect([...SLICE_KINDS]).toEqual(['feature', 'bugfix', 'docs', 'revert']);
  expect(Object.keys(DEFAULT_WORKFLOW_TEMPLATES)).toEqual([...BUILT_IN_WORKFLOW_SLUGS]);
  for (const slug of BUILT_IN_WORKFLOW_SLUGS) {
    const workflow = DEFAULT_WORKFLOW_TEMPLATES[slug];
    expect(workflow.slug, slug).toBe(slug);
    expect(workflowProblems(workflow), slug).toEqual([]);
    expect(workflowMerges(workflow), slug).toBe(workflow.kind === 'delivery');
  }
  // optional steps ship disabled, so a toggle keeps their models
  expect([step(feature, 'knowledge'), step(feature, 'human_gate'), step(release, 'post_release_verify')].map((s) => s.enabled)).toEqual([false, false, false]);
});

test('the four review verdicts are stated once, and repeated model slots are told apart by runner, model, effort and speed', () => {
  const verdicts: readonly ReviewVerdict[] = REVIEW_VERDICTS;
  expect(verdicts).toEqual(['approve', 'approve_with_fixes', 'changes_needed', 'needs_decision']);
  const slots = [{ runner: 'claude', model: 'opus' }, { runner: 'claude', model: 'opus', effort: 'high' }, { runner: 'claude', model: 'opus' }] as const;
  expect(withoutRepeatedSlots(slots)).toEqual([slots[0], slots[1]]);
});

test('a step is refused when routed the wrong way, with bad models or with bad limits', () => {
  const agent: WorkflowStep = {
    step_name: 'investigate', step_type: 'agent', role: ' ', adapter: 'merge-queue', enabled: true,
    models: [{ runner: 'claude', model: 'opus' }, { runner: 'claude', model: 'opus' }, { runner: 'Bad Runner!', model: '' }],
    max_retries: -1, timeout_ms: 0, idle_timeout_ms: 1.5, token_or_cost_cap: Infinity,
  };
  const gate: WorkflowStep = { ...agent, step_name: 'gate', step_type: 'gate', role: 'reviewer', adapter: '', models: [{ runner: 'codex', model: 'x' }], max_retries: 0, timeout_ms: 1, idle_timeout_ms: null, token_or_cost_cap: 1 };
  expect(workflowProblems({ ...research, steps: [agent, gate] })).toEqual([
    'investigate: needs a role', 'investigate: must not name an adapter', 'investigate: model 2: invalid runner Bad Runner!', 'investigate: model 2: needs a model',
    'investigate: models must not repeat', 'investigate: max_retries must be a whole number of 0 or more', 'investigate: timeout_ms must be a whole number above 0',
    'investigate: idle_timeout_ms must be null or a whole number above 0', 'investigate: token_or_cost_cap must be a finite number above 0',
    'gate: must not name a role', 'gate: needs an adapter', 'gate: must not list models',
  ]);
});

test('a playbook brief and output sit only on model steps: a bounded brief, a known output, and a verdict on a review step alone', () => {
  const investigate = step(research, 'investigate');
  const review = step(feature, 'review');
  const problems = (...steps: WorkflowStep[]) => workflowProblems({ ...research, steps });
  expect(problems({ ...investigate, brief: 'x'.repeat(4000), output: 'slices' }, { ...review, output: 'verdict' })).toEqual([]);
  expect(problems(
    { ...investigate, brief: 'x'.repeat(4001), output: 'verdict' },
    { ...review, brief: ' ', output: 'report' },
    { ...investigate, step_name: 'odd', output: 'essay' as NonNullable<WorkflowStep['output']> },
    { ...step(feature, 'test'), brief: 'Run it.', output: 'none' },
  )).toEqual([
    'investigate: brief must be at most 4000 characters', 'investigate: only a review step gives a verdict',
    'review: brief must not be blank (omit it for none)', 'review: a review step\'s output is its verdict',
    'odd: unknown output essay', 'test: must not have a brief', 'test: must not name an output',
  ]);
});

test('the onFailure policy, the fields and the step list are checked whatever the kind', () => {
  const noRepair = without(feature, 'repair');
  expect(workflowProblems({ ...feature, slug: 'Feature!', title: ' ', steps: noRepair })).toEqual([
    'slug "Feature!" must be lowercase letters, digits, _ or -', 'needs a title', 'onFailure repair_then_replan needs an enabled repair step',
  ]);
  expect(workflowProblems({ ...research, onFailure: 'repair_then_replan', steps: [...research.steps, { ...step(feature, 'repair'), enabled: false }] })).toEqual([
    'onFailure repair_then_replan needs an enabled repair step', 'only a delivery workflow may replan',
  ]);
  const disabled = research.steps.map((s) => ({ ...s, enabled: false }));
  expect(workflowProblems({ ...research, steps: [...disabled, ...disabled] })).toEqual(['a workflow needs at least one enabled step', 'step names must be unique']);
  const repair = step(feature, 'repair');
  expect(workflowProblems({ ...feature, steps: [repair, { ...repair, step_name: 'repair2' }, ...noRepair] })).toEqual(['a workflow has at most one repair step']);
});

test('delivery builds in a worktree and ends in its one merge; thinking never merges or publishes', () => {
  const merge = step(feature, 'merge');
  const publish = step(release, 'publish');
  expect(workflowProblems({ ...feature, usesWorktree: false, steps: [merge, ...without(feature, 'merge')] })).toEqual([
    'a delivery workflow builds in a worktree', 'the merge step must be the last step',
  ]);
  expect(workflowProblems({ ...feature, steps: [...without(feature, 'merge'), publish, { ...merge, enabled: false }] })).toEqual([
    'a delivery workflow needs an enabled merge step', 'a delivery workflow must not publish or gate a release',
  ]);
  expect(workflowProblems({ ...research, steps: [...research.steps, merge] })).toEqual(['a thinking workflow never merges or publishes']);
});

test('a release runs on the main checkout and publishes exactly once, after its gate', () => {
  const [notes, verify, gate, publish, after] = release.steps as WorkflowStep[];
  expect(workflowProblems({ ...release, usesWorktree: true, steps: [notes!, verify!, publish!, gate!, after!] })).toEqual([
    'a release workflow runs on the main checkout, not a worktree', 'an enabled release-gate step must come before the publish step',
  ]);
  expect(workflowProblems({ ...release, steps: [notes!, gate!, publish!, { ...publish!, step_name: 'publish2' }] })).toEqual([
    'a release workflow needs exactly one enabled release-publish command step',
  ]);
  expect(workflowProblems({ ...release, steps: [notes!, { ...gate!, enabled: false }, publish!, step(feature, 'merge')] })).toEqual([
    'a release workflow never merges', 'an enabled release-gate step must come before the publish step',
  ]);
});
