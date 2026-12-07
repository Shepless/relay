import { DEFAULT_WORKFLOW_TEMPLATES, type StepSlotConfig, type Workflow } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { preflight, routeStep, type Availability } from '../index';
import { AGY_SONNET, GEMINI, GPT, host, OPUS, SONNET, step } from './fixture';

/** Feature with the given build, review and repair slots; its disabled knowledge step lists a retired model. */
function feature(build: StepSlotConfig[], review: StepSlotConfig[] = [GPT], repair: StepSlotConfig[] = [OPUS]): Workflow {
  const models: Record<string, StepSlotConfig[]> = { build, review, repair, knowledge: [{ runner: 'claude', model: 'retired-1' }] };
  const template = DEFAULT_WORKFLOW_TEMPLATES.feature;
  return { ...template, id: 'wf', steps: template.steps.map((s) => ({ ...s, models: models[s.step_name] ?? [] })) };
}

const build = (slots: StepSlotConfig[], availability: Availability, tried: StepSlotConfig[] = []) =>
  routeStep({ workflowSlug: 'feature', step: step('build', slots), tried, builtOn: null }, availability);

test('preflight holds for usage when only quota blocks, for the owner when nothing listed can run, and never substitutes', () => {
  expect(preflight(feature([OPUS, GPT]), host([OPUS, GPT]))).toBeNull();

  expect(preflight(feature([OPUS, GPT], [GPT]), host([OPUS, GPT], { claude: 100, codex: 100 }))).toEqual({
    kind: 'usage', reason: { code: 'quota_exhausted', runners: ['claude', 'codex'], earliestResetAt: 5_000 },
  });

  const unconfigured = preflight(feature([]), host([OPUS, GPT]));
  expect(unconfigured).toEqual({ kind: 'owner', reason: expect.objectContaining({ code: 'no_available_model', stepName: 'build', missingSlots: [] }) });

  // Sonnet and Gemini are signed in and available, but nobody listed them: the step waits for the owner rather than run on them
  const opusRetired = host([SONNET, GEMINI], {}, [OPUS]);
  const signedOutCodex: Availability = { ...opusRetired, catalog: [...opusRetired.catalog, { runner: 'codex', model: 'gpt-5', available: true }] };
  expect(preflight(feature([OPUS, GPT, { runner: 'claude', model: 'opus-9' }]), signedOutCodex)).toEqual({
    kind: 'owner',
    reason: {
      code: 'no_available_model', workflowSlug: 'feature', stepName: 'build', stepType: 'agent',
      missingSlots: [
        { runner: 'claude', model: 'opus', reason: 'unavailable' },
        { runner: 'codex', model: 'gpt-5', reason: 'signed_out' },
        { runner: 'claude', model: 'opus-9', reason: 'unconfigured' },
      ],
    },
  });
  // a runner signed out and never probed into the catalog is reported signed out, not unconfigured
  expect(preflight(feature([GPT]), host([OPUS]))).toMatchObject({ reason: { missingSlots: [{ runner: 'codex', model: 'gpt-5', reason: 'signed_out' }] } });
});

test('preflight holds a single-family workflow for the owner before the build runs, judging the review by the build it would get', () => {
  const crossFamily = { kind: 'owner', reason: expect.objectContaining({ code: 'no_cross_family_reviewer', stepName: 'review', builderFamily: 'anthropic' }) };
  expect(preflight(feature([OPUS], [OPUS, SONNET]), host([OPUS, SONNET]))).toEqual(crossFamily);
  // GPT is listed to review but signed out, so only Anthropic reviewers remain
  expect(preflight(feature([OPUS], [SONNET, GPT]), host([OPUS, SONNET]))).toMatchObject({ reason: { code: 'no_available_model', stepName: 'review' } });
  // the build would fall back to GPT now, so an Anthropic reviewer is cross-family
  expect(preflight(feature([OPUS, GPT], [SONNET], [GPT]), host([SONNET, GPT], {}, [OPUS]))).toBeNull();
});

test('a step spills sideways to its next slot at the watermark, and runs on its first usable slot when all are above it', () => {
  expect(build([OPUS, GPT], host([OPUS, GPT], { claude: 85, codex: 10 }))).toEqual({ kind: 'dispatch', route: GPT, spilled: true });
  expect(build([OPUS, GPT], { ...host([OPUS, GPT], { claude: 85, codex: 10 }), spillWatermarkPercent: 90 })).toEqual({ kind: 'dispatch', route: OPUS, spilled: false });
  expect(build([OPUS, GPT], host([OPUS, GPT], { claude: 85, codex: 95 }))).toEqual({ kind: 'dispatch', route: OPUS, spilled: false });
  // over quota is not "above the watermark": it is skipped outright
  expect(build([OPUS, GPT], host([OPUS, GPT], { claude: 100, codex: 95 }))).toEqual({ kind: 'dispatch', route: GPT, spilled: false });
});

test("a reviewer never shares the builder's actual family, judged by the model and not the runner", () => {
  const all = host([AGY_SONNET, GPT, OPUS, SONNET]);
  const review = (slots: StepSlotConfig[], builtOn: StepSlotConfig) =>
    routeStep({ workflowSlug: 'feature', step: step('review', slots), tried: [], builtOn }, all);

  // the build fell back from Opus to GPT, so the first slot (an Anthropic model on agy) may review it
  expect(review([AGY_SONNET, GPT, OPUS], GPT)).toMatchObject({ kind: 'dispatch', route: AGY_SONNET });
  expect(review([AGY_SONNET, GPT, OPUS], OPUS)).toMatchObject({ kind: 'dispatch', route: GPT });
  expect(review([OPUS, SONNET], OPUS)).toEqual({
    kind: 'hold',
    hold: { kind: 'owner', reason: { code: 'no_cross_family_reviewer', workflowSlug: 'feature', stepName: 'review', builderFamily: 'anthropic', configuredCount: 2 } },
  });
});

test('the routes a step already ran on, as kept across a restart, are tried last', () => {
  const all = host([OPUS, GPT, GEMINI]);
  expect(build([OPUS, GPT, GEMINI], all, [OPUS])).toMatchObject({ route: GPT });
  expect(build([OPUS, GPT, GEMINI], all, [GPT, OPUS])).toMatchObject({ route: GEMINI });
  expect(build([OPUS, GPT, GEMINI], all, [GEMINI, GPT, OPUS])).toMatchObject({ route: OPUS });
  // a tried route at another effort is a different route
  expect(build([OPUS, GPT], all, [{ ...OPUS, effort: 'low' }])).toMatchObject({ route: OPUS });
  // an untried slot above the watermark still comes before a tried one below it
  expect(build([OPUS, GPT], host([OPUS, GPT], { claude: 10, codex: 85 }), [OPUS])).toEqual({ kind: 'dispatch', route: GPT, spilled: false });
});
