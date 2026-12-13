// @vitest-environment jsdom
import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../../transport/react';
import { RelaySocket } from '../../transport/ws';
import { TooltipProvider } from '../../ui/tooltip';
import { ReleaseDrilldownSheet } from './ReleaseDrilldownSheet';
import { SliceWaterfallSheet } from './SliceWaterfallSheet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Release = RpcOutput<'efficiency.releaseSlices'>;
type ReleaseSlice = Release['slices'][number];
type Waterfall = RpcOutput<'efficiency.sliceWaterfall'>;
type Step = Waterfall['steps'][number];

const SLICE_A = '11111111-1111-4111-8111-111111111111' as SliceId;
const SLICE_B = '22222222-2222-4222-8222-222222222222' as SliceId;
const RUN_1 = '33333333-3333-4333-8333-333333333333';
const RUN_2 = '44444444-4444-4444-8444-444444444444';
const MIN = 60_000;

const roots: Root[] = [];

type Sent = { readonly type: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly stream?: { readonly name: string; readonly sessionId?: string } };

/** `node` on a socket over a fake wire: `calls` reads a name's inputs, `answer`/`fail` settle its nth call (the last by default). */
function render(node: React.ReactNode) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider>{node}</TooltipProvider></TransportProvider>));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  return {
    calls: (name: string) => named(name).map((message) => message.call?.input),
    /** The sessions whose transcripts were followed, in order. */
    transcripts: () => sent.filter((message) => message.type === 'stream.sub' && message.stream?.name === 'chat').map((message) => message.stream?.sessionId),
    answer: (name: string, output: object, nth = -1) => say({ type: 'rpc.answer', callId: named(name).at(nth)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
  };
}

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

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
  runs: [
    { runId: RUN_2, state: 'done', createdAt: 2, endedAt: 3, workflowSlug: 'feature' },
    { runId: RUN_1, state: 'failed', createdAt: 1, endedAt: 2, workflowSlug: 'feature' },
  ],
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
/** A Stat's value by its label. */
const stat = (label: string) => body('span.small').find((node) => node.textContent === label)?.nextElementSibling?.textContent;
const panel = (title: string) => body('section').find((node) => node.querySelector(':scope > header')?.textContent?.startsWith(title));
const stepRows = () => Array.from(panel('Step waterfall')?.querySelectorAll('ul:not([aria-label]) > li') ?? []);
const facts = (root: Element) => Object.fromEntries(Array.from(root.querySelectorAll('dt')).map((term) => [term.textContent, term.nextElementSibling?.textContent]));
const stepBars = () => body('[role="img"][aria-label*="working"]') as HTMLElement[];

/** The two sheets as the Efficiency screen holds them: one open at a time, the slice's way back being its release. */
function Drilldown() {
  const [releaseId, setReleaseId] = useState<string | null>('rel-1');
  const [sliceId, setSliceId] = useState<SliceId | null>(null);
  return (
    <>
      <ReleaseDrilldownSheet projectId="p-a" releaseId={sliceId === null ? releaseId : null} onClose={() => setReleaseId(null)} onSelectSlice={setSliceId} />
      <SliceWaterfallSheet projectId="p-a" sliceId={sliceId} onBack={() => setSliceId(null)} onClose={() => { setSliceId(null); setReleaseId(null); }} />
    </>
  );
}

test('the release sheet reads its release and lists each slice with its work type, status from sliceStatusOf, time, cost, repairs and first pass', async () => {
  const sheet = render(<ReleaseDrilldownSheet projectId="p-a" releaseId="rel-1" onClose={() => undefined} onSelectSlice={() => undefined} />);
  expect(sheet.calls('efficiency.releaseSlices')).toEqual([{ releaseId: 'rel-1' }]);
  expect(text()).toContain('Reading the release…');
  await sheet.answer('efficiency.releaseSlices', RELEASE);

  const rows = body('[role="dialog"] [role="button"]');
  expect(body('[role="dialog"]')[0]?.className).toContain('w-sheet-lg');
  expect(rows.map((row) => row.querySelector('.label')?.textContent)).toEqual(['Add login', 'Fix logout']);
  expect(rows.map((row) => row.querySelector('[data-work-type]')?.textContent)).toEqual(['Feature', 'Bug fix']);
  // the status badge is the one `data-tone` element with words; the glyph that leads the row has none
  expect(rows.map((row) => Array.from(row.querySelectorAll('[data-tone]')).map((tone) => tone.textContent).filter(Boolean))).toEqual([['Merged'], ['At gate']]);
  expect(rows[0]?.textContent).toContain('Reported');
  expect(rows[0]?.textContent).toContain('Reworked');
  expect(rows[0]?.textContent).toContain('5.0 min');
  expect(rows[0]?.textContent).toContain('$1.50');
  expect(rows[0]?.textContent).toContain('1 repair');
  expect(rows[1]?.textContent).toContain('No cost data');
  expect(text()).toContain('Login release · 3 slices');
  expect(text()).toContain('Showing the first 2 of 3 slices.');
});

test('the release sheet says when its read failed, offering a retry, and when the release has no slices', async () => {
  const sheet = render(<ReleaseDrilldownSheet projectId="p-a" releaseId="rel-1" onClose={() => undefined} onSelectSlice={() => undefined} />);
  await sheet.fail('efficiency.releaseSlices', 'engine asleep');
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('The release could not be read: engine asleep');
  click(button('Retry'));
  expect(sheet.calls('efficiency.releaseSlices')).toHaveLength(2);
  expect(text()).toContain('Reading the release…'); // the earlier failure is not shown for the read in flight
  await sheet.answer('efficiency.releaseSlices', { ...RELEASE, slices: [], totalSlices: 0, truncated: false });
  expect(text()).toContain('This release has no slices.');
});

test('choosing a slice opens its waterfall with a way back to the release', async () => {
  const sheet = render(<Drilldown />);
  await sheet.answer('efficiency.releaseSlices', RELEASE);
  click(body('[role="dialog"] [role="button"]')[1]);
  expect(sheet.calls('efficiency.sliceWaterfall')).toEqual([{ sliceId: SLICE_B }]);
  expect(panel('Slices')).toBeUndefined();
  expect(text()).toContain('Reading the slice…');
  await sheet.answer('efficiency.sliceWaterfall', waterfall({ sliceId: SLICE_B, title: 'Fix logout', sliceKind: 'bugfix', state: 'queued', hold: { code: 'waiting_owner', reason: 'Approve it', since: 1 } }));
  expect(text()).toContain('Fix logout');
  expect(text()).toContain('At gate');

  click(button('Back to release'));
  expect(sheet.calls('efficiency.releaseSlices')).toHaveLength(2);
  await sheet.answer('efficiency.releaseSlices', RELEASE);
  expect(body('[role="dialog"] [role="button"]')).toHaveLength(2);
  expect(text()).not.toContain('Back to release');
});

test('the waterfall draws each step as a proportional bar, outlines and labels the failed one, and shows each check run\'s telemetry when the step opens', async () => {
  const sheet = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_A} onClose={() => undefined} />);
  await sheet.answer('efficiency.sliceWaterfall', waterfall({}));

  expect(['Delivery', 'Model time', 'Lease wait', 'Cost', 'Cache hit'].map(stat)).toEqual(['8.0 min', '3.0 min', '4.0 s', '$0.500Estimated', '75%']);
  expect(Array.from(panel('Step waterfall')?.querySelectorAll('[aria-label="Legend"] li') ?? [], (item) => [item.textContent, item.firstElementChild?.getAttribute('style')])).toEqual(
    ['Agent', 'Command', 'Review', 'Repair', 'Merge'].map((name, at) => [name, `background: var(--series-${at + 1});`]),
  );
  expect(stepRows().map((row) => row.querySelector('button')?.textContent)).toEqual(['build', 'testFailed']);
  expect(stepBars().map((bar) => [bar.style.left, bar.style.width])).toEqual([['0%', '50%'], ['50%', '50%']]);
  expect(stepBars().map((bar) => bar.firstElementChild?.getAttribute('style'))).toEqual([expect.stringContaining('var(--series-1)'), expect.stringContaining('var(--series-2)')]);
  expect(stepBars().map((bar) => bar.className.includes('ring-destructive'))).toEqual([false, true]);
  expect(body('[role="img"][aria-label*="working"]')[0]?.getAttribute('aria-label')).toBe('build: 50.0 s working, 10.0 s waiting');
  expect(text()).not.toContain('npm test'); // folded until the step opens

  click(button('build'));
  expect(facts(panel('Step waterfall')?.querySelector('dl') as Element)).toMatchObject({ Route: 'claude/opus@high', Time: '50.0 s working · 10.0 s waiting', Cost: '$0.500Estimated', Tokens: '1.2k in · 300 out · 4.0k cached' });
  click(button(/^test/));
  const checks = body('[aria-label="Check runs of test"] > li');
  expect(checks.map((check) => Array.from(check.querySelectorAll('div:first-child > span')).map((badge) => badge.textContent))).toEqual([['Initial', 'failed'], ['Baseline', 'passed']]);
  expect(checks.map((check) => facts(check))).toEqual([
    { Duration: '45.0 s', 'Lease wait': '4.0 s', 'CPU time': '1.5 min', 'Peak RAM': '2048 MB', 'Peak procs': '17' },
    { Duration: '900 ms', 'Lease wait': '—', 'CPU time': '—', 'Peak RAM': '—', 'Peak procs': '—' },
  ]);
  expect(text()).toContain('Tests failed');
  expect(text()).toContain('Two specs failed.');
});

test('the run switcher appears only with more than one run, and the answer to the run last chosen wins over a slower earlier one', async () => {
  const sheet = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_A} onClose={() => undefined} />);
  await sheet.answer('efficiency.sliceWaterfall', waterfall({}));
  expect(body('[role="radio"]').map((radio) => radio.textContent)).toEqual(['Run 2', 'Run 1']);

  click(button('Run 1'));
  click(button('Run 2'));
  expect(sheet.calls('efficiency.sliceWaterfall')).toEqual([{ sliceId: SLICE_A }, { sliceId: SLICE_A, runId: RUN_1 }, { sliceId: SLICE_A, runId: RUN_2 }]);
  await sheet.answer('efficiency.sliceWaterfall', waterfall({ steps: [step({ stepName: 'latest-run-step' })] }), 2);
  await sheet.answer('efficiency.sliceWaterfall', waterfall({ runId: RUN_1, steps: [step({ stepName: 'stale-run-step' })] }), 1);
  expect(text()).toContain('latest-run-step');
  expect(text()).not.toContain('stale-run-step');

  const single = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_B} onClose={() => undefined} />);
  await single.answer('efficiency.sliceWaterfall', waterfall({ sliceId: SLICE_B, runs: [{ runId: RUN_2, state: 'done', createdAt: 2, endedAt: 3, workflowSlug: 'feature' }] }));
  expect(body('[aria-label="Run"]')).toHaveLength(1); // the first sheet's only
});

test('a step whose outcome failed or timed out is marked failed even without a failure kind', async () => {
  const sheet = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_A} onClose={() => undefined} />);
  await sheet.answer('efficiency.sliceWaterfall', waterfall({ steps: [step({ outcome: 'failed' }), step({ dispatchId: 'd2', outcome: 'timed_out', createdAt: MIN, endedAt: 2 * MIN })] }));
  expect(stepBars().map((bar) => bar.className.includes('ring-destructive'))).toEqual([true, true]);
  expect(stepRows().map((row) => row.querySelector('button')?.textContent)).toEqual(['buildFailed', 'buildFailed']);
});

test('the waterfall says when its read failed or the slice has no steps, and marks a cut step list', async () => {
  const sheet = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_A} onBack={() => undefined} onClose={() => undefined} />);
  await sheet.fail('efficiency.sliceWaterfall', 'no such slice');
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('The slice could not be read: no such slice');
  click(button('Retry'));
  await sheet.answer('efficiency.sliceWaterfall', waterfall({ steps: [], runs: [], runId: null }));
  expect(text()).toContain('This slice has no steps yet.');

  const cut = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_B} onClose={() => undefined} />);
  await cut.answer('efficiency.sliceWaterfall', waterfall({ truncated: true }));
  expect(text()).toContain('Some history for this slice was trimmed; the summary counts every step.');
});

test('View transcript opens the step\'s session in the read-only transcript, and only a step with a session offers it', async () => {
  const sheet = render(<SliceWaterfallSheet projectId="p-a" sliceId={SLICE_A} onClose={() => undefined} />);
  await sheet.answer('efficiency.sliceWaterfall', waterfall({ steps: [step({ sessionId: '66666666-6666-4666-8666-666666666666' as NonNullable<Step['sessionId']> }), step({ dispatchId: 'd2', stepName: 'test' })] }));
  stepRows().forEach((row) => click(row.querySelector('button')));
  expect(body('button').filter((node) => node.textContent === 'View transcript')).toHaveLength(1);
  click(button('View transcript'));
  expect(text()).toContain('Add login · build');
  expect(sheet.transcripts()).toEqual(['66666666-6666-4666-8666-666666666666']);
});
