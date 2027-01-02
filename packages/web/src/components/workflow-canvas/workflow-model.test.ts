import { DEFAULT_WORKFLOW_TEMPLATES, FAILURE_POLICIES, isModelStepType, workflowProblemDetails, workflowProblems, type WorkflowDefinition, type WorkflowStep } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import {
  applyWorkflowEdit, formatWorkflowProblems, insertWorkflowStep, layoutWorkflow, moveWorkflowStep, parseLimitMinutes, removeWorkflowStep, renameWorkflowStep, reorderStepModels, slugify, stepLimits, stepNameProblem, checkSummary, stepPalette, PALETTE_TITLE,
} from './workflow-model';
import { STEP_OUTPUT } from './step-output';

const TEMPLATES: readonly WorkflowDefinition[] = Object.values(DEFAULT_WORKFLOW_TEMPLATES);
const SLOTS = [{ runner: 'claude', model: 'opus' }, { runner: 'codex', model: 'gpt-5.5' }, { runner: 'agy', model: 'gemini' }];
const withModels = (workflow: WorkflowDefinition, count: number): WorkflowDefinition => ({
  ...workflow,
  steps: workflow.steps.map((step) => (isModelStepType(step.step_type) ? { ...step, models: SLOTS.slice(0, count) } : step)),
});
const step = (workflow: WorkflowDefinition, name: string): WorkflowStep => workflow.steps.find((each) => each.step_name === name) as WorkflowStep;
const FEATURE = DEFAULT_WORKFLOW_TEMPLATES.feature;

test('every built-in, under every onFailure its kind allows and with 0 to 3 models a step, lays out with no two nodes overlapping and Repair below the spine', () => {
  let layouts = 0;
  for (const template of TEMPLATES) {
    const policies = FAILURE_POLICIES.filter((policy) => template.kind === 'delivery' || policy !== 'repair_then_replan');
    for (const onFailure of policies) {
      for (const count of [0, 1, 3]) {
        const { nodes } = layoutWorkflow(withModels({ ...template, onFailure }, count));
        const overlaps = nodes.flatMap((a, i) =>
          nodes.slice(i + 1).filter((b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height).map((b) => `${a.id} × ${b.id}`),
        );
        expect(overlaps, `${template.slug} / ${onFailure} / ${count} models`).toEqual([]);
        const repair = nodes.find((node) => node.kind === 'step' && node.step === 'repair');
        const spineBottom = Math.max(...nodes.filter((node) => node.step !== 'repair' && node.kind !== 'escalation').map((node) => node.y + node.height));
        if (repair !== undefined) {
          expect(repair.y).toBeGreaterThan(spineBottom);
          expect(nodes.some((node) => node.kind === 'escalation')).toBe(true);
        }
        layouts += 1;
      }
    }
  }
  expect(layouts).toBe(9 * 2 * 3 + 5 * 1 * 3); // five delivery built-ins also take repair_then_replan
  expect(layoutWorkflow(FEATURE)).toEqual(layoutWorkflow(FEATURE)); // deterministic
});

test('Repair hangs under the last check (else the step) before it, and under pause_owner the fails edge goes to the owner instead', () => {
  const { nodes, edges } = layoutWorkflow(FEATURE);
  const at = (id: string) => nodes.find((node) => node.id === id);
  expect(at('step:repair')?.x).toBe(at('step:review')?.x);
  expect(edges.filter((edge) => edge.target === 'step:repair').map((edge) => [edge.source, edge.label])).toEqual([['step:review', 'fails'], ['step:review', 'changes needed']]);
  const held = layoutWorkflow({ ...FEATURE, onFailure: 'pause_owner' });
  expect(held.nodes.find((node) => node.id === 'step:repair')?.dashed).toBe(true);
  expect(held.edges.filter((edge) => edge.kind === 'fails').map((edge) => [edge.source, edge.target])).toEqual([['step:review', 'escalation']]);
});

test('a Trigger-only workflow of every kind shows the + stub, and only a Delivery ending in Merge has none', () => {
  for (const template of [FEATURE, DEFAULT_WORKFLOW_TEMPLATES.research, DEFAULT_WORKFLOW_TEMPLATES.release]) {
    const { nodes, edges } = layoutWorkflow({ ...template, steps: [] });
    expect(nodes.map((node) => node.kind)).toEqual(['trigger', 'add']);
    expect(edges).toEqual([{ id: 'stub', kind: 'stub', source: 'trigger', target: 'add', insertAt: 0 }]);
  }
  expect(layoutWorkflow(FEATURE).nodes.some((node) => node.kind === 'add')).toBe(false);
  expect(layoutWorkflow(DEFAULT_WORKFLOW_TEMPLATES.release).edges.find((edge) => edge.kind === 'stub')?.insertAt).toBe(4);
});

test('raw problems read as plain English, and each quick-fix edit clears the problem it is offered for', () => {
  const broken: WorkflowDefinition[] = [
    { ...FEATURE, steps: FEATURE.steps.map((each) => ({ ...each, enabled: false })) },
    { ...FEATURE, steps: FEATURE.steps.filter((each) => each.step_type !== 'merge' && each.step_type !== 'repair') },
    { ...FEATURE, steps: [...FEATURE.steps.slice(-1), ...FEATURE.steps.slice(0, -1)] },
    { ...DEFAULT_WORKFLOW_TEMPLATES.research, onFailure: 'repair_then_replan' },
    { ...DEFAULT_WORKFLOW_TEMPLATES.release, steps: DEFAULT_WORKFLOW_TEMPLATES.release.steps.filter((each) => each.step_type !== 'gate' && each.step_name !== 'publish') },
  ];
  for (const workflow of broken) {
    const problems = workflowProblemDetails(workflow);
    const notices = formatWorkflowProblems(workflow, problems);
    notices.forEach((notice, index) => {
      const message = problems[index]!.message;
      expect(notice.text).not.toBe(message);
      expect(notice.text).toMatch(/^[A-Z"].*[.]$/);
      for (const fix of notice.fixes) {
        if ('edit' in fix) expect(workflowProblems(applyWorkflowEdit(workflow, fix.edit)), `${fix.label} for ${message}`).not.toContain(message);
      }
    });
  }
  const [noEnabled] = formatWorkflowProblems(broken[0] as WorkflowDefinition, workflowProblemDetails(broken[0] as WorkflowDefinition).filter((found) => found.code === 'no_enabled_step'));
  expect(noEnabled?.fixes.map((fix) => fix.label)).toEqual(['Enable Build']);
  const replan = formatWorkflowProblems(broken[1] as WorkflowDefinition, workflowProblemDetails(broken[1] as WorkflowDefinition));
  expect(replan.map((notice) => [notice.text, notice.fixes.map((fix) => fix.label)])).toEqual([
    ['Repair → Replan requires an enabled Repair step.', ['+ Add Repair step', 'Pause for owner instead']],
    ['Delivery workflows must end with an enabled Merge step.', ['+ Add Merge step']],
  ]);
  const field = { ...FEATURE, steps: FEATURE.steps.map((each) => (each.step_name === 'human_gate' ? { ...each, max_retries: -1 } : each)) };
  expect(formatWorkflowProblems(field, workflowProblemDetails(field))).toEqual([
    { text: 'Step "Human gate": Max retries must be a whole number, 0 or more.', fixes: [{ label: 'Open step', openStep: 'human_gate' }] },
  ]);
  const reserved = { ...FEATURE, steps: FEATURE.steps.map((each) => (each.step_name === 'human_gate' ? { ...each, step_name: 'replan' } : each)) };
  expect(formatWorkflowProblems(reserved, workflowProblemDetails(reserved))).toEqual([
    { text: 'Step "Replan": This name is reserved for Relay’s own recovery steps.', fixes: [{ label: 'Open step', openStep: 'replan' }] },
  ]);
});

test('the Release gate fix enables or moves the workflow\'s own gate before the enabled Publish, adding one only when it has none', () => {
  const release = DEFAULT_WORKFLOW_TEMPLATES.release;
  const [notes, verify, gate, publish] = release.steps as WorkflowStep[];
  const off = { ...gate!, enabled: false };
  const oldPublish = { ...publish!, step_name: 'old_publish', enabled: false };
  const cases: readonly [WorkflowStep[], string, string[]][] = [
    [[notes!, off, verify!, publish!], 'Enable Release gate', ['release_notes', 'release_gate', 'verify', 'publish']],
    [[notes!, publish!, gate!], 'Move Release gate before Publish', ['release_notes', 'release_gate', 'publish']],
    [[notes!, publish!, off], 'Move Release gate before Publish', ['release_notes', 'release_gate', 'publish']],
    // a disabled Publish earlier is not the one the gate must precede
    [[oldPublish, notes!, publish!], '+ Add Release gate step', ['old_publish', 'release_notes', 'release_gate', 'publish']],
  ];
  for (const [steps, label, order] of cases) {
    const workflow = { ...release, steps };
    const [notice] = formatWorkflowProblems(workflow, workflowProblemDetails(workflow).filter((found) => found.code === 'release_gate_order'));
    const fix = notice?.fixes[0];
    expect(fix?.label).toBe(label);
    const fixed = applyWorkflowEdit(workflow, (fix as { edit: Parameters<typeof applyWorkflowEdit>[1] }).edit);
    expect(fixed.steps.map((each) => each.step_name)).toEqual(order);
    expect(workflowProblems(fixed)).toEqual([]);
  }
});

test('a notes step behind the Release gate is moved before it, and a gate ahead of the notes is moved behind them', () => {
  const release = DEFAULT_WORKFLOW_TEMPLATES.release;
  const [notes, , gate, publish] = release.steps as WorkflowStep[];
  const late = { ...notes!, step_name: 'late_notes' };
  const cases: readonly [WorkflowStep[], string, string, string[]][] = [
    [[notes!, gate!, late, publish!], 'release_notes_step', 'Move Late notes before Release gate', ['release_notes', 'late_notes', 'release_gate', 'publish']],
    [[gate!, notes!, publish!], 'release_notes_step', 'Move Release notes before Release gate', ['release_notes', 'release_gate', 'publish']],
    [[{ ...gate!, enabled: false }, notes!, publish!], 'release_gate_order', 'Move Release gate before Publish', ['release_notes', 'release_gate', 'publish']],
  ];
  for (const [steps, code, label, order] of cases) {
    const workflow = { ...release, steps };
    const problems = workflowProblemDetails(workflow);
    expect(problems.map((found) => found.code)).toEqual([code]);
    const fix = formatWorkflowProblems(workflow, problems)[0]?.fixes[0];
    expect(fix?.label).toBe(label);
    const fixed = applyWorkflowEdit(workflow, (fix as { edit: Parameters<typeof applyWorkflowEdit>[1] }).edit);
    expect(fixed.steps.map((each) => each.step_name)).toEqual(order);
    expect(workflowProblems(fixed)).toEqual([]);
  }
});

test('steps insert before a trailing Merge with a unique name, remove by name, and a step’s models reorder by rank', () => {
  const added = insertWorkflowStep(FEATURE, 'review');
  expect(added.steps.map((each) => each.step_name).slice(-2)).toEqual(['review_2', 'merge']);
  expect(workflowProblems(added)).toEqual([]);
  expect(insertWorkflowStep({ ...FEATURE, steps: [] }, 'agent', 0).steps.map((each) => each.step_name)).toEqual(['agent']);
  expect(removeWorkflowStep(FEATURE, 'review').steps.map((each) => each.step_name)).not.toContain('review');
  const stacked = withModels(FEATURE, 3);
  expect(step(reorderStepModels(stacked, 'build', 2, 0), 'build').models.map((slot) => slot.model)).toEqual(['gemini', 'opus', 'gpt-5.5']);
  expect(reorderStepModels(stacked, 'build', 0, 3)).toEqual(stacked); // out of range changes nothing
});

test('the palette follows the workflow’s kind and what it already holds', () => {
  const palette = (workflow: WorkflowDefinition) => Object.fromEntries(stepPalette(workflow).map((item) => [item.id, item.disabledReason]));
  expect(palette(FEATURE)).toEqual({ agent: null, review: null, check: null, repair: 'This workflow already has one', gate: null, merge: 'This workflow already has one' });
  expect(palette(DEFAULT_WORKFLOW_TEMPLATES.research)).toEqual({ agent: null, review: null, repair: 'Delivery only', check: null, gate: null, merge: 'Delivery only' });
  expect(palette(DEFAULT_WORKFLOW_TEMPLATES.release)).toEqual({ agent: null, check: null, release_gate: null, publish: 'This workflow already has one' });
  expect(slugify('  Security Audit (v2)! ')).toBe('security_audit_v2');
  expect(slugify('Résumé Naïve')).toBe('resume_naive');
  expect(slugify('—')).toBe('workflow');
  expect(PALETTE_TITLE.agent).toBe('AI step');
  expect(STEP_OUTPUT.slices.description).toBe('A report proposing slices, written for Lead to take on.');
});

test('step summaries distinguish a custom cap from unlimited time', () => {
  const build = step(FEATURE, 'build');
  expect(stepLimits({ ...build, timeout_ms: parseLimitMinutes('45')! })).toBe('45m · 20m idle');
  expect(stepLimits({ ...build, idle_timeout_ms: null })).toBe('No limit');
});

test('every enabled palette card of every kind inserts into a valid workflow and leaves it valid', () => {
  const bases: readonly WorkflowDefinition[] = [
    { ...FEATURE, onFailure: 'pause_owner', steps: FEATURE.steps.filter((each) => each.step_type !== 'repair') },
    DEFAULT_WORKFLOW_TEMPLATES.research,
    DEFAULT_WORKFLOW_TEMPLATES.release,
  ];
  let inserted = 0;
  for (const base of bases) {
    expect(workflowProblems(base), base.slug).toEqual([]);
    for (const { id } of stepPalette(base).filter((card) => card.disabledReason === null)) {
      const added = insertWorkflowStep(base, id);
      expect(workflowProblems(added), `${base.kind}/${id}`).toEqual([]);
      const step = added.steps.find((each) => !base.steps.includes(each))!;
      expect(step).not.toHaveProperty('role');
      if (isModelStepType(step.step_type)) expect(stepLimits(step)).toBe('20m idle');
      inserted += 1;
    }
  }
  expect(inserted).toBe(5 + 4 + 3); // delivery: agent review repair check gate (merge is taken); thinking: agent review check gate; release: agent check release_gate
});

test('each problem the contract adds for a kind’s limits reads in plain English with a quick fix that clears it', () => {
  const research = DEFAULT_WORKFLOW_TEMPLATES.research;
  const release = DEFAULT_WORKFLOW_TEMPLATES.release;
  const repair = insertWorkflowStep(FEATURE, 'repair').steps.find((each) => each.step_type === 'repair') as WorkflowStep;
  const cases: readonly [WorkflowDefinition, string, string[]][] = [
    [{ ...research, onFailure: 'repair_only' }, 'non_delivery_repair_policy', ['Pause for owner instead']],
    [{ ...research, steps: [...research.steps, { ...repair, step_name: 'repair' }] }, 'non_delivery_repair_step', ['Remove Repair']],
    [{ ...research, steps: [...research.steps, { ...release.steps[2]! }] }, 'thinking_release_gate', ['Remove Release gate']],
    [{ ...release, steps: [...release.steps, step(FEATURE, 'review')] }, 'release_review_step', ['Remove Review']],
    [{ ...release, steps: [...release.steps, step(FEATURE, 'human_gate')] }, 'release_human_gate', ['Remove Human gate']],
  ];
  for (const [workflow, code, labels] of cases) {
    const found = workflowProblemDetails(workflow).filter((each) => each.code === code);
    expect(found).toHaveLength(1);
    const problem = found[0]!.message;
    const [notice] = formatWorkflowProblems(workflow, found);
    expect(notice?.text).toMatch(/^[A-Z].*[.]$/);
    expect(notice?.text).not.toBe(problem);
    expect(notice?.fixes.map((fix) => fix.label)).toEqual(labels);
    const fixed = applyWorkflowEdit(workflow, (notice?.fixes[0] as { edit: Parameters<typeof applyWorkflowEdit>[1] }).edit);
    expect(workflowProblems(fixed)).not.toContain(problem);
  }
  // a kind that cannot repair is never offered a Repair step to satisfy its policy
  const policyWorkflow = { ...research, onFailure: 'repair_only' as const, steps: research.steps };
  const [policy] = formatWorkflowProblems(policyWorkflow, workflowProblemDetails(policyWorkflow).filter((found) => found.code === 'repair_required'));
  expect(policy?.fixes.map((fix) => fix.label)).toEqual(['Pause for owner instead']);
  const output = { ...FEATURE, steps: FEATURE.steps.map((each) => (each.step_name === 'build' ? { ...each, output: 'verdict' as const } : each)) };
  expect(formatWorkflowProblems(output, workflowProblemDetails(output))).toEqual([
    { text: 'Step "Build": Only a Review step gives a verdict.', fixes: [{ label: 'Open step', openStep: 'build' }] },
  ]);
});

test('renameWorkflowStep saves the slug of the new name and refuses a blank, punctuation-only, duplicate or reserved one', () => {
  const names = (workflow: WorkflowDefinition) => workflow.steps.map((each) => each.step_name);
  const [first, second] = FEATURE.steps.map((each) => each.step_name) as [string, string];
  expect(names(renameWorkflowStep(FEATURE, first, 'Build It!'))[0]).toBe('build_it');
  expect(renameWorkflowStep(FEATURE, first, first)).toBe(FEATURE);
  for (const text of ['   ', '---', '!!!', second, 'Resolve Conflict', 'rebase_repair', 'replan']) {
    expect(stepNameProblem(FEATURE, first, text), text).not.toBeNull();
    expect(renameWorkflowStep(FEATURE, first, text), text).toBe(FEATURE);
  }
});

test('moveWorkflowStep swaps a step with its spine neighbour, passes over Repair, and never moves Repair or past either end', () => {
  const names = (workflow: WorkflowDefinition) => workflow.steps.map((each) => each.step_name);
  const [a, b, c] = ['a', 'b', 'c'].map((name) => ({ ...step(FEATURE, FEATURE.steps[0]!.step_name), step_name: name }));
  const repair = { ...step(FEATURE, 'repair'), step_name: 'repair' };
  const flow: WorkflowDefinition = { ...FEATURE, steps: [a!, repair, b!, c!] };
  expect(names(moveWorkflowStep(flow, 'b', 'earlier'))).toEqual(['b', 'repair', 'a', 'c']);
  expect(names(moveWorkflowStep(flow, 'a', 'later'))).toEqual(['b', 'repair', 'a', 'c']);
  expect(moveWorkflowStep(flow, 'repair', 'later')).toBe(flow);
  expect(moveWorkflowStep(flow, 'a', 'earlier')).toBe(flow);
  expect(moveWorkflowStep(flow, 'c', 'later')).toBe(flow);
});

test('the quick fix that adds an AI step says so once, and the palette card is the AI step', () => {
  const empty: WorkflowDefinition = { ...DEFAULT_WORKFLOW_TEMPLATES.research, steps: [] };
  expect(formatWorkflowProblems(empty, workflowProblemDetails(empty)).flatMap((notice) => notice.fixes.map((fix) => fix.label))).toEqual(['+ Add AI step']);
});

test('a Checks step lands before Merge on a Delivery workflow, and its picked checks read in a few words', () => {
  const added = insertWorkflowStep(FEATURE, 'check');
  expect(added.steps.map((each) => each.step_name).slice(-2)).toEqual(['checks', 'merge']);
  expect(workflowProblems(added)).toEqual([]);
  const checks = added.steps.at(-2) as WorkflowStep;
  expect([checks, { ...checks, checkNames: ['static'] }, { ...checks, checkNames: ['static', 'unit'] }].map(checkSummary)).toEqual(['All checks', 'static', '2 checks']);
});
