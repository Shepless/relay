import { DEFAULT_WORKFLOW_TEMPLATES, type QuotaWindow, type StepSlotConfig, type Workflow } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { preflight, routeLead, routeStep, type Availability } from '../index';
import { AGY_SONNET, GEMINI, GPT, host, OPUS, SONNET, step, subscription } from './fixture';

/** Feature with the given build, review and repair slots; its disabled knowledge step lists a retired model. */
function feature(build: StepSlotConfig[], review: StepSlotConfig[] = [GPT], repair: StepSlotConfig[] = [OPUS]): Workflow {
  const models: Record<string, StepSlotConfig[]> = { build, review, repair, knowledge: [{ runner: 'claude', model: 'retired-1' }] };
  const template = DEFAULT_WORKFLOW_TEMPLATES.feature;
  return { ...template, id: 'wf', steps: template.steps.map((s) => ({ ...s, models: models[s.step_name] ?? [] })) };
}

const build = (slots: StepSlotConfig[], availability: Availability, tried: StepSlotConfig[] = []) =>
  routeStep({ workflowSlug: 'feature', step: step('build', slots), tried, builtOn: null }, availability);

test('preflight holds on quota when only quota blocks, on no_model when nothing listed can run, and never substitutes', () => {
  expect(preflight(feature([OPUS, GPT]), host([OPUS, GPT]))).toBeNull();

  expect(preflight(feature([OPUS, GPT], [GPT]), host([OPUS, GPT], { claude: 100, codex: 100 }))).toEqual({
    code: 'quota', reason: expect.stringMatching(/\S/), detail: { code: 'quota', runners: ['claude', 'codex'], earliestResetAt: 5_000 },
  });

  const unconfigured = preflight(feature([]), host([OPUS, GPT]));
  expect(unconfigured).toEqual({ code: 'no_model', reason: expect.stringMatching(/\S/), detail: expect.objectContaining({ code: 'no_model', stepName: 'build', missingSlots: [] }) });

  // Sonnet and Gemini are signed in and available, but nobody listed them: the step waits for the owner rather than run on them
  const opusRetired = host([SONNET, GEMINI], {}, [OPUS]);
  const signedOutCodex: Availability = { ...opusRetired, catalog: [...opusRetired.catalog, { runner: 'codex', model: 'gpt-5', available: true }] };
  expect(preflight(feature([OPUS, GPT, { runner: 'claude', model: 'opus-9' }]), signedOutCodex)).toEqual({
    code: 'no_model',
    reason: expect.stringMatching(/\S/),
    detail: {
      code: 'no_model', workflowSlug: 'feature', stepName: 'build', stepType: 'agent',
      missingSlots: [
        { runner: 'claude', model: 'opus', reason: 'unavailable' },
        { runner: 'codex', model: 'gpt-5', reason: 'signed_out' },
        { runner: 'claude', model: 'opus-9', reason: 'unconfigured' },
      ],
    },
  });
  // a runner signed out and never probed into the catalog is reported signed out, not unconfigured
  expect(preflight(feature([GPT]), host([OPUS]))).toMatchObject({ detail: { missingSlots: [{ runner: 'codex', model: 'gpt-5', reason: 'signed_out' }] } });
});

test('preflight holds a single-family workflow on no_reviewer before the build runs, judging the review by the build it would get', () => {
  const crossFamily = { code: 'no_reviewer', reason: expect.stringMatching(/\S/), detail: expect.objectContaining({ code: 'no_reviewer', stepName: 'review', builderFamily: 'anthropic' }) };
  expect(preflight(feature([OPUS], [OPUS, SONNET]), host([OPUS, SONNET]))).toEqual(crossFamily);
  // GPT is listed to review but signed out, so only Anthropic reviewers remain
  expect(preflight(feature([OPUS], [SONNET, GPT]), host([OPUS, SONNET]))).toMatchObject({ code: 'no_model', detail: { stepName: 'review' } });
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
    hold: {
      code: 'no_reviewer', reason: expect.stringMatching(/\S/),
      detail: { code: 'no_reviewer', workflowSlug: 'feature', stepName: 'review', builderFamily: 'anthropic', configuredCount: 2 },
    },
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

const window = (id: string, usedPercent: number, resetsAt: number | null, scope: string | null = null): QuotaWindow =>
  ({ id, label: id, scope, usedPercent, resetsAt, status: null, polledAt: 0 });

test('a step reads its own subscription by id: signed in and ready, its windows scoped to the model and empty once reset', () => {
  const WORK_OPUS: StepSlotConfig = { runner: 'claude-work', model: 'opus' };
  const catalog = [OPUS, WORK_OPUS, GPT].map((slot) => ({ runner: slot.runner, model: slot.model, available: true }));
  const personal = { ...subscription('claude', 0), quotaWindows: [window('5h', 100, 9_000), window('week', 100, 7_000, 'Opus')] };
  const work = { ...subscription('claude-work', 0, 'claude'), quotaWindows: [window('5h', 100, 2_000)] };
  const at = (now: number, subs = [personal, work, subscription('codex', 0)]): Availability => ({ catalog, subscriptions: subs, now });

  // both Claude accounts full for Opus: held on quota until the soonest applicable window resets
  expect(build([OPUS, WORK_OPUS], at(1_000))).toEqual({
    kind: 'hold', hold: { code: 'quota', reason: expect.stringMatching(/\S/), detail: { code: 'quota', runners: ['claude', 'claude-work'], earliestResetAt: 2_000 } },
  });
  // the work account's window has reset, so the step spills onto that subscription
  expect(build([OPUS, WORK_OPUS], at(3_000))).toEqual({ kind: 'dispatch', route: WORK_OPUS, spilled: false });
  // a Lead route over quota reports the sooner of its full windows' resets, as earliestQuotaReset does today; Opus in fact
  // stays full until 9 000 (the 5-hour window), a known gap in earliestQuotaReset left to its own slice
  expect(routeLead({ picked: OPUS, sessionRoute: null }, at(3_000))).toEqual({ kind: 'handoff', route: OPUS, blocker: 'over_quota', resetsAt: 7_000 });

  // signed in but waiting on sign-in again, or signed out: the step goes to the next slot
  const needsAuth = { ...subscription('claude-work', 0, 'claude'), status: 'auth_required' as const };
  expect(build([WORK_OPUS, GPT], at(0, [needsAuth, subscription('codex', 0)]))).toEqual({ kind: 'dispatch', route: GPT, spilled: false });
  const signedOut = { ...needsAuth, status: 'ready' as const, auth: { ...needsAuth.auth, signedIn: false } };
  expect(build([WORK_OPUS], at(0, [signedOut]))).toMatchObject({ hold: { detail: { missingSlots: [{ runner: 'claude-work', reason: 'signed_out' }] } } });
});

test("a custom ACP tool's family is its provider's: named makers first, else the provider's key", () => {
  const KIMI: StepSlotConfig = { runner: 'opencode', model: 'kimi-k2' };
  const WORK_KIMI: StepSlotConfig = { runner: 'opencode-work', model: 'kimi-k2' };
  const WORK_MODEL: StepSlotConfig = { runner: 'claude-work', model: 'm-fast' };
  const slots = [KIMI, WORK_KIMI, WORK_MODEL, OPUS];
  const availability: Availability = {
    catalog: slots.map((slot) => ({ runner: slot.runner, model: slot.model, available: true })),
    subscriptions: [subscription('opencode', 0, 'acp'), subscription('opencode-work', 0, 'acp'), subscription('claude-work', 0, 'claude'), subscription('claude', 0)],
    now: 0,
  };
  const review = (slotsToTry: StepSlotConfig[], builtOn: StepSlotConfig) =>
    routeStep({ workflowSlug: 'feature', step: step('review', slotsToTry), tried: [], builtOn }, availability);
  // a second account of the same provider is the same family: the review skips it for another maker
  expect(review([WORK_KIMI, OPUS], KIMI)).toMatchObject({ kind: 'dispatch', route: OPUS });
  // a Claude-provided subscription is Anthropic, whatever its model is called
  expect(review([WORK_MODEL, KIMI], OPUS)).toMatchObject({ kind: 'dispatch', route: KIMI });
});

test('an Antigravity subscription counts only its Gemini windows: a full Claude or GPT window never blocks or spills Gemini', () => {
  const agy = { ...subscription('agy', 0), quotaWindows: [window('all', 100, 9_000), window('claude', 100, 9_000, 'Gemini & Claude'), window('gemini', 10, null, 'Gemini')] };
  const availability: Availability = { ...host([GEMINI, GPT]), subscriptions: [agy, subscription('codex', 0)] };
  expect(build([GEMINI, GPT], availability)).toEqual({ kind: 'dispatch', route: GEMINI, spilled: false });
  // its Gemini window still counts
  const geminiFull = { ...agy, quotaWindows: [window('gemini', 100, 9_000, 'Gemini')] };
  expect(build([GEMINI, GPT], { ...availability, subscriptions: [geminiFull, subscription('codex', 0)] })).toEqual({ kind: 'dispatch', route: GPT, spilled: false });
});

test('a review route that failed to run is skipped outright; the next rival-family reviewer runs, even one already tried', () => {
  const all = host([OPUS, GPT, GEMINI]);
  const review = (slots: StepSlotConfig[], tried: StepSlotConfig[], excluded: StepSlotConfig[], allowSameFamilyFallback = true) =>
    routeStep({ workflowSlug: 'feature', step: step('review', slots), tried, builtOn: OPUS, excluded, allowSameFamilyFallback }, all);

  expect(review([GPT, GEMINI, SONNET], [GPT], [GPT])).toEqual({ kind: 'dispatch', route: GEMINI, spilled: false });
  // GEMINI ran once and gave a real verdict (tried, not excluded): it is the last resort before any same-family fallback
  expect(review([GPT, GEMINI, SONNET], [GPT, GEMINI], [GPT])).toEqual({ kind: 'dispatch', route: GEMINI, spilled: false });
  // an excluded route at another effort is still a different route
  expect(review([GPT], [], [{ ...GPT, effort: 'low' }])).toMatchObject({ kind: 'dispatch', route: GPT });
});

test('only after every usable rival-family reviewer failed to run does a review fall back, audited, to the builder family, another model first', () => {
  const all = host([OPUS, SONNET, GPT, GEMINI]);
  const review = (slots: StepSlotConfig[], excluded: StepSlotConfig[], allowSameFamilyFallback: boolean, availability = all) =>
    routeStep({ workflowSlug: 'feature', step: step('review', slots), tried: excluded, builtOn: OPUS, excluded, allowSameFamilyFallback }, availability);

  // rivals left: no fallback whatever the flag says
  expect(review([OPUS, SONNET, GPT, GEMINI], [GPT], true)).toEqual({ kind: 'dispatch', route: GEMINI, spilled: false });
  // every rival failed: Sonnet (another model of the builder's family) before Opus, the builder's own model
  expect(review([OPUS, SONNET, GPT, GEMINI], [GPT, GEMINI], true)).toEqual({ kind: 'dispatch', route: SONNET, spilled: false, fallback: true });
  expect(review([OPUS, SONNET, GPT], [GPT, SONNET], true)).toEqual({ kind: 'dispatch', route: OPUS, spilled: false, fallback: true });
  // a rival that is only blocked (signed out) and never failed to run, left over: the fallback is still allowed, since none can run
  const codexOut = { ...all, subscriptions: all.subscriptions.filter((sub) => sub.id !== 'codex') };
  expect(review([SONNET, GPT, GEMINI], [GEMINI], true, codexOut)).toMatchObject({ kind: 'dispatch', route: SONNET, fallback: true });
  // without the flag the exclusion stays strict: the step holds, as escalation_exhausted when nothing else blocks
  expect(review([OPUS, SONNET, GPT, GEMINI], [GPT, GEMINI], false)).toEqual({
    kind: 'hold',
    hold: {
      code: 'escalation_exhausted', reason: expect.stringMatching(/\S/),
      detail: { code: 'escalation_exhausted', stepName: 'review', attempts: 2, lastError: 'Every route listed for review failed to run (codex/gpt-5, agy/gemini-3-pro)' },
    },
  });
  // a rival family that never failed to run (none configured) is still no_reviewer: the fallback never relaxes that
  expect(review([OPUS, SONNET], [], true)).toMatchObject({ kind: 'hold', hold: { code: 'no_reviewer' } });
  // every route of every family failed to run: escalation_exhausted
  expect(review([OPUS, SONNET, GPT], [GPT, SONNET, OPUS], true)).toMatchObject({ kind: 'hold', hold: { code: 'escalation_exhausted', detail: { attempts: 3 } } });
});

test('a same-family fallback with every builder-family slot over quota waits on quota, not escalation_exhausted', () => {
  const claudeFull = host([OPUS, SONNET, GPT], { claude: 100 });
  expect(routeStep({ workflowSlug: 'feature', step: step('review', [OPUS, SONNET, GPT]), tried: [GPT], builtOn: OPUS, excluded: [GPT], allowSameFamilyFallback: true }, claudeFull))
    .toMatchObject({ kind: 'hold', hold: { code: 'quota', detail: { runners: ['claude'], earliestResetAt: 5_000 } } });
});

test('preflight is strict: it never excludes a route nor falls back to the builder family', () => {
  const template = DEFAULT_WORKFLOW_TEMPLATES.feature;
  const models: Record<string, StepSlotConfig[]> = { build: [OPUS], review: [SONNET], repair: [OPUS] };
  const flow: Workflow = { ...template, id: 'wf', steps: template.steps.map((s) => ({ ...s, models: models[s.step_name] ?? [] })) };
  expect(preflight(flow, host([OPUS, SONNET]))).toMatchObject({ code: 'no_reviewer' });
});
