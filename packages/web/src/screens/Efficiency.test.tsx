// @vitest-environment jsdom
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { Efficiency } from './Efficiency';

const renderPage = () => {
  window.location.hash = '#/p/p-a/efficiency';
  return renderOnWire(<Efficiency projectId="p-a" />);
};
const setMedia = (matchesQuery: (query: string) => boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: matchesQuery(query),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
};
const setPhone = (matches: boolean) => setMedia(() => matches);

afterEach(() => {
  unmountPages();
  window.location.hash = '';
  delete (window as Partial<Window>).matchMedia;
});

const DAY = 86_400_000;
const NOW = 100 * DAY;
const MIN = 60_000;
const SLICE_A = '11111111-1111-4111-8111-111111111111';
const WORKER = '55555555-3333-4444-8555-666666666666';
const SLICE_B = '22222222-2222-4222-8222-222222222222';
const RANKING = {
  workflowSlug: 'feature', workflowKind: 'delivery', stepType: 'agent', stepName: 'build', runner: 'claude', model: 'opus', effort: 'high', speed: null,
  firstAttemptCount: 4, firstAttemptCostUsd: 2.4, firstAttemptActiveMs: 480_000, firstAttemptTokens: 2400, reworkTokens: 600,
  dispatches: 4, firstPassCount: 3, firstPassRate: 0.75, finalPassRate: 1, repairCount: 1, repairRate: 0.25, totalCostUsd: 2.4, avgCostUsd: 0.6,
  reportedCostUsd: 2.4, estimatedCostUsd: 0, costSource: 'reported', effectiveCostUsd: 0.75, reworkCostUsd: 0.6, reworkActiveMs: 120_000,
  totalActiveMs: 480_000, avgActiveMs: 120_000, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 800, cacheWriteTokens: 100, cacheHitRate: null,
};
const CHECK = {
  command: 'npm test', phase: 'initial', runs: 5, passed: 3, failed: 1, timedOut: 1, didNotRun: 0, totalDurationMs: 300_000, avgDurationMs: 60_000, maxDurationMs: 95_000,
  measuredRuns: 4, avgLeaseWaitMs: 4_200, maxLeaseWaitMs: 9_000, avgCpuBudget: 2, cpuMs: 900_000, cpuParallelism: 3.5, peakRssMb: 2048, peakProcs: 17,
  avgHostLoadBefore: 1.25, maxHostLoadPeak: 4,
};
const RELEASE = {
  releaseId: 'rel-1', version: '3.1.0', title: 'Login release', milestoneCode: 'M40', milestoneTitle: 'Login', state: 'released', createdAt: 1, releasedAt: Date.UTC(2026, 11, 8),
  sliceCount: 4, costedSliceCount: 4, measuredSliceCount: 4, totalCostUsd: 4, costPerSliceUsd: 1, reportedCostUsd: 4, estimatedCostUsd: 0, costSource: 'reported',
  avgDeliveryMs: 20 * MIN, medianDeliveryMs: 18 * MIN, firstPassRate: 0.75, reworkRate: 0.25, repairDispatches: 1,
};
const EMPTY_SPEND = { totalCostUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0, costSource: 'unknown', uncostedTurns: 0, categories: [], phases: [] };
const TIME = { llmActiveMs: 30 * MIN, llmWaitMs: 0, initialCheckMs: 6 * MIN, mergeRetestMs: 3 * MIN, baselineCheckMs: 1 * MIN, checkLeaseWaitMs: MIN, queueWaitMs: 12 * MIN, holdWaitMs: 2 * MIN };
const EMPTY = {
  since: NOW - 30 * DAY, until: NOW, rows: [], checkStats: [], releases: [], spend: EMPTY_SPEND,
  timeSplit: { ...TIME, llmActiveMs: 0, initialCheckMs: 0, mergeRetestMs: 0, baselineCheckMs: 0, checkLeaseWaitMs: 0, queueWaitMs: 0, holdWaitMs: 0 },
  failures: [], verdicts: [], cacheByModel: [], suggestions: [], checkHealth: { waits: [], slowdowns: [], flakes: [] },
};
const SPEND = {
  totalCostUsd: 5.5, reportedCostUsd: 5.5, estimatedCostUsd: 0, costSource: 'reported', uncostedTurns: 0,
  categories: [{ category: 'delivery', dispatches: 5, turns: 9, costUsd: 5.5, reportedCostUsd: 5.5, estimatedCostUsd: 0, costSource: 'reported', activeMs: 30 * MIN, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null }],
  phases: [
    { phase: 'build', dispatches: 4, costUsd: 4.5, reportedCostUsd: 4.5, estimatedCostUsd: 0, costSource: 'reported', activeMs: 20 * MIN },
    { phase: 'repair', dispatches: 1, costUsd: 1.0, reportedCostUsd: 1.0, estimatedCostUsd: 0, costSource: 'reported', activeMs: 10 * MIN },
  ],
};
const reportOf = (over: object = {}) => ({
  ...EMPTY, since: NOW - 30 * DAY, until: NOW, rows: [RANKING],
  checkStats: [
    CHECK,
    { ...CHECK, phase: 'merge_retest', runs: 2, passed: 2, failed: 0, timedOut: 0, totalDurationMs: 120_000, maxDurationMs: 70_000, peakRssMb: 2868 },
    { ...CHECK, phase: 'baseline', runs: 1, passed: 1, failed: 0, timedOut: 0, totalDurationMs: 60_000, maxDurationMs: 60_000 },
  ],
  releases: [RELEASE], spend: SPEND, timeSplit: TIME,
  failures: [{ failureKind: 'tests_failed', count: 2, timeLostMs: MIN, costLostUsd: 0.5 }],
  verdicts: [{ verdict: 'approve', count: 3, totalActiveMs: MIN, totalCostUsd: 1 }],
  cacheByModel: [{ runner: 'claude', model: 'opus', dispatches: 2, inputTokens: 100, outputTokens: 10, cacheReadTokens: 300, cacheWriteTokens: 0, thoughtTokens: 0, totalCostUsd: 1, reportedCostUsd: 1, estimatedCostUsd: 0, costSource: 'reported', cacheHitRate: 0.75 }],
  suggestions: [
    { kind: 'check_oversubscribed', workflowSlug: null, stepName: null, route: null, instead: null, command: 'npm test', detail: 'npm test runs 3.5x parallel on a 2-core budget.' },
    { kind: 'over_provisioned', workflowSlug: 'feature', stepName: 'build', route: 'claude/opus@high', instead: 'claude/sonnet@medium', detail: 'A cheaper model passes as often.' },
  ],
  ...over,
});
const RELEASE_SLICES = {
  releaseId: 'rel-1', version: '3.1.0', title: 'Login release', totalSlices: 2, truncated: false,
  slices: [
    { sliceId: SLICE_A, title: 'Cheap slice', sliceKind: 'feature', state: 'completed', hold: null, workflowSlug: 'feature', deliveryMs: 5 * MIN, activeMs: 4 * MIN, costUsd: 1.5, costSource: 'reported', dispatches: 1, repairs: 0, firstPass: true, finalVerdict: 'approve' },
    { sliceId: SLICE_B, title: 'Expensive slice', sliceKind: 'feature', state: 'completed', hold: null, workflowSlug: 'feature', deliveryMs: 12 * MIN, activeMs: 9 * MIN, costUsd: 8.2, costSource: 'reported', dispatches: 3, repairs: 2, firstPass: false, finalVerdict: 'approve' },
  ],
};
const WATERFALL = {
  sliceId: SLICE_B, title: 'Expensive slice', sliceKind: 'feature', state: 'completed', hold: null, releaseId: 'rel-1', runId: null, runs: [],
  summary: { deliveryMs: 12 * MIN, queueWaitMs: 0, holdWaitMs: 0, llmActiveMs: 9 * MIN, checkDurationMs: 0, checkLeaseWaitMs: 0, costUsd: 8.2, reportedCostUsd: 8.2, estimatedCostUsd: 0, costSource: 'reported', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, cacheHitRate: null },
  steps: [], events: [], truncated: false,
};

const body = (selector: string) => Array.from(document.body.querySelectorAll<HTMLElement>(selector));
const click = (node: Element | null | undefined) => act(() => void node?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const clickAndPop = async (node: Element | null | undefined) => {
  const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
  click(node);
  await act(() => popped);
};
const button = (label: string) => body('button, [role="radio"]').find((node) => node.textContent === label);
const section = (label: string) => body(`section[aria-label="${label}"]`)[0];
const tableRows = (label: string) => Array.from(body(`[role="table"][aria-label="${label}"] [role="row"]`));

test('one-page editorial canvas shows jump links, window picker, loading shimmer, and keeps only the latest report answer', async () => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const screen = renderPage();
  expect(body('nav[aria-label="Sections"] button').map((node) => node.textContent)).toEqual([
    'Overview', 'Models & quality', 'Time & money', 'Releases',
  ]);
  expect(section('Key metrics')?.textContent).toContain('Total spend');
  expect(section('Key metrics')?.textContent).toContain('Rework & wait tax');
  expect(document.querySelector('[role="tab"]')).toBeNull();
  expect(body('[role="radio"]').map((node) => node.textContent)).toEqual(['24h', '7d', '30d', '90d']);
  click(button('24h'));
  click(button('7d'));
  click(button('90d'));
  expect(screen.calls('efficiency.report')).toEqual([
    { since: NOW - 30 * DAY, until: NOW },
    { since: NOW - DAY, until: NOW },
    { since: NOW - 7 * DAY, until: NOW },
    { since: NOW - 90 * DAY, until: NOW },
  ]);
  await screen.answer('efficiency.report', reportOf(), 2);
  await screen.answer('efficiency.report', reportOf({
    rows: [
      { ...RANKING, dispatches: 6 },
      { ...RANKING, stepType: 'repair', stepName: 'fix', firstPassCount: 4, firstPassRate: 1, reworkCostUsd: 0 },
    ],
    checkStats: [],
    releases: [],
  }));
  expect(section('Key metrics')?.textContent).toContain('75%3 of 4 first attempts passed');
  expect(section('Cost vs. first-pass quality')).toBeTruthy();
  expect(section('Where time & money go')).toBeTruthy();
  expect(section('Check suite health')?.textContent).toContain('No check runs in this window.');
  expect(section('Release efficiency')?.textContent).toContain('No releases yet');
});

test('phone uses compact 1-line jump links, offers Show 30 days on empty window, and retryable error state hides stale metrics', async () => {
  setPhone(true);
  const screen = renderPage();
  expect(body('nav[aria-label="Sections"] button').map((node) => node.textContent)).toEqual([
    'Overview', 'Models', 'Spend', 'Releases',
  ]);
  await screen.fail('efficiency.report', 'engine waking');
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Couldn't read the efficiency report");
  expect(alert?.textContent).toContain('Something went wrong on Relay’s side.');
  expect(section('Key metrics')).toBeUndefined();
  click(button('Try again'));
  expect(screen.calls('efficiency.report')).toHaveLength(2);
  await screen.answer('efficiency.report', EMPTY);
  expect(section('Key metrics')).toBeUndefined();
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Nothing ran in this window yet');
  // Switch to 24h to show the "Show 30 days" action button
  click(button('24h'));
  await screen.answer('efficiency.report', EMPTY);
  click(button('Show 30 days'));
  expect(screen.calls('efficiency.report')).toHaveLength(4);
});

test('BreakdownSection fuses phases with Time/Cost switcher and CheckTelemetry consolidates initial, merge_retest, and baseline per command', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf({
    checkStats: [
      { ...CHECK, cwd: 'packages/web' },
      { ...CHECK, cwd: 'packages/web', phase: 'merge_retest', runs: 2, passed: 2, failed: 0, timedOut: 0, totalDurationMs: 120_000, maxDurationMs: 70_000, peakRssMb: 2868 },
      { ...CHECK, cwd: 'packages/web', phase: 'baseline', runs: 1, passed: 1, failed: 0, timedOut: 0, totalDurationMs: 60_000, maxDurationMs: 60_000 },
      { ...CHECK, command: 'npm run lint', phase: 'initial', runs: 3, passed: 3, failed: 0, timedOut: 0, totalDurationMs: 90_000 },
    ],
  }));

  const phaseSection = section('Where time & money go')!;
  const phaseTable = phaseSection.querySelector('[role="table"][aria-label="Work by phase"]')!;
  expect(phaseTable.textContent).toContain('Build');
  expect(phaseTable.textContent).toContain('Checks');
  expect(phaseTable.textContent).toContain('Repair');
  expect(phaseTable.textContent).toContain('Waiting');
  // Toggle Time -> Cost
  click(Array.from(phaseSection.querySelectorAll('button')).find((b) => b.textContent === 'Cost'));
  const phaseRowsAfter = Array.from(phaseTable.querySelectorAll('[role="row"]')).slice(1);
  expect(phaseRowsAfter[0]?.textContent).toContain('Build');

  const checkDataRows = tableRows('Check commands').slice(1);
  // 3 phases for packages/web/npm test merged into 1 row + 1 row for npm run lint = 2 rows total
  expect(checkDataRows).toHaveLength(2);
  const merged = checkDataRows[0]!;
  expect(merged.textContent).toContain('packages/web/npm test');
  expect(merged.textContent).toContain('First run: 5 · Re-run before merging: 2 · Before any changes: 1 · Ran out of time: 1');
  expect(merged.textContent).toContain('25% fail'); // (1 failed + 1 timeout) / (5 + 2 + 1) = 2/8 = 25%
  expect(merged.textContent).toContain('2.8 GB');
  const toggle = merged.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  const detail = merged.querySelector('dl')!.textContent ?? '';
  for (const fact of ['Processors allowed', '2.0 cores', 'Peak processes', '17', 'Ran out of time', '1 of 8', 'packages/web/']) {
    expect(detail).toContain(fact);
  }
});

test('Parallelism & queue wait diagnoses the wait, never rounds a real wait away, and shows its empty state', async () => {
  const screen = renderPage();
  const figures = { avgConcurrency: 1.3, peakConcurrency: 4, singleSlicePct: 80, depWaitMs: 4_320 * MIN, readyWaitMs: 2 * MIN, slicesBuilt: 177 };
  const answer = async (parallelism: object) => {
    click(body('button[aria-label="Refresh"]')[0]);
    await screen.answer('efficiency.report', reportOf({ timeSplit: { ...TIME, parallelism } }), screen.calls('efficiency.report').length - 1);
    return section('Parallelism & queue wait');
  };

  await screen.answer('efficiency.report', reportOf());
  expect(section('Parallelism & queue wait')).toBeUndefined();

  const blocked = await answer(figures);
  expect(blocked?.textContent).toContain('177 slices built');
  expect(blocked?.textContent).toContain('more slots would not');
  expect(blocked?.textContent).toContain('1.3×');
  expect(blocked?.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
    'Queue wait: 99.9% blocked by dependencies, 0.1% waiting for a build or test slot',
  );
  expect(blocked?.querySelector('a')).toBeNull();

  const slotBound = await answer({ ...figures, avgConcurrency: 2.8, depWaitMs: 65 * MIN, readyWaitMs: 35 * MIN });
  expect(slotBound?.textContent).toContain('About 35% of the wait is for a free slot');
  expect(slotBound?.querySelector('a')?.getAttribute('href')).toContain('settings=server.resources');

  const idle = await answer({ ...figures, avgConcurrency: null, singleSlicePct: null, peakConcurrency: 0, slicesBuilt: 0 });
  expect(idle?.textContent).toContain('No slices were built in this window.');
});

test('desktop Release efficiency drills into URL-backed 2-pane costliest-first slice rail and embedded waterfall without re-fetching report', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf());
  const relRows = tableRows('Releases').slice(1);
  expect(relRows).toHaveLength(1);
  expect(relRows[0]?.textContent).toContain('3.1.0');
  click(relRows[0]?.querySelector('button'));
  expect(window.location.hash).toBe('#/p/p-a/efficiency?release=rel-1');
  expect(screen.calls('efficiency.releaseSlices')).toEqual([{ releaseId: 'rel-1' }]);
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);

  const railButtons = body('ul[aria-label="Slices"] button');
  expect(railButtons).toHaveLength(2);
  // Sorted costliest first: Expensive slice ($8.20) before Cheap slice ($1.50)
  expect(railButtons[0]?.textContent).toContain('Expensive slice');
  expect(railButtons[1]?.textContent).toContain('Cheap slice');

  click(railButtons[0]);
  expect(window.location.hash).toBe(`#/p/p-a/efficiency?release=rel-1&slice=${SLICE_B}`);
  expect(screen.calls('efficiency.sliceWaterfall')).toEqual([{ sliceId: SLICE_B }]);
  await screen.answer('efficiency.sliceWaterfall', WATERFALL);
  // Both left slice rail and right waterfall stay mounted in 2-pane layout
  expect(body('ul[aria-label="Slices"] button')).toHaveLength(2);
  expect(section('Step timeline')?.textContent).toContain('Slice waterfall');
  expect(document.querySelector('[data-slot="detail-header"]')?.textContent).toContain('Expensive slice');

  await clickAndPop(document.querySelector('button[aria-label="Back to Releases"]'));
  expect(window.location.hash).toBe('#/p/p-a/efficiency');
  expect(tableRows('Releases').slice(1)).toHaveLength(1);
  expect(screen.calls('efficiency.report')).toHaveLength(1);
});

test('on 390px phone, release and slice push DrillPage headers without re-fetching efficiency.report', async () => {
  setPhone(true);
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf());
  click(tableRows('Releases')[1]?.querySelector('button'));
  expect(window.location.hash).toBe('#/p/p-a/efficiency?release=rel-1');
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);
  expect(document.querySelector('button[aria-label="Back to Efficiency"]')).toBeTruthy();
  click(body('ul[aria-label="Slices"] button')[0]);
  expect(window.location.hash).toBe(`#/p/p-a/efficiency?release=rel-1&slice=${SLICE_B}`);
  await screen.answer('efficiency.sliceWaterfall', WATERFALL);
  await clickAndPop(document.querySelector('button[aria-label="Back to 3.1.0"]'));
  expect(window.location.hash).toBe('#/p/p-a/efficiency?release=rel-1');
  expect(screen.calls('efficiency.report')).toHaveLength(1);
});

test('Top savings merges the same route across workflows and caps the ranked result at five', async () => {
  const screen = renderPage();
  const route = { kind: 'over_provisioned', workflowSlug: 'feature', stepName: 'build', route: 'claude/opus', instead: 'claude/sonnet', detail: '' };
  const suggestions = [
    { ...route, savingUsd: 1 },
    { ...route, workflowSlug: 'bugfix', savingUsd: 3 },
    ...['a', 'b', 'c', 'd', 'e'].map((command) => ({
      kind: 'check_slow', workflowSlug: null, stepName: null, route: null, instead: null, command, impactMs: 1_000_000, detail: '',
    })),
  ];
  await screen.answer('efficiency.report', reportOf({ suggestions }));
  const recs = section('Top savings & bottlenecks')!;
  expect(recs.textContent).toContain('7 findings grouped into 6 · top 5 by impact');
  const cards = recs.querySelectorAll('[role="article"]');
  expect(cards).toHaveLength(5);
  expect(cards[0]?.textContent).toContain('×2');
  expect(cards[0]?.textContent).toContain('$3.00');
});

test.each([
  [['cache_bleed', 'false_economy', 'over_provisioned', 'bottleneck'], '#/p/p-a/efficiency?settings=workflows'],
  [['check_oversubscribed', 'check_flaky_timeouts', 'check_high_memory', 'check_slow', 'merge_retest_overhead'], '#/p/p-a/settings'],
  [['check_contention'], '#/p/p-a/efficiency?settings=server.resources'],
  [['runner_abort_rate'], '#/p/p-a/efficiency?settings=subscriptions'],
] as const)('advisor actions for %j open their fix destination', async (kinds, destination) => {
  const screen = renderPage();
  const suggestions = kinds.map((kind) => ({ kind, workflowSlug: null, stepName: null, route: null, instead: null, detail: '' }));
  await screen.answer('efficiency.report', reportOf({ suggestions }));
  const buttons = section('Top savings & bottlenecks')!.querySelectorAll('[role="article"] button');
  expect(buttons).toHaveLength(kinds.length);
  for (const action of Array.from(buttons)) {
    window.location.hash = '#/p/p-a/efficiency';
    click(action);
    expect(window.location.hash).toBe(destination);
  }
});

test('Check Health names a machine that fails checks passing elsewhere, falling back when it is not listed', async () => {
  const screen = renderPage();
  const health = { waits: [], slowdowns: [], flakes: [], machines: [{ workerId: WORKER, slices: 3, lastSeenAt: Date.now() }, { workerId: 'w-gone', slices: 1, lastSeenAt: Date.now() }] };
  await screen.answer('efficiency.report', reportOf({ checkHealth: health }));
  await screen.answer('global.workers', { serverVersion: '3.93.0', workers: [{ id: WORKER, name: 'Mac mini', status: 'online', paused: false, labels: [], capabilities: null, createdAt: 0, lastSeenAt: null, telemetry: null, running: 0, slots: 1, signIns: [] }], requests: [], setups: [] });
  const text = section('Check health')?.textContent ?? '';
  expect(text).toContain('Fails checks that pass on another computer');
  expect(text).toContain('Mac mini');
  expect(text).toContain('3 slices affected');
  expect(text).toContain('A worker computer that is no longer listed');
  expect(text).toContain('1 slice affected');
});
