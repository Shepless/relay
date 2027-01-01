import { expect, test } from 'vitest';
import { RPC_CATALOG } from '../index';

const DISPATCH = '00000000-0000-4000-8000-0000000000d1';
const RUN = { runId: '00000000-0000-4000-8000-0000000000a1', sliceId: null, sessionId: null, step: 'build', status: 'running', startedAt: 1, endedAt: null };
const STEP = { name: 'build', type: 'agent', status: 'running', dispatchId: DISPATCH };
const runs = (step: object) => RPC_CATALOG['pipeline.runs'].output.parse({ runs: [{ ...RUN, steps: [step] }], more: false }).runs[0]?.steps?.[0];

test('a run step parses with or without telemetry and handoff, so a step from before them still reads', () => {
  expect(runs(STEP)).not.toHaveProperty('handoff');
  const handoff = { kind: 'build_to_review', tokens: 40, preview: 'Review it', fromStep: 'build' };
  expect(runs({ ...STEP, inputTokens: 5, costUsd: 0.1, partialTelemetry: true, handoff })).toMatchObject({ costUsd: 0.1, handoff });
  expect(() => runs({ ...STEP, handoff: { ...handoff, kind: 'other' } })).toThrow();
});

test('pipeline.dispatchHandoff answers a step\'s text, with no kind for one from before handoffs', () => {
  const { input, output } = RPC_CATALOG['pipeline.dispatchHandoff'];
  expect(input.parse({ dispatchId: DISPATCH })).toEqual({ dispatchId: DISPATCH });
  expect(output.parse({ dispatchId: DISPATCH, kind: null, tokens: 0, text: '', fromStep: null }).kind).toBeNull();
  expect(() => output.parse({ dispatchId: DISPATCH, kind: 'plan', tokens: 1, text: 'x' })).toThrow();
});

test('a run step carries its round, lane and review verdict, each optional', () => {
  const placed = { round: 2, lane: 1, laneCount: 2, verdict: 'changes_needed' };
  expect(runs({ ...STEP, ...placed })).toMatchObject(placed);
  expect(runs({ ...STEP, verdict: null })).toMatchObject({ verdict: null });
  expect(() => runs({ ...STEP, verdict: 'maybe' })).toThrow();
});
