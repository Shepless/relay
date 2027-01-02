import { describe, expect, test } from 'vitest';
import {
  allowedStepOutputs,
  annotateParallelDispatches,
  BUILT_IN_WORKFLOW_SLUGS,
  type CronSchedule,
  DEFAULT_WORKFLOW_TEMPLATES,
  ENGINEERING_LIMITS,
  type EngineeringStandard,
  engineeringStandards,
  formatCheckLabel,
  isModelStepType,
  isValidCron,
  matchesCron,
  MAX_PROJECT_CHECKS,
  MERGE_PHASES,
  MERGE_REPAIR_STEP_NAMES,
  nextCronRun,
  normalizeCheckCwd,
  normalizeCheckName,
  normalizeProjectChecks,
  parseCron,
  type ProjectCheck,
  readPlan,
  RECOVERY_STEPS,
  renderEngineeringStandards,
  RESERVED_STEP_NAMES,
  RETIRED_RECOVERY_STEP_NAMES,
  REVIEW_VERDICTS,
  type ReviewVerdict,
  SchemaError,
  selectChecksForDiff,
  selectProjectChecks,
  SLICE_KINDS,
  type SubsystemOwner,
  subsystemOwners,
  TOOL_REGISTRY,
  validatePlan,
  withoutRepeatedSlots,
  type WorkflowDefinition,
  workflowMerges,
  workflowProblemDetails,
  workflowProblems,
  type WorkflowStep,
} from '../src/index';
import { workflowDefinition } from '../src/rpc/common';
import { validateToolArgs } from '../src/tool-schemas';

describe('pipeline', () => {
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
    // a delivery workflow checks inside its merge step, so no built-in one carries a command step
    expect(Object.values(DEFAULT_WORKFLOW_TEMPLATES).filter((each) => each.kind === 'delivery').flatMap((each) => each.steps.filter((s) => s.step_type === 'command'))).toEqual([]);
    {
      const { quick } = DEFAULT_WORKFLOW_TEMPLATES;
      expect(quick.steps.map((each) => each.step_name)).toEqual(['build', 'repair', 'merge']);
      expect(quick).toMatchObject({ kind: 'delivery', onFailure: 'repair_only' });
      expect(step(quick, 'repair').max_retries).toBe(1);
    }
  });

  test('a step is refused when routed the wrong way, badly limited or given a reserved recovery name', () => {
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
    {
      const verdicts: readonly ReviewVerdict[] = REVIEW_VERDICTS;
      expect(verdicts).toEqual(['approve', 'approve_with_fixes', 'changes_needed', 'needs_decision']);
      const slots = [{ runner: 'claude', model: 'opus' }, { runner: 'claude', model: 'opus', effort: 'high' }, { runner: 'claude', model: 'opus' }] as const;
      expect(withoutRepeatedSlots(slots)).toEqual([slots[0], slots[1]]);
    }
    {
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
    }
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

  test('a step\'s allowed outputs, brief and output follow its type, workflow kind and worktree', () => {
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
    {
      expect(allowedStepOutputs('delivery', 'review')).toEqual(['verdict']);
      expect(allowedStepOutputs('thinking', 'repair')).toEqual(['code']);
      expect(allowedStepOutputs('delivery', 'agent')).toEqual(['code', 'report', 'design', 'slices', 'none']);
      expect(allowedStepOutputs('thinking', 'agent', true)).toEqual(['report', 'design', 'slices', 'code', 'none']);
      expect(allowedStepOutputs('thinking', 'agent', false)).toEqual(['report', 'design', 'slices', 'none']);
      expect(allowedStepOutputs('release', 'agent', false)).toEqual(['report', 'none']);
    }
  });

  test('the step list, onFailure policy, merge and release steps must fit the workflow kind', () => {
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
    {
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
    }
    {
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
      {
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
      }
      {
        expect(workflowProblems({
          ...release, onFailure: 'repair_only',
          steps: [{ ...release.steps[0]!, output: 'slices' }, step(feature, 'review'), step(feature, 'human_gate'), step(feature, 'repair'), ...release.steps.slice(1)],
        })).toEqual([
          'release_notes: a release step only outputs a report or none',
          'only a delivery workflow may have a repair step', 'only a delivery workflow may repair or replan',
          'a release workflow cannot run a review step', 'a release workflow uses a release gate, not a human gate',
        ]);
      }
    }
  });

  /** Dispatches of one run, oldest first: `[stepName, roundKey, laneIndex]`; `placed` answers each as `[round, lane, laneCount]`. */
  const placed = (...rows: [string, string | null, number | null][]) =>
    annotateParallelDispatches(rows.map(([stepName, roundKey, laneIndex], i) => ({ runId: 'run', stepName, dispatchId: `d${i}`, roundKey, laneIndex })))
      .map(({ round, lane, laneCount }) => (lane === undefined ? [round] : [round, lane, laneCount]));

  test('rounds number per run: single attempts without lanes, parallel rounds by logical round and slot', () => {
    expect(placed(['review', 'a', 0], ['review', 'a', 1])).toEqual([[1, 1, 2], [1, 2, 2]]);
    expect(placed(
      ['review', 'a', 0], ['review', 'a', 1], ['review', 'a', 2], ['review', 'a', 1], // lane 2 crashed: its fallback keeps the slot
      ['repair', null, null], ['review', 'b', 2], // one dissenter re-reviews
      ['repair', null, null], ['review', 'c', 0], ['review', 'c', 2],
    )).toEqual([[1, 1, 3], [1, 2, 3], [1, 3, 3], [1, 2, 3], [1], [2], [2], [3, 1, 2], [3, 3, 2]]);
    // A lone lane that fell back is still no parallel round.
    expect(placed(['review', 'a', 0], ['review', 'a', 0])).toEqual([[1], [1]]);
    {
      expect(placed(['build', null, null], ['review', null, null], ['build', null, null], ['review', null, null], ['build', null, null]))
        .toEqual([[1], [1], [2], [2], [3]]);
    }
    {
      const rows = ['one', 'two'].map((runId) => ({ runId, stepName: 'build', dispatchId: runId }));
      expect(annotateParallelDispatches(rows).map((row) => row.round)).toEqual([1, 1]);
    }
  });

  test('check settings sit only on Checks and merge steps, and Checks run before a delivery merge', () => {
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
    {
      const checks = step(release, 'verify');
      const merge = step(feature, 'merge');
      const delivery = (...tail: WorkflowStep[]) => workflowProblems({ ...feature, steps: [...without(feature, 'merge'), ...tail] });
      expect(delivery(checks, merge)).toEqual([]);
      expect(delivery(merge, checks)).toEqual(['the merge step must be the last step']);
      expect(delivery({ ...checks, adapter: 'shell' }, merge)).toEqual(['a delivery workflow command step can only run project checks']);
      expect(workflowProblems({ ...research, steps: [...research.steps, checks] })).toEqual([]);
      expect(workflowProblems(release)).toEqual([]);
    }
    {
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
    }
  });
});

describe('plan-parser', () => {
  const plan = (...lines: string[]): string => lines.join('\n');

  const VALID = plan(
    '<!-- Written by Relay from its store. -->', '---', 'kind: feature', '---', '# M40/04a · Plan validation', '',
    '## Outcome', 'Plans are validated in one place.', '', 'Simpler because: reuses the one plan parser.', '',
    '## Acceptance',
    '- [ ] Proofs are read (proof: tests | id: proofs)',
    '- [x] Owner sees it (proof: in the product | id: seen)',
    '## Tasks', '- [ ] Write it', '- [ ] Export it',
  );

  test('readPlan reads checks and an outcome free of title and frontmatter lines', () => {
    const read = readPlan(VALID.replace(/\n/g, '\r\n'));
    expect(read.checkItems).toEqual([
      { id: 'proofs', text: 'Proofs are read', proof: 'tests' },
      { id: 'seen', text: 'Owner sees it', proof: 'in the product' },
    ]);
    expect([...read.checks]).toEqual([['proofs', 'Proofs are read'], ['seen', 'Owner sees it']]);
    expect(read.hasOutcomeSection).toBe(true);
    {
      const read = readPlan(VALID);
      expect(read.outcome).toBe('Plans are validated in one place.\n\nSimpler because: reuses the one plan parser.');
      expect(read.outcomeLine).toBe('Plans are validated in one place.');
    }
    const other = readPlan('## Outcome\nShare one parser. More detail.\n## Tasks\n- [ ] Write it\n- [X] Export it\n## Risks\nNone known.');
    expect(other).toMatchObject({ outcomeLine: 'Share one parser.', tasks: ['Write it', 'Export it'], extraSections: [{ heading: 'Risks', body: 'None known.' }] });
    expect(readPlan('# T2/01 · Title\n\nDocs-only placeholder.').outcome).toBe('Docs-only placeholder.');
    expect(readPlan(`## Outcome\n${'x'.repeat(200)}`).outcomeLine).toBe(`${'x'.repeat(139)}…`);
  });

  test('validatePlan accepts the canonical plan, the slice tool template included, and rejects each departure', () => {
    expect(validatePlan(VALID)).toEqual({ ok: true, checks: 2, tasks: 2 });
    expect(validatePlan(VALID.replace(/\n/g, '\r\n'))).toEqual({ ok: true, checks: 2, tasks: 2 });
    {
      const errorsOf = (text: string): readonly string[] => {
        const result = validatePlan(text);
        return result.ok ? [] : result.errors;
      };
      // No `## Outcome`, or an empty one.
      expect(errorsOf(VALID.replace('## Outcome', '## Summary'))).toEqual([expect.stringContaining('## Outcome')]);
      expect(errorsOf(VALID.replace('Plans are validated in one place.\n\nSimpler because: reuses the one plan parser.', '') + '\nSimpler because: x'))
        .toEqual([expect.stringContaining('## Outcome')]);
      // A `## Checks` numbered list parses to 0 checks (the T2/03 failure) and includes the checkbox example.
      const numbered = VALID.replace('## Acceptance', '## Checks')
        .replace('- [ ] Proofs are read', '1. Proofs are read').replace('- [x] Owner sees it', '2. Owner sees it');
      expect(errorsOf(numbered)).toEqual([expect.stringContaining('- [ ] <check> (proof: <how shown> | id: <id>)')]);
      // Plain bullets or numbered lines under `## Acceptance` / `## Tasks` are flagged explicitly.
      expect(errorsOf(VALID.replace('- [ ] Proofs are read', '- Proofs are read')))
        .toEqual([expect.stringContaining('## Acceptance')]);
      expect(errorsOf(VALID.replace('- [ ] Write it', '1. Write it')))
        .toEqual([expect.stringContaining('## Tasks')]);
      // An indented sub-bullet under a checkbox is detail, not a loose item.
      expect(validatePlan(VALID.replace('- [ ] Write it', '- [ ] Write it\n  - detail'))).toMatchObject({ ok: true });
      expect(errorsOf(VALID.replace('- [ ] Proofs are read', '1. Proofs are read').replace('- [x] Owner sees it', '2. Owner sees it'))).toEqual([
        expect.stringContaining('- [ ] <check> (proof: <how shown> | id: <id>)'),
        expect.stringContaining('## Acceptance'),
      ]);
      // Items without `(proof: ... | id: ...)` are not checks.
      expect(errorsOf(VALID.replace(/ \(proof: [^)]*\)/g, ''))).toEqual([expect.stringContaining('at least one'), expect.stringContaining('fix: "- [ ] Proofs are read"')]);
      // A malformed checkbox is reported even beside a good one, not dropped.
      for (const line of [
        '- [ ] No proof', '- [ ] Blank id (proof: tests | id:   )', '- [ ] Blank proof (proof:   | id: blank)', '- [ ] (proof: tests | id: bare)',
        '-[ ] No space (proof: tests | id: tight)', '  - [ ] Indented (proof: tests | id:  )',
      ]) {
        expect(errorsOf(VALID.replace('## Tasks', `${line}\n## Tasks`)), line).toContainEqual(expect.stringContaining(JSON.stringify(line.trim())));
      }
      // Trailing spaces and an indented detail checkbox are fine.
      expect(validatePlan(VALID.replace('id: proofs)', 'id: proofs)  \n  - [ ] detail'))).toMatchObject({ ok: true, checks: 2 });
      // Missing or empty `Simpler because:`.
      expect(errorsOf(VALID.replace('Simpler because: reuses the one plan parser.', 'It reuses the parser.'))).toEqual([expect.stringContaining('Simpler because:')]);
      expect(errorsOf(VALID.replace('Simpler because: reuses the one plan parser.', 'Simpler because:'))).toEqual([expect.stringContaining('Simpler because:')]);
      // Duplicate check ids.
      expect(errorsOf(VALID.replace('id: seen', 'id: proofs'))).toEqual(['Check ids must be unique; repeated: proofs.']);
    }
    {
      const description = TOOL_REGISTRY.slice?.description ?? '';
      expect(validatePlan(description)).toEqual({ ok: true, checks: 3, tasks: 1 });
      expect(readPlan(description).checkItems.map((check) => check.proof)).toEqual(['tests', 'check', 'review']);
    }
  });
});

describe('checks', () => {

  describe('selectChecksForDiff', () => {
    const root: ProjectCheck = { cwd: '.', command: 'lint root' };
    const game: ProjectCheck = { cwd: 'game', command: 'npm run lint' };
    const fetcher: ProjectCheck = { cwd: 'ticket fetcher', command: 'npm test' };
    const select = (checks: ProjectCheck[], files?: string[]) => selectChecksForDiff(checks, files);

    test('a diff inside one folder is scoped to it; shared, unknown or lone-check diffs run everything', () => {
      expect(select([], ['a.ts'])).toEqual({ selected: [], skipped: [], reason: 'none' });
      expect(select([game], ['elsewhere/a.ts'])).toEqual({ selected: [game], skipped: [], reason: 'single' });
      for (const files of [undefined, []]) expect(select([game, fetcher], files)).toEqual({ selected: [game, fetcher], skipped: [], reason: 'unknown_diff' });
      expect(select([root, game, fetcher], ['./ticket fetcher/src/a.test.ts', 'ticket fetcher/b.ts'])).toEqual({ selected: [root, fetcher], skipped: [game], reason: 'scoped' });
      {
        for (const shared of ['package.json', '.github/workflows/ci.yml', 'shared/utils.ts', 'gameplay/a.ts']) {
          expect(select([game, fetcher], ['game/a.ts', shared]), shared).toMatchObject({ selected: [game, fetcher], skipped: [], reason: 'shared_files' });
        }
        expect(select([root, { cwd: '.', command: 'other' }], ['a.ts'])).toMatchObject({ reason: 'shared_files' });
      }
    });
  });

  test('check folders, names and lists are normalized or refused, and a step that names checks runs only those', () => {
    expect(normalizeCheckName(' Unit-1 ')).toEqual({ ok: true, name: 'unit-1' });
    expect(normalizeCheckName('  ')).toEqual({ ok: true, name: null });
    for (const name of ['two words', '-lead', '_lead', 'a/b', 'a'.repeat(33)]) expect(normalizeProjectChecks([{ command: 'a', name }]).ok, name).toBe(false);
    expect(normalizeProjectChecks([{ command: 'a', name: ' Unit-1 ' }, { command: 'b', name: null }])).toStrictEqual({
      ok: true, checks: [{ cwd: '.', command: 'a', name: 'unit-1' }, { cwd: '.', command: 'b' }],
    });
    {
      const checks: ProjectCheck[] = [{ cwd: '.', command: 'lint', name: 'lint' }, { cwd: '.', command: 'other' }, { cwd: 'web', command: 'test', name: 'unit' }];
      expect(selectProjectChecks(checks)).toEqual(checks);
      expect(selectProjectChecks(checks, [])).toEqual(checks);
      expect(selectProjectChecks(checks, [' Unit ', 'LINT'])).toEqual([checks[0], checks[2]]);
      expect(selectProjectChecks(checks, ['e2e'])).toEqual([]);
    }
    {
      for (const [raw, cwd] of [[undefined, '.'], ['', '.'], ['./game/', 'game'], ['ticket fetcher', 'ticket fetcher'], ['a/./b', 'a/b']] as const) {
        expect(normalizeCheckCwd(raw), String(raw)).toEqual({ ok: true, cwd });
      }
      for (const raw of ['/abs', '..', 'a/../b', 'a\\b', 'a\0b', 'a//b']) expect(normalizeCheckCwd(raw), raw).toMatchObject({ ok: false });
      {
        const result = normalizeProjectChecks([{ command: ' npm test ' }, { cwd: './ticket fetcher/', command: 'npm test' }]);
        expect(result).toEqual({ ok: true, checks: [{ cwd: '.', command: 'npm test' }, { cwd: 'ticket fetcher', command: 'npm test' }] });
        expect(result.ok && result.checks.map(formatCheckLabel)).toEqual(['npm test', 'ticket fetcher: npm test']);
        for (const inputs of [
          [{ command: '  ' }], [{ cwd: '../x', command: 'true' }], [{ command: 'true' }, { cwd: '.', command: 'true' }],
          Array.from({ length: MAX_PROJECT_CHECKS + 1 }, (_, i) => ({ command: `c${i}` })),
        ]) expect(normalizeProjectChecks(inputs)).toMatchObject({ ok: false });
      }
    }
  });
});

describe('cron', () => {
  const schedule = (expression: string): CronSchedule => {
    const parsed = parseCron(expression);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.schedule;
  };
  const at = (iso: string): number => Date.parse(iso);
  const next = (expression: string, after: string): string => new Date(nextCronRun(schedule(expression), at(after))).toISOString();

  test('cron expressions parse or are rejected, and match by UTC minute', () => {
    const parsed = schedule('*/20 8-10,22 1,15 */6 7');
    expect([...parsed.minutes]).toEqual([0, 20, 40]);
    expect([...parsed.hours]).toEqual([8, 9, 10, 22]);
    expect([...parsed.daysOfMonth]).toEqual([1, 15]);
    expect([...parsed.months]).toEqual([1, 7]);
    expect([...parsed.daysOfWeek]).toEqual([0]);
    expect([...schedule('5/25 0 1 1 5-7').minutes]).toEqual([5, 30, 55]);
    expect([...schedule('0 0 * * 5-7').daysOfWeek].sort()).toEqual([0, 5, 6]);
    expect(isValidCron('  0 0 29 2 *  ')).toBe(true);
    {
      const cases: readonly [string, string][] = [
        ['', 'got 0'],
        ['* * * *', 'expected 5 fields'],
        ['* * * * * *', 'expected 5 fields'],
        ['60 * * * *', 'minute: "60" is outside 0-59'],
        ['* 24 * * *', 'hour: "24"'],
        ['* * 0 * *', 'day-of-month: "0"'],
        ['* * * 13 *', 'month: "13"'],
        ['* * * * 8', 'day-of-week: "8"'],
        ['*/0 * * * *', 'step must be at least 1'],
        ['*/2/3 * * * *', 'more than one step'],
        ['10-5 * * * *', 'runs backwards'],
        ['1-2-3 * * * *', 'not a valid range'],
        ['a * * * *', '"a" is not a number'],
        ['1,,2 * * * *', 'minute: "" is not a number'],
        ['0 0 31 2 *', 'never fires'],
        ['0 0 31 2,4,6,9,11 *', 'never fires'],
      ];
      for (const [expression, message] of cases) {
        const result = parseCron(expression);
        expect(result.ok, expression).toBe(false);
        expect(result.ok ? '' : result.error, expression).toContain(message);
      }
      expect(isValidCron('0 0 31 2 *')).toBe(false);
      // Feb 31 is unreachable by date, but POSIX ORs a restricted weekday with it, so it still fires.
      expect(isValidCron('0 0 31 2 1')).toBe(true);
    }
    {
      const every = schedule('30 14 * * *');
      expect(matchesCron(every, at('2026-12-10T14:30:59.999Z'))).toBe(true);
      expect(matchesCron(every, at('2026-12-10T14:31:00Z'))).toBe(false);
      expect(matchesCron(every, at('2026-12-10T15:30:00Z'))).toBe(false);
      {
        // 2026-12-01 is a Tuesday.
        const either = schedule('0 0 1 * 1');
        expect(matchesCron(either, at('2026-12-01T00:00:00Z'))).toBe(true);
        expect(matchesCron(either, at('2026-12-07T00:00:00Z'))).toBe(true);
        expect(matchesCron(either, at('2026-12-08T00:00:00Z'))).toBe(false);
        const both = schedule('0 0 */2 * 1');
        expect(matchesCron(both, at('2026-12-07T00:00:00Z'))).toBe(true);
        expect(matchesCron(both, at('2026-12-14T00:00:00Z'))).toBe(false);
      }
    }
  });

  test('nextCronRun is strictly after the instant and finds rare leap days', () => {
    expect(next('* * * * *', '2026-12-10T10:00:00.000Z')).toBe('2026-12-10T10:01:00.000Z');
    expect(next('*/15 * * * *', '2026-12-10T10:14:59.999Z')).toBe('2026-12-10T10:15:00.000Z');
    expect(next('0 9 * * *', '2026-12-10T09:00:00Z')).toBe('2026-12-11T09:00:00.000Z');
    expect(next('0 0 1 * *', '2026-12-10T10:00:00Z')).toBe('2027-01-01T00:00:00.000Z');
    expect(next('59 23 31 12 *', '2026-12-31T23:59:00Z')).toBe('2027-12-31T23:59:00.000Z');
    expect(next('0 0 31 * *', '2026-01-31T00:00:00Z')).toBe('2026-03-31T00:00:00.000Z');
    expect(next('0 12 * 6 1', '2026-12-10T00:00:00Z')).toBe('2027-06-07T12:00:00.000Z');
    {
      expect(next('0 0 29 2 *', '2026-03-01T00:00:00Z')).toBe('2028-02-29T00:00:00.000Z');
      expect(next('0 0 29 2 *', '2096-03-01T00:00:00Z')).toBe('2104-02-29T00:00:00.000Z');
      expect(next('30 6 28 2 *', '2027-12-01T00:00:00Z')).toBe('2028-02-28T06:30:00.000Z');
      expect(next('0 0 29 2 */2', '2032-03-01T00:00:00Z')).toBe('2048-02-29T00:00:00.000Z');
      expect(next('0 0 29 2 */7', '2088-03-01T00:00:00Z')).toBe('2128-02-29T00:00:00.000Z');
      expect(next('0 0 */30 2 1', '2027-02-02T00:00:00Z')).toBe('2038-02-01T00:00:00.000Z');
      expect(next('0 0 29 2 *', '2028-02-28T23:59:59Z')).toBe('2028-02-29T00:00:00.000Z');
    }
  });

  test('nextCronRun stays under 1 ms of CPU for the worst-case 40-year search', () => {
    const worst = schedule('0 0 29 2 */7');
    const from = at('2088-03-01T00:00:00Z');
    nextCronRun(worst, from);
    // CPU time, so waiting for a busy host's cores is not counted; the cheapest batch, so a collector pause is not either.
    const batchMs = Array.from({ length: 5 }, () => {
      const started = process.cpuUsage();
      for (let i = 0; i < 20; i++) nextCronRun(worst, from);
      const { user, system } = process.cpuUsage(started);
      return (user + system) / 1000;
    });
    expect(Math.min(...batchMs) / 20).toBeLessThan(1);
  });
});

describe('engineering', () => {
  test('standards-meter counts the complete escaped host and project table once', () => {
    const host: EngineeringStandard = { do: 'a\\|b', dont: '<x>' };
    const local = { do: '**one**', dont: '[two] & `three`' };
    const markdown = [
      '| Do | Don’t |', '| --- | --- |',
      String.raw`| a\\\|b | \<x\> |`,
      '| \\*\\*one\\*\\* | \\[two\\] \\& \\`three\\` |',
    ].join('\n');
    expect(renderEngineeringStandards([host], [local])).toEqual({ markdown, tokens: Math.ceil(markdown.length / 4), warning: false });
    expect(renderEngineeringStandards([], [])).toEqual({ markdown: '', tokens: 0, warning: false });

    // Header plus eight 496-character rows is exactly 999 tokens. One escaped pipe crosses the threshold.
    const boundary = { do: 'a'.repeat(244), dont: 'b'.repeat(244) };
    const seven = Array.from({ length: 7 }, () => boundary);
    expect(renderEngineeringStandards(seven, [boundary])).toMatchObject({ tokens: 999, warning: false });
    expect(renderEngineeringStandards(seven, [{ ...boundary, do: '|' + boundary.do.slice(1) }]))
      .toMatchObject({ tokens: 1_000, warning: true });

    const full = { do: 'a'.repeat(ENGINEERING_LIMITS.cell), dont: 'b'.repeat(ENGINEERING_LIMITS.cell) };
    const rows = Array.from({ length: ENGINEERING_LIMITS.standards }, () => full);
    const large = renderEngineeringStandards(rows, [local]);
    expect(large.warning).toBe(true);
    expect(large.markdown.split('\n')).toHaveLength(rows.length + 3);
    expect(large.tokens).toBe(Math.ceil(large.markdown.length / 4));
    expect(() => renderEngineeringStandards([...rows, local], [])).toThrow(SchemaError);
    for (const value of [' ', 'a\nb', 'a\rb', 'a\u2028b', full.do + 'a']) {
      expect(engineeringStandards.safeParse([{ ...host, dont: value }]).ok).toBe(false);
    }
    expect(engineeringStandards.safeParse(rows.map(() => ({ do: '界'.repeat(full.do.length), dont: '界'.repeat(full.dont.length) }))).ok).toBe(false);
  });

  test('owner-validation accepts literal calls and imports and rejects unsafe or ambiguous definitions', () => {
    const root = { path: 'src/', forbiddenPatterns: ['fetch(', 'Date.now()', 'Math.random()', 'new Date()', 'import node:fs'] };
    const owner: SubsystemOwner = {
      id: 'db', job: 'Database connections', paths: ['src/core/', 'tools/setup.ts'],
      protectedPatterns: ['new DatabaseSync(', 'db.connect('], pureRoots: [root],
    };
    const valid = (changes: Record<string, unknown>) => subsystemOwners.safeParse([{ ...owner, ...changes }]).ok;
    expect(subsystemOwners.parse([owner])).toEqual([owner]);
    for (const path of ['', '/src/', 'C:/src/', 'C:\\src', '../src/', 'a/../b/', 'a//b', '.git/config', './src/', 'a\0b']) {
      expect(valid({ paths: ['src/', path] }), path).toBe(false);
      expect(valid({ pureRoots: [{ ...root, path }] }), path).toBe(false);
    }
    const hyphenated = 'import ' + 'a-'.repeat(75) + 'b';
    expect(valid({ protectedPatterns: [hyphenated] })).toBe(true);
    for (const value of ['', '.*', '/foo/i', 'a..b(', 'fetch(x)', 'import ', 'import fs.*', 'import ---', hyphenated + ';', 'new (']) {
      expect(valid({ protectedPatterns: [value] }), value).toBe(false);
      expect(valid({ pureRoots: [{ ...root, forbiddenPatterns: [value] }] }), value).toBe(false);
    }
    for (const changes of [
      { id: '' }, { job: ' ' }, { paths: [] }, { paths: ['a', 'a'] }, { protectedPatterns: [] },
      { pureRoots: [{ ...root, forbiddenPatterns: [] }] }, { counts: [0] },
    ]) expect(valid(changes)).toBe(false);
    // The database holds 256 bytes of a job, so 120 characters of non-English text do not all fit.
    expect(valid({ job: '界'.repeat(85) })).toBe(true);
    expect(valid({ job: '界'.repeat(86) })).toBe(false);
    expect(valid({ job: 'j'.repeat(120) })).toBe(true);
    expect(valid({ id: '界'.repeat(43) })).toBe(false);
    for (const changes of [{ job: 'Other' }, { id: 'other' }]) {
      expect(subsystemOwners.safeParse([owner, { ...owner, ...changes }]).ok).toBe(false);
    }
  });
});
