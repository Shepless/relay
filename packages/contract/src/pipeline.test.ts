import { expect, test } from 'vitest';
import {
  allowedStepOutputs,
  annotateParallelDispatches,
  BUILT_IN_WORKFLOW_SLUGS,
  DEFAULT_WORKFLOW_TEMPLATES,
  isModelStepType,
  MERGE_PHASES,
  MERGE_REPAIR_STEP_NAMES,
  RECOVERY_STEPS,
  RESERVED_STEP_NAMES,
  RETIRED_RECOVERY_STEP_NAMES,
  REVIEW_VERDICTS,
  SLICE_KINDS,
  type ReviewVerdict,
  withoutRepeatedSlots,
  workflowMerges,
  workflowProblemDetails,
  workflowProblems,
  type WorkflowDefinition,
  type WorkflowStep,
} from './index';
import { workflowDefinition } from './rpc/common';
import { validateToolArgs } from './tool-schemas';

const { feature, research, release, architecture, ui_design: ui } = DEFAULT_WORKFLOW_TEMPLATES;
const step = (workflow: WorkflowDefinition, name: string): WorkflowStep => workflow.steps.find((s) => s.step_name === name)!;
const without = (workflow: WorkflowDefinition, name: string): WorkflowStep[] => workflow.steps.filter((s) => s.step_name !== name);

test('all nine built-in workflows validate, and only the delivery ones merge', () => {
  expect([...BUILT_IN_WORKFLOW_SLUGS]).toEqual(['feature', 'bugfix', 'docs', 'revert', 'quick', 'research', 'architecture', 'ui_design', 'release']);
  expect([...SLICE_KINDS]).toEqual(['feature', 'bugfix', 'docs', 'revert']);
  expect(Object.keys(DEFAULT_WORKFLOW_TEMPLATES)).toEqual([...BUILT_IN_WORKFLOW_SLUGS]);
  for (const slug of BUILT_IN_WORKFLOW_SLUGS) {
    const workflow = DEFAULT_WORKFLOW_TEMPLATES[slug];
    expect(workflow.slug, slug).toBe(slug);
    expect(workflowProblems(workflow), slug).toEqual([]);
    expect(workflowMerges(workflow), slug).toBe(workflow.kind === 'delivery');
    for (const each of workflow.steps) {
      expect(each, `${slug}/${each.step_name}`).not.toHaveProperty('role');
      expect(['knowledge', 'post_release_verify']).not.toContain(each.step_name);
      if (isModelStepType(each.step_type)) expect(each).toMatchObject({ timeout_ms: null, idle_timeout_ms: 1_200_000 });
      else {
        const minutes: Record<string, number> = { verify: 20, merge: 20, publish: 30, human_gate: 1440, release_gate: 1440 };
        expect(each).toMatchObject({ timeout_ms: minutes[each.step_name]! * 60_000, idle_timeout_ms: null });
      }
      // release notes are deterministic, so only the other model steps carry a craft brief
      if (isModelStepType(each.step_type) && slug !== 'release') expect(each.brief?.trim(), `${slug}/${each.step_name}`).toBeTruthy();
    }
  }
  // an optional step ships disabled, so a toggle keeps its models
  expect(step(feature, 'human_gate').enabled).toBe(false);
  // built-in review steps enforce clear Engineering Standards violations introduced in the diff as blocking findings
  for (const workflow of [feature, DEFAULT_WORKFLOW_TEMPLATES.bugfix]) {
    const brief = step(workflow, 'review').brief ?? '';
    expect(brief).toMatch(/Engineering Standards violations introduced in the diff/);
    for (const clause of [
      'duplicated helpers or components',
      'leaked I/O or wall clocks in pure code',
      'silent caps or truncation',
      'invented jargon in user-facing copy',
      'brittle style or mock test assertions',
      'a clear Engineering Standards violation introduced in the diff',
    ]) expect(brief).toContain(clause);
    expect(brief).toMatch(/"must"/);
  }
  // a delivery workflow checks inside its merge step, so no built-in one carries a command step
  expect(Object.values(DEFAULT_WORKFLOW_TEMPLATES).filter((each) => each.kind === 'delivery').flatMap((each) => each.steps.filter((s) => s.step_type === 'command'))).toEqual([]);
});

test('Quick task builds, repairs once and merges without an AI review, without a separate check step', () => {
  const { quick } = DEFAULT_WORKFLOW_TEMPLATES;
  expect(quick.steps.map((each) => each.step_name)).toEqual(['build', 'repair', 'merge']);
  expect(quick).toMatchObject({ kind: 'delivery', onFailure: 'repair_only' });
  expect(step(quick, 'repair').max_retries).toBe(1);
});

test('a step\'s allowed outputs follow its type, then its workflow kind and whether it has a worktree', () => {
  expect(allowedStepOutputs('delivery', 'review')).toEqual(['verdict']);
  expect(allowedStepOutputs('thinking', 'repair')).toEqual(['code']);
  expect(allowedStepOutputs('delivery', 'agent')).toEqual(['code', 'report', 'design', 'slices', 'none']);
  expect(allowedStepOutputs('thinking', 'agent', true)).toEqual(['report', 'design', 'slices', 'code', 'none']);
  expect(allowedStepOutputs('thinking', 'agent', false)).toEqual(['report', 'design', 'slices', 'none']);
  expect(allowedStepOutputs('release', 'agent', false)).toEqual(['report', 'none']);
});

test('the four review verdicts are stated once, and repeated model slots are told apart by runner, model, effort and speed', () => {
  const verdicts: readonly ReviewVerdict[] = REVIEW_VERDICTS;
  expect(verdicts).toEqual(['approve', 'approve_with_fixes', 'changes_needed', 'needs_decision']);
  const slots = [{ runner: 'claude', model: 'opus' }, { runner: 'claude', model: 'opus', effort: 'high' }, { runner: 'claude', model: 'opus' }] as const;
  expect(withoutRepeatedSlots(slots)).toEqual([slots[0], slots[1]]);
});

test('a step is refused when routed the wrong way, with bad models or with bad limits, and a role is accepted but never required', () => {
  const agent: WorkflowStep = {
    step_name: 'investigate', step_type: 'agent', role: ' ', adapter: 'merge-queue', enabled: true,
    models: [{ runner: 'claude', model: 'opus' }, { runner: 'claude', model: 'opus' }, { runner: 'Bad Runner!', model: '' }],
    max_retries: -1, timeout_ms: 0, idle_timeout_ms: 1.5, token_or_cost_cap: Infinity,
  };
  const gate: WorkflowStep = { ...agent, step_name: 'gate', step_type: 'gate', role: 'reviewer', adapter: '', models: [{ runner: 'codex', model: 'x' }], max_retries: 0, timeout_ms: 1, idle_timeout_ms: null, token_or_cost_cap: 1 };
  expect(workflowProblems({ ...research, steps: [agent, gate] })).toEqual([
    'investigate: must not name an adapter', 'investigate: model 2: invalid runner Bad Runner!', 'investigate: model 2: needs a model',
    'investigate: models must not repeat', 'investigate: max_retries must be a whole number of 0 or more', 'investigate: timeout_ms must be null or a whole number above 0',
    'investigate: idle_timeout_ms must be null or a whole number above 0', 'investigate: token_or_cost_cap must be a finite number above 0',
    'gate: needs an adapter', 'gate: must not list models',
  ]);
});

test('checkBeforeMerge is a merge-step switch: refused elsewhere, optional (on) on merge, accepted by the RPC and tool schemas', () => {
  const withMerge = (change: object): WorkflowDefinition => ({ ...feature, steps: feature.steps.map((each) => (each.step_type === 'merge' || each.step_name === 'review' ? { ...each, ...change } : each)) });
  expect(workflowProblems(withMerge({ checkBeforeMerge: false }))).toEqual(['review: only a merge step can check before merging']);
  expect(step(feature, 'merge')).not.toHaveProperty('checkBeforeMerge');
  const plain: WorkflowDefinition = { ...feature };
  delete (plain as { builtIn?: boolean }).builtIn;
  const merge = (checkBeforeMerge: boolean): WorkflowDefinition => ({ ...plain, steps: feature.steps.map((each) => (each.step_type === 'merge' ? { ...each, checkBeforeMerge } : each)) });
  for (const value of [true, false]) {
    expect(workflowProblems(merge(value))).toEqual([]);
    expect(workflowDefinition.parse(merge(value)).steps.find((each) => each.step_type === 'merge')?.checkBeforeMerge).toBe(value);
    const toolStep = { step_name: 'merge', step_type: 'merge', enabled: true, models: [], max_retries: 3, adapter: 'merge-queue', checkBeforeMerge: value };
    expect(validateToolArgs('workflow', { action: 'save', workflow: { slug: 'x', title: 'X', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', steps: [toolStep] } })).toBeNull();
  }
  expect(workflowDefinition.safeParse(plain).ok).toBe(true);
  expect(workflowDefinition.safeParse(merge('no' as unknown as boolean)).ok).toBe(false);
});

test('parallelModels: 1 anywhere, 2 or 3 only on review steps and read-only thinking steps', () => {
  const withStep = (workflow: WorkflowDefinition, name: string, change: object): WorkflowDefinition =>
    ({ ...workflow, steps: workflow.steps.map((each) => (each.step_name === name ? { ...each, ...change } : each)) });
  const refused = (name: string) => [`${name}: parallelModels is 1, 2 or 3, and above 1 only on a review step or a thinking step that outputs a report, slices or nothing`];
  for (const width of [1, 2, 3] as const) {
    expect(workflowProblems(withStep(feature, 'review', { parallelModels: width })), `review ${width}`).toEqual([]);
    for (const output of ['report', 'slices', 'none'] as const) expect(workflowProblems(withStep(research, 'investigate', { parallelModels: width, output })), `${output} ${width}`).toEqual([]);
    expect(workflowProblems(withStep(research, 'investigate', { parallelModels: width, output: undefined })), `default ${width}`).toEqual([]);
  }
  // a thinking workflow with a worktree may review, and its code-writing step stays at one
  const worktree: WorkflowDefinition = { ...research, usesWorktree: true };
  expect(workflowProblems(withStep(worktree, 'investigate', { parallelModels: 3, output: 'code' }))).toEqual(refused('investigate'));
  expect(workflowProblems(withStep(worktree, 'investigate', { parallelModels: 1, output: 'code' }))).toEqual([]);
  expect(workflowProblems(withStep(ui, 'design', { parallelModels: 2 }))).toEqual(refused('design'));
  expect(workflowProblems(withStep(ui, 'design', { parallelModels: 1 }))).toEqual([]);
  // delivery model steps other than review, and every non-model step
  for (const name of ['build', 'repair', 'merge']) expect(workflowProblems(withStep(feature, name, { parallelModels: 2 })), name).toEqual(refused(name));
  expect(workflowProblems(withStep(feature, 'human_gate', { parallelModels: 3 }))).toEqual(refused('human_gate'));
  expect(workflowProblems(withStep(release, release.steps[0]!.step_name, { parallelModels: 2 }))).toEqual(refused(release.steps[0]!.step_name));
  // the width itself is bounded
  expect(workflowProblems(withStep(feature, 'review', { parallelModels: 4 }))).toEqual(refused('review'));
  expect(workflowProblems(withStep(feature, 'review', { parallelModels: 0 }))).toEqual(refused('review'));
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
    { ...step(release, 'verify'), step_name: 'test', brief: 'Run it.', output: 'none' },
  )).toEqual([
    'investigate: brief must be at most 4000 characters', 'investigate: only a review step gives a verdict',
    'review: brief must not be blank (omit it for none)', 'review: a review step\'s output is its verdict',
    'odd: unknown output essay', 'test: must not have a brief', 'test: must not name an output',
  ]);
  expect(workflowProblems({ ...research, steps: [{ ...investigate, output: 'code' }, { ...step(feature, 'repair'), step_name: 'fix', output: 'report' }] })).toEqual([
    'investigate: code output requires a worktree', 'fix: a repair step only outputs code', 'only a delivery workflow may have a repair step',
  ]);
  expect(workflowProblems({ ...feature, steps: feature.steps.map((s) => (s.step_name === 'build' ? { ...s, output: 'code' } : s)) })).toEqual([]);
});

test('the onFailure policy, the fields and the step list are checked whatever the kind', () => {
  const noRepair = without(feature, 'repair');
  expect(workflowProblems({ ...feature, slug: 'Feature!', title: ' ', steps: noRepair })).toEqual([
    'slug "Feature!" must be lowercase letters, digits, _ or -', 'needs a title', 'onFailure repair_then_replan needs an enabled repair step',
  ]);
  expect(workflowProblems({ ...research, onFailure: 'repair_then_replan', steps: [...research.steps, { ...step(feature, 'repair'), enabled: false }] })).toEqual([
    'onFailure repair_then_replan needs an enabled repair step', 'only a delivery workflow may have a repair step', 'only a delivery workflow may repair or replan',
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
    'a delivery workflow needs an enabled merge step', 'a delivery workflow must not publish or gate a release', 'a delivery workflow command step can only run project checks',
  ]);
  expect(workflowProblems({ ...research, steps: [...research.steps, merge] })).toEqual(['a thinking workflow never merges or publishes']);
  expect(workflowProblems({ ...architecture, steps: [...architecture.steps, step(release, 'release_gate'), step(feature, 'human_gate')] })).toEqual([
    'a thinking workflow cannot use a release gate',
  ]);
});

test('a release runs on the main checkout and publishes exactly once, after its gate', () => {
  const [notes, verify, gate, publish] = release.steps as WorkflowStep[];
  expect(workflowProblems({ ...release, usesWorktree: true, steps: [notes!, verify!, publish!, gate!] })).toEqual([
    'a release workflow runs on the main checkout, not a worktree', 'an enabled release-gate step must come before the publish step',
  ]);
  expect(workflowProblems({ ...release, steps: [notes!, gate!, publish!, { ...publish!, step_name: 'publish2' }] })).toEqual([
    'a release workflow needs exactly one enabled release-publish command step',
  ]);
  expect(workflowProblems({ ...release, steps: [notes!, { ...gate!, enabled: false }, publish!, step(feature, 'merge')] })).toEqual([
    'a release workflow never merges', 'an enabled release-gate step must come before the publish step',
  ]);
});

test('a release needs an enabled notes step before its gate and its publish', () => {
  const [notes, verify, gate, publish] = release.steps as WorkflowStep[];
  const missing = ['a release workflow needs an enabled release_notes agent step before the release-gate and publish steps, and no agent step after them'];
  const late = { ...notes!, step_name: 'late_notes' };
  for (const steps of [
    [verify!, gate!, publish!], [{ ...notes!, enabled: false }, gate!, publish!], [gate!, publish!, notes!], [gate!, notes!, publish!],
    // an earlier notes step does not excuse a later one
    [notes!, gate!, late, publish!], [notes!, gate!, publish!, late],
  ]) {
    expect(workflowProblems({ ...release, steps })).toEqual(missing);
  }
});

test('a release never repairs, reviews or asks a human gate, and a model step there only reports', () => {
  expect(workflowProblems({
    ...release, onFailure: 'repair_only',
    steps: [{ ...release.steps[0]!, output: 'slices' }, step(feature, 'review'), step(feature, 'human_gate'), step(feature, 'repair'), ...release.steps.slice(1)],
  })).toEqual([
    'release_notes: a release step only outputs a report or none',
    'only a delivery workflow may have a repair step', 'only a delivery workflow may repair or replan',
    'a release workflow cannot run a review step', 'a release workflow uses a release gate, not a human gate',
  ]);
});

test('a step may never take one of the engine\'s reserved recovery names, and problems carry typed codes alongside their messages', () => {
  expect([...RESERVED_STEP_NAMES]).toEqual(['resolve_conflict', 'check_repair', 'post_rebase_repair', 'replan', 'rebase_repair']);
  expect(RECOVERY_STEPS).toEqual({ resolveConflict: 'resolve_conflict', checkRepair: 'check_repair', postRebaseRepair: 'post_rebase_repair', replan: 'replan' });
  expect([...RETIRED_RECOVERY_STEP_NAMES]).toEqual(['rebase_repair']);
  expect([...MERGE_REPAIR_STEP_NAMES]).toEqual(['check_repair', 'post_rebase_repair', 'rebase_repair']);
  expect([...MERGE_PHASES]).toEqual(['queued', 'checking', 'batch_checking', 'rebasing', 'rechecking', 'landing', 'pushing', 'opening_pr']);
  for (const name of RESERVED_STEP_NAMES) {
    const workflow = { ...research, steps: research.steps.map((s, i) => (i === 0 ? { ...s, step_name: name } : s)) };
    expect(workflowProblemDetails(workflow)).toEqual([{ code: 'step_name_reserved', step: name, message: `${name}: step name is reserved for Relay's own recovery steps` }]);
  }
  const slotted = { ...research, steps: [{ ...step(research, 'investigate'), models: [{ runner: 'claude', model: ' ' }], brief: 'x'.repeat(4001) }] };
  expect(workflowProblemDetails(slotted).map((found) => ({ ...found, message: undefined }))).toEqual([
    { code: 'model_needed', step: 'investigate', index: 0 },
    { code: 'brief_too_long', step: 'investigate', max: 4000 },
  ]);
  expect(workflowProblemDetails({ ...research, onFailure: 'repair_only' }).find((found) => found.code === 'repair_required')).toMatchObject({ policy: 'repair_only' });
});

/** Dispatches of one run, oldest first: `[stepName, roundKey, laneIndex]`; `placed` answers each as `[round, lane, laneCount]`. */
const placed = (...rows: [string, string | null, number | null][]) =>
  annotateParallelDispatches(rows.map(([stepName, roundKey, laneIndex], i) => ({ runId: 'run', stepName, dispatchId: `d${i}`, roundKey, laneIndex })))
    .map(({ round, lane, laneCount }) => (lane === undefined ? [round] : [round, lane, laneCount]));

test('single-model attempts and untagged legacy rows number rounds as attempts, without lanes', () => {
  expect(placed(['build', null, null], ['review', null, null], ['build', null, null], ['review', null, null], ['build', null, null]))
    .toEqual([[1], [1], [2], [2], [3]]);
});

test('parallel rounds number by logical round and lanes by slot, across re-reviews, fallbacks and interleaved steps', () => {
  expect(placed(['review', 'a', 0], ['review', 'a', 1])).toEqual([[1, 1, 2], [1, 2, 2]]);
  expect(placed(
    ['review', 'a', 0], ['review', 'a', 1], ['review', 'a', 2], ['review', 'a', 1], // lane 2 crashed: its fallback keeps the slot
    ['repair', null, null], ['review', 'b', 2], // one dissenter re-reviews
    ['repair', null, null], ['review', 'c', 0], ['review', 'c', 2],
  )).toEqual([[1, 1, 3], [1, 2, 3], [1, 3, 3], [1, 2, 3], [1], [2], [2], [3, 1, 2], [3, 3, 2]]);
  // A lone lane that fell back is still no parallel round.
  expect(placed(['review', 'a', 0], ['review', 'a', 0])).toEqual([[1], [1]]);
});

test('each run numbers its own rounds', () => {
  const rows = ['one', 'two'].map((runId) => ({ runId, stepName: 'build', dispatchId: runId }));
  expect(annotateParallelDispatches(rows).map((row) => row.round)).toEqual([1, 1]);
});

test('every workflow kind takes a Checks step, which a delivery workflow runs before its merge and only for project checks', () => {
  const checks = step(release, 'verify');
  const merge = step(feature, 'merge');
  const delivery = (...tail: WorkflowStep[]) => workflowProblems({ ...feature, steps: [...without(feature, 'merge'), ...tail] });
  expect(delivery(checks, merge)).toEqual([]);
  expect(delivery(merge, checks)).toEqual(['the merge step must be the last step']);
  expect(delivery({ ...checks, adapter: 'shell' }, merge)).toEqual(['a delivery workflow command step can only run project checks']);
  expect(workflowProblems({ ...research, steps: [...research.steps, checks] })).toEqual([]);
  expect(workflowProblems(release)).toEqual([]);
});

test('only Checks and merge steps pick checks by name, as a non-empty list of different valid names', () => {
  const merge = step(feature, 'merge');
  const checks = step(release, 'verify');
  const withSteps = (...tail: WorkflowStep[]): WorkflowDefinition => ({ ...feature, steps: [...without(feature, 'merge'), ...tail] });
  const picked = withSteps({ ...checks, checkNames: ['lint'] }, { ...merge, checkNames: ['unit', 'e2e'] });
  expect(workflowProblems(picked)).toEqual([]);
  const plain: WorkflowDefinition = { ...picked };
  delete (plain as { builtIn?: boolean }).builtIn;
  expect(workflowDefinition.parse(plain).steps.at(-1)?.checkNames).toEqual(['unit', 'e2e']);
  const toolStep = { step_name: 'merge', step_type: 'merge', enabled: true, models: [], max_retries: 3, adapter: 'merge-queue', checkNames: ['unit'] };
  expect(validateToolArgs('workflow', { action: 'save', workflow: { slug: 'x', title: 'X', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', steps: [toolStep] } })).toBeNull();
  for (const checkNames of [[], [' '], ['no spaces'], ['a'.repeat(33)], ['lint', ' Lint ']]) {
    expect(workflowProblemDetails(withSteps({ ...merge, checkNames })).map((found) => found.code), JSON.stringify(checkNames)).toEqual(['check_names_invalid']);
  }
  expect(workflowProblems({ ...feature, steps: feature.steps.map((each) => (each.step_name === 'review' ? { ...each, checkNames: ['lint'] } : each)) }))
    .toEqual(['review: only a Checks or merge step can pick checks by name']);
});
