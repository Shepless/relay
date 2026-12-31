import { DEFAULT_WORKFLOW_TEMPLATES, isModelStepType, type QuotaWindow, type StepSlotConfig, type Workflow } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { architectureDeepRoutes, architectureRoute, preflight, routeLead, routeStep, type Availability } from '../index';
import { AGY_SONNET, GEMINI, GPT, host, OPUS, SONNET, step, subscription } from './fixture';

/** Feature with the given build, review and repair slots; its disabled knowledge step lists a retired model. */
function feature(build: StepSlotConfig[], review: StepSlotConfig[] = [GPT], repair: StepSlotConfig[] = [OPUS]): Workflow {
  const models: Record<string, StepSlotConfig[]> = { build, review, repair, knowledge: [{ runner: 'claude', model: 'retired-1' }] };
  const template = DEFAULT_WORKFLOW_TEMPLATES.feature;
  return { ...template, id: 'wf', steps: template.steps.map((s) => ({ ...s, models: models[s.step_name] ?? [] })) };
}

const build = (slots: StepSlotConfig[], availability: Availability, tried: StepSlotConfig[] = []) =>
  routeStep({ workflowSlug: 'feature', step: step('build', slots), tried }, availability);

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

test('preflight asks a model of exactly the model steps: a repair with none holds, a command or merge step never does', () => {
  expect(preflight(feature([OPUS], [OPUS], []), host([OPUS]))).toMatchObject({ code: 'no_model', detail: { stepName: 'repair' } });
  const workflow = feature([OPUS], [OPUS]);
  expect(workflow.steps.some((each) => each.enabled && !isModelStepType(each.step_type) && each.models.length === 0)).toBe(true);
  expect(preflight(workflow, host([OPUS]))).toBeNull();
});

test('preflight accepts a review listing only the builder\'s own family, and holds when none of its slots can run', () => {
  expect(preflight(feature([OPUS], [OPUS, SONNET]), host([OPUS, SONNET]))).toBeNull();
  expect(preflight(feature([OPUS], [GPT]), host([OPUS, SONNET]))).toMatchObject({ code: 'no_model', detail: { stepName: 'review' } });
});

test('a step spills sideways to its next slot at the watermark, and runs on its first usable slot when all are above it', () => {
  expect(build([OPUS, GPT], host([OPUS, GPT], { claude: 85, codex: 10 }))).toEqual({ kind: 'dispatch', route: GPT, spilled: true });
  expect(build([OPUS, GPT], { ...host([OPUS, GPT], { claude: 85, codex: 10 }), spillWatermarkPercent: 90 })).toEqual({ kind: 'dispatch', route: OPUS, spilled: false });
  expect(build([OPUS, GPT], host([OPUS, GPT], { claude: 85, codex: 95 }))).toEqual({ kind: 'dispatch', route: OPUS, spilled: false });
  // over quota is not "above the watermark": it is skipped outright
  expect(build([OPUS, GPT], host([OPUS, GPT], { claude: 100, codex: 95 }))).toEqual({ kind: 'dispatch', route: GPT, spilled: false });
});

test("a review runs on the owner's first available slot, whatever family or model built the work", () => {
  const all = host([AGY_SONNET, GPT, OPUS, SONNET]);
  const review = (slots: StepSlotConfig[], availability = all) => routeStep({ workflowSlug: 'feature', step: step('review', slots), tried: [] }, availability);

  expect(review([AGY_SONNET, GPT, OPUS])).toMatchObject({ kind: 'dispatch', route: AGY_SONNET });
  // the builder's own provider, and its exact model, are fine
  expect(review([OPUS, SONNET])).toMatchObject({ kind: 'dispatch', route: OPUS });
  // only availability moves the order: a signed-out first slot passes to the next
  const codexOut = { ...all, subscriptions: all.subscriptions.filter((sub) => sub.id !== 'codex') };
  expect(review([GPT, SONNET], codexOut)).toMatchObject({ kind: 'dispatch', route: SONNET });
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

test('an Antigravity subscription counts only its Gemini windows: a full Claude or GPT window never blocks or spills Gemini', () => {
  const agy = { ...subscription('agy', 0), quotaWindows: [window('all', 100, 9_000), window('claude', 100, 9_000, 'Gemini & Claude'), window('gemini', 10, null, 'Gemini')] };
  const availability: Availability = { ...host([GEMINI, GPT]), subscriptions: [agy, subscription('codex', 0)] };
  expect(build([GEMINI, GPT], availability)).toEqual({ kind: 'dispatch', route: GEMINI, spilled: false });
  // its Gemini window still counts
  const geminiFull = { ...agy, quotaWindows: [window('gemini', 100, 9_000, 'Gemini')] };
  expect(build([GEMINI, GPT], { ...availability, subscriptions: [geminiFull, subscription('codex', 0)] })).toEqual({ kind: 'dispatch', route: GPT, spilled: false });
});

test('a review route that failed to run is skipped outright, even by a later slot of the same family; one that only ran before comes last', () => {
  const all = host([OPUS, SONNET, GPT, GEMINI]);
  const review = (slots: StepSlotConfig[], tried: StepSlotConfig[], excluded: StepSlotConfig[]) =>
    routeStep({ workflowSlug: 'feature', step: step('review', slots), tried, excluded }, all);

  expect(review([GPT, GEMINI, SONNET], [GPT], [GPT])).toEqual({ kind: 'dispatch', route: GEMINI, spilled: false });
  // GEMINI ran once and gave a real verdict (tried, not excluded): it is still taken before nothing
  expect(review([GPT, GEMINI], [GPT, GEMINI], [GPT])).toEqual({ kind: 'dispatch', route: GEMINI, spilled: false });
  // an excluded route at another effort is still a different route
  expect(review([GPT], [], [{ ...GPT, effort: 'low' }])).toMatchObject({ kind: 'dispatch', route: GPT });
  // every listed route failed to run: escalation_exhausted
  expect(review([OPUS, SONNET, GPT], [GPT, SONNET, OPUS], [GPT, SONNET, OPUS])).toMatchObject({ kind: 'hold', hold: { code: 'escalation_exhausted', detail: { attempts: 3 } } });
});

test('Architecture waits for settings and inherits Lead only when the pick is unset', () => {
  const { catalog, subscriptions } = host([SONNET, OPUS, GPT], { codex: 100 }, [GEMINI]);
  const route = (settings: { architectureModel?: StepSlotConfig | null; architectureDeepModel?: StepSlotConfig | null }, depth: 'fast' | 'deep') =>
    architectureRoute({ config: { settings: { leadDefault: OPUS, ...settings } }, workflows: { catalog }, quota: { subscriptions } }, depth);

  expect(architectureRoute({ config: null, workflows: { catalog }, quota: { subscriptions } }, 'fast')).toBeNull();
  expect(route({ architectureModel: null }, 'fast')).toEqual(OPUS);
  expect(route({}, 'deep')).toEqual(OPUS);
  expect(route({ architectureModel: SONNET, architectureDeepModel: GPT }, 'fast')).toEqual(SONNET);
  // over quota is still the owner's pick: never silently swapped
  expect(route({ architectureModel: SONNET, architectureDeepModel: GPT }, 'deep')).toEqual(GPT);
  expect(route({ architectureModel: SONNET }, 'deep')).toEqual(SONNET);
  expect(route({ architectureModel: SONNET, architectureDeepModel: GEMINI }, 'deep')).toEqual(GEMINI);
  expect(route({ architectureModel: GEMINI }, 'fast')).toEqual(GEMINI);
});

/** A Deep audit's pair over a host where Codex is over quota, one Claude model is retired and no `gone` subscription exists. */
const RETIRED: StepSlotConfig = { runner: 'claude', model: 'retired-1' };
function deepPair(settings: Partial<Record<'architectureModel' | 'architectureDeepModel' | 'architectureReaderModel', StepSlotConfig>>, overrides?: Parameters<typeof architectureDeepRoutes>[1]) {
  const { catalog, subscriptions, now } = host([OPUS, SONNET, GPT], { codex: 100 }, [RETIRED]);
  return architectureDeepRoutes({ config: { settings: { leadDefault: OPUS, ...settings } }, workflows: { catalog }, quota: { subscriptions }, now }, overrides);
}

test('a Deep audit Code Reader is its own saved pick, else the whole resolved Architect, its override included', () => {
  const pinned = (architect: StepSlotConfig, reader: StepSlotConfig) => ({ kind: 'pinned', architect, reader });
  const effortful: StepSlotConfig = { ...SONNET, effort: 'high' };

  expect(deepPair({})).toEqual(pinned(OPUS, OPUS));
  expect(deepPair({ architectureModel: effortful })).toEqual(pinned(effortful, effortful));
  expect(deepPair({ architectureModel: SONNET, architectureDeepModel: effortful })).toEqual(pinned(effortful, effortful));
  expect(deepPair({ architectureDeepModel: OPUS }, { architectModel: effortful })).toEqual(pinned(effortful, effortful));
  expect(deepPair({ architectureReaderModel: SONNET })).toEqual(pinned(OPUS, SONNET));
  // only the legacy Reader inherits when its saved model is retired
  expect(deepPair({ architectureDeepModel: GPT })).toEqual(pinned(GPT, GPT));
  expect(deepPair({ architectureReaderModel: GPT })).toEqual(pinned(OPUS, GPT));
  expect(deepPair({ architectureReaderModel: RETIRED })).toEqual(pinned(OPUS, OPUS));
  const missing = { runner: 'gone', model: 'haiku' };
  expect(deepPair({ architectureDeepModel: missing, architectureReaderModel: missing })).toEqual(pinned(missing, missing));
  expect(deepPair({ architectureReaderModel: GPT }, { readerModel: SONNET })).toEqual(pinned(OPUS, SONNET));

  const saved = { ...SONNET };
  const pair = deepPair({ architectureDeepModel: saved });
  saved.model = 'edited-mid-run';
  expect(pair).toEqual(pinned(SONNET, SONNET));
  expect(Object.isFrozen(pair) && pair.kind === 'pinned' && Object.isFrozen(pair.architect) && Object.isFrozen(pair.reader)).toBe(true);
});

test('a Deep audit override that cannot run fails with why instead of running on another model', () => {
  const missing: StepSlotConfig = { runner: 'gone', model: 'haiku' };
  for (const [slot, why] of [[missing, 'Unknown subscription'], [RETIRED, 'unavailable'], [GPT, 'over_quota']] as const) {
    expect(deepPair({}, { architectModel: slot })).toEqual({ kind: 'unavailable', reason: expect.stringMatching(`Deep Architect.*${why}`) });
    expect(deepPair({}, { readerModel: slot })).toEqual({ kind: 'unavailable', reason: expect.stringMatching(`Deep Code Reader.*${why}`) });
  }
  const signedOut = host([OPUS]);
  expect(architectureDeepRoutes({ config: null, workflows: { catalog: signedOut.catalog }, quota: { subscriptions: signedOut.subscriptions }, now: 0 }, { readerModel: GPT }))
    .toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('Deep Code Reader') });
});
