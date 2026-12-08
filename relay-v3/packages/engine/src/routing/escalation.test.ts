import { DEFAULT_WORKFLOW_TEMPLATES, type StepSlotConfig } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { routeEscalation, routeLead, type BuildThread } from '../index';
import { GEMINI, GPT, host, OPUS, SONNET, step } from './fixture';

const thread = (route: StepSlotConfig, patch: Partial<BuildThread> = {}): BuildThread =>
  ({ route, contextUsed: 50_000, contextSize: 200_000, crashed: false, ...patch });

const all = host([OPUS, SONNET, GPT, GEMINI]);

function session(repairSlots: StepSlotConfig[], built: BuildThread | null, escalated = false, stepName = 'repair') {
  const routed = routeEscalation({ workflowSlug: 'feature', step: step(stepName, repairSlots), tried: [], thread: built, escalated }, all);
  if (routed.kind === 'dispatch') return routed.session;
  // `EscalationRoute` still types its hold as the expand-phase union; the router only ever gives the unified shape.
  return 'code' in routed.hold ? routed.hold.code : routed.hold.kind;
}

test('the first repair resumes the build thread only on its exact route, on a cache-keeping runner, under 65% context', () => {
  expect(session([OPUS], thread(OPUS))).toBe('resume');
  expect(session([OPUS], thread(OPUS, { contextUsed: 129_999 }))).toBe('resume');

  expect(session([OPUS], thread(OPUS), true)).toBe('fresh'); // a later repair, or the replan
  expect(session([OPUS], thread(OPUS, { contextUsed: 130_000 }))).toBe('fresh');
  expect(session([OPUS], thread(OPUS, { crashed: true }))).toBe('fresh');
  expect(session([OPUS], null)).toBe('fresh');
  expect(session([{ ...OPUS, effort: 'low' }], thread(OPUS))).toBe('fresh');
  expect(session([{ ...OPUS, speed: 'fast' }], thread(OPUS))).toBe('fresh');
  expect(session([GPT], thread(OPUS))).toBe('fresh'); // a family switch
  expect(session([GEMINI], thread(GEMINI))).toBe('fresh'); // agy does not keep its cache on resume
  expect(session([OPUS], thread(OPUS), false, 'build')).toBe('fresh'); // only a repair step resumes
  const design = { ...DEFAULT_WORKFLOW_TEMPLATES.architecture.steps[0]!, models: [OPUS] }; // the replan
  const replan = routeEscalation({ workflowSlug: 'architecture', step: design, tried: [], thread: thread(OPUS), escalated: false }, all);
  expect(replan).toEqual({ kind: 'dispatch', route: OPUS, session: 'fresh' });

  // the repair step's own list decides the route; with nothing usable it holds rather than reuse the build's route
  expect(session([{ runner: 'codex', model: 'gpt-old' }], thread(OPUS))).toBe('no_model');
});

test("the Lead runs on exactly the owner's pick, cues a cache rebuild when its route or effort changes, and hands off at a hard limit", () => {
  expect(routeLead({ picked: OPUS, sessionRoute: null }, all)).toEqual({ kind: 'run', route: OPUS, rebuildsCache: false });
  expect(routeLead({ picked: OPUS, sessionRoute: OPUS }, all)).toEqual({ kind: 'run', route: OPUS, rebuildsCache: false });
  expect(routeLead({ picked: OPUS, sessionRoute: { ...OPUS, effort: 'medium' } }, all)).toEqual({ kind: 'run', route: OPUS, rebuildsCache: true });

  // over quota with GPT free: handed back to the owner, not swapped
  const claudeFull = host([OPUS, GPT], { claude: 100 });
  expect(routeLead({ picked: OPUS, sessionRoute: OPUS }, claudeFull)).toEqual({ kind: 'handoff', route: OPUS, blocker: 'over_quota', resetsAt: 5_000 });
  expect(routeLead({ picked: OPUS, sessionRoute: null }, host([GPT], {}, [OPUS]))).toEqual({ kind: 'handoff', route: OPUS, blocker: 'unavailable', resetsAt: null });
});
