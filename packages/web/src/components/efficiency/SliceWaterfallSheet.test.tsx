// @vitest-environment jsdom
import { openWire, pageRoot, unmountPages } from '../../transport/fake-wire';
import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { act, useState } from 'react';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../../transport/react';
import { TooltipProvider } from '../../ui/tooltip';
import { ReleaseDrilldownSheet } from './ReleaseDrilldownSheet';
import { SliceWaterfallSheet } from './SliceWaterfallSheet';

type Release = RpcOutput<'efficiency.releaseSlices'>;
type ReleaseSlice = Release['slices'][number];
type Waterfall = RpcOutput<'efficiency.sliceWaterfall'>;
type Step = Waterfall['steps'][number];

const SLICE_A = '11111111-1111-4111-8111-111111111111' as SliceId;
const SLICE_B = '22222222-2222-4222-8222-222222222222' as SliceId;
const RUN_1 = '33333333-3333-4333-8333-333333333333';
const RUN_2 = '44444444-4444-4444-8444-444444444444';
const MIN = 60_000;
type Sent = { readonly type: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly stream?: { readonly name: string; readonly sessionId?: string } };

function render(node: React.ReactNode) {
  const { sent, events, socket } = openWire<Sent>();
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider>{node}</TooltipProvider></TransportProvider>));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  return {
    calls: (name: string) => named(name).map((message) => message.call?.input),
    transcripts: () => sent.filter((message) => message.type === 'stream.sub' && message.stream?.name === 'chat').map((message) => message.stream?.sessionId),
    answer: (name: string, output: object, nth = -1) => say({ type: 'rpc.answer', callId: named(name).at(nth)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
  };
}
afterEach(unmountPages);

const slice = (over: Partial<ReleaseSlice>): ReleaseSlice => ({
  sliceId: SLICE_A, title: 'Add login', sliceKind: 'feature', state: 'completed', hold: null, workflowSlug: 'feature', deliveryMs: 5 * MIN, activeMs: 4 * MIN,
  costUsd: 1.5, costSource: 'reported', dispatches: 3, repairs: 1, firstPass: false, finalVerdict: 'approve', ...over,
});
const RELEASE: Release = {
  releaseId: 'rel-1', version: '3.1.0', title: 'Login release', totalSlices: 3, truncated: true,
  slices: [
    slice({}),
    slice({ sliceId: SLICE_B, title: 'Fix logout', sliceKind: 'bugfix', state: 'queued', hold: { code: 'waiting_owner', reason: 'Approve it', since: 1 }, workflowSlug: 'bugfix', deliveryMs: null, costUsd: null, costSource: 'unknown', repairs: 0, firstPass: null }),
  ],
};
const step = (over: Partial<Step>): Step => ({
  dispatchId: 'd1', stepName: 'build', stepType: 'agent', role: 'coder', attempt: 1, runner: 'claude', model: 'opus', effort: 'high', state: 'done', outcome: 'ok', verdict: null,
  failureKind: null, summary: null, costUsd: 0.5, costSource: 'estimated', inputTokens: 1_200, outputTokens: 300, cacheReadTokens: 4_000, cacheWriteTokens: 0, thoughtTokens: 0,
  activeMs: MIN, waitMs: 0, createdAt: 0, endedAt: MIN, checkRuns: [], ...over,
});
const CHECK = { checkRunId: 1, command: 'npm test', outcome: 'failed', classification: null, phase: 'initial', durationMs: 45_000, leaseWaitMs: 4_000, cpuMs: 90_000, peakRssMb: 2_048, peakProcs: 17 } as const;
const waterfall = (over: Partial<Waterfall>): Waterfall => ({
  sliceId: SLICE_A, title: 'Add login', sliceKind: 'feature', state: 'completed', hold: null, releaseId: 'rel-1', runId: RUN_2,
  runs: [{ runId: RUN_2, state: 'done', createdAt: 2, endedAt: 3, workflowSlug: 'feature' }, { runId: RUN_1, state: 'failed', createdAt: 1, endedAt: 2, workflowSlug: 'feature' }],
  summary: { deliveryMs: 8 * MIN, queueWaitMs: 0, holdWaitMs: 0, llmActiveMs: 3 * MIN, checkDurationMs: 45_000, checkLeaseWaitMs: 4_000, costUsd: 0.5, reportedCostUsd: 0, estimatedCostUsd: 0.5, costSource: 'estimated', inputTokens: 1_200, outputTokens: 300, cacheReadTokens: 4_000, cacheWriteTokens: 0, thoughtTokens: 0, cacheHitRate: 0.75 },
  steps: [
    step({ activeMs: 50_000, waitMs: 10_000, endedAt: MIN }),
    step({
      dispatchId: 'd2', stepName: 'test', stepType: 'command', runner: null, model: null, effort: null, failureKind: 'tests_failed', summary: 'Two specs failed.', costUsd: null, costSource: 'unknown',
      activeMs: MIN, createdAt: MIN, endedAt: 2 * MIN,
      checkRuns: [CHECK, { ...CHECK, checkRunId: 2, phase: 'baseline', outcome: 'passed', durationMs: 900, leaseWaitMs: null, cpuMs: null, peakRssMb: null, peakProcs: null }],
    }),
  ],
  events: [], truncated: false, ...over,
});
const body = (selector: string) => Array.from(document.body.querySelectorAll(selector));
const text = () => document.body.textContent ?? '';
const click = (node: Element | null | undefined) => act(() => void node?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const button = (label: string | RegExp) => body('button, [role="radio"]').find((node) => (typeof label === 'string' ? node.textContent === label : label.test(node.textContent ?? '')));
const section = (label: string) => body(`section[aria-label="${label}"]`)[0];
const stepRows = () => Array.from(section('Step timeline')?.querySelectorAll('ul:not([aria-label]) > li') ?? []);

function TwoPaneDrilldown() {
  const [sliceId, setSliceId] = useState<SliceId | null>(null);
  return (
    <ReleaseDrilldownSheet
      projectId="p-a"
      releaseId="rel-1"
      selectedSliceId={sliceId}
      backHref="#/p/p-a/efficiency"
      onBack={() => undefined}
      onSelectSlice={setSliceId}
    />
  );
}

test('2-pane release drill orders slices costliest first and keeps rail visible beside embedded waterfall', async () => {
  const view = render(<TwoPaneDrilldown />);
  await view.answer('efficiency.releaseSlices', RELEASE);
  const rail = body('ul[aria-label="Slices"] button');
  expect(rail).toHaveLength(2);
  expect(rail[0]?.textContent).toContain('Add login');
  expect(rail[1]?.textContent).toContain('Fix logout');

  click(rail[0]);
  expect(view.calls('efficiency.sliceWaterfall')).toEqual([{ sliceId: SLICE_A }]);
  await view.answer('efficiency.sliceWaterfall', waterfall({}));
  expect(body('ul[aria-label="Slices"] button')).toHaveLength(2);
  expect(section('Step timeline')?.textContent).toContain('Slice waterfall');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test('standalone waterfall renders frameless 4-figure summary and switches back cleanly', async () => {
  const view = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_A} backLabel="3.1.0" onBack={() => undefined} />);
  const base = waterfall({});
  await view.answer('efficiency.sliceWaterfall', { ...base, summary: { ...base.summary, thoughtTokens: 200 } });
  const figures = section('Slice figures')?.textContent ?? '';
  for (const label of ['Wall time', 'Cost', 'Tries', 'Tokens']) {
    expect(figures).toContain(label);
  }
  // thinking tokens are part of output tokens: 1,200 in + 300 out + 4,000 cached, never plus the 200 thinking
  expect(figures).toContain('Tokens5.5k');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test('the run switcher appears only with more than one run, and the answer to the run last chosen wins over a slower earlier one', async () => {
  const view = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_A} />);
  await view.answer('efficiency.sliceWaterfall', waterfall({}));
  click(button('Run 1'));
  click(button('Run 2'));
  expect(view.calls('efficiency.sliceWaterfall')).toEqual([{ sliceId: SLICE_A }, { sliceId: SLICE_A, runId: RUN_1 }, { sliceId: SLICE_A, runId: RUN_2 }]);
  await view.answer('efficiency.sliceWaterfall', waterfall({ steps: [step({ stepName: 'latest-run-step' })] }), 2);
  await view.answer('efficiency.sliceWaterfall', waterfall({ runId: RUN_1, steps: [step({ stepName: 'stale-run-step' })] }), 1);
  expect(text()).not.toContain('stale-run-step');
  const single = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_B} />);
  await single.answer('efficiency.sliceWaterfall', waterfall({ sliceId: SLICE_B, runs: [{ runId: RUN_2, state: 'done', createdAt: 2, endedAt: 3, workflowSlug: 'feature' }] }));
  expect(body('[aria-label="Run"]')).toHaveLength(1);
});

test('expanding a step shows check runs, and View transcript opens the step session only when one exists', async () => {
  const view = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_A} />);
  await view.answer('efficiency.sliceWaterfall', waterfall({ steps: [step({ sessionId: '66666666-6666-4666-8666-666666666666' as NonNullable<Step['sessionId']> }), step({ dispatchId: 'd2', stepName: 'test', checkRuns: [CHECK] })] }));
  stepRows().forEach((row) => click(row.querySelector('button')));
  expect(text()).toContain('npm test');
  for (const words of ['Opus · High effort (Claude)', 'First run', 'Failed', 'Wait']) expect(text()).toContain(words);
  expect(text()).not.toMatch(/claude\/|@high|[Ll]ease|tests_failed/);
  expect(body('button').filter((node) => node.textContent === 'View transcript')).toHaveLength(1);
  click(button('View transcript'));
  expect(view.transcripts()).toEqual(['66666666-6666-4666-8666-666666666666']);
});

test('drill views render retryable message on read error', async () => {
  const view = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_A} />);
  await view.fail('efficiency.sliceWaterfall', 'slice gone');
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Couldn't read this slice");
  expect(alert?.textContent).toContain('Something went wrong on Relay’s side.');
  click(button('Try again'));
  expect(view.calls('efficiency.sliceWaterfall')).toHaveLength(2);
});

test('side-by-side reviews read as lanes, not tries, a blocking verdict never reads as a pass, and only a second round is a retry', async () => {
  const review = (dispatchId: string, attempt: number, round: number, lane: number, verdict: string) =>
    step({ dispatchId, stepName: 'review', stepType: 'review', attempt, round, lane, laneCount: 2, verdict });
  const first = [review('r1', 1, 1, 1, 'approve'), review('r2', 2, 1, 2, 'changes_needed')];
  const view = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_A} />);
  await view.answer('efficiency.sliceWaterfall', waterfall({ steps: first }));
  expect(section('Slice figures')?.textContent).toContain('Tries1First pass');
  expect(stepRows()[0]?.textContent).toContain('Review · lane 1/2');
  expect(stepRows()[1]?.textContent).toContain('Review · lane 2/2Opus · changes needed');
  expect(text()).not.toContain('try 2');

  const again = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_B} />);
  await again.answer('efficiency.sliceWaterfall', waterfall({ sliceId: SLICE_B, steps: [...first, review('r3', 3, 2, 1, 'approve'), review('r4', 4, 2, 2, 'approve')] }));
  expect(text()).toContain('Tries21 retry');
  expect(text()).toContain('Review · try 2 · lane 2/2');
});
