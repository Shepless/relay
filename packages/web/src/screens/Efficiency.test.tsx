// @vitest-environment jsdom
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { Efficiency } from './Efficiency';
const renderPage = () => renderOnWire(<Efficiency projectId="p-a" />);
afterEach(unmountPages);
const DAY = 86_400_000;
const NOW = 100 * DAY;
const MIN = 60_000;
const SLICE = '11111111-1111-4111-8111-111111111111';
const RANKING = {
  workflowSlug: 'feature', workflowKind: 'delivery', stepName: 'build', runner: 'claude', model: 'opus', effort: 'high', speed: null,
  dispatches: 4, firstPassCount: 3, firstPassRate: 0.75, repairCount: 1, repairRate: 0.25, totalCostUsd: 2.4, avgCostUsd: 0.6,
  reportedCostUsd: 2.4, estimatedCostUsd: 0, costSource: 'reported', totalActiveMs: 480_000, avgActiveMs: 120_000, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 800, cacheWriteTokens: 100, cacheHitRate: null,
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
const TIME = { llmActiveMs: 30 * MIN, llmWaitMs: 0, initialCheckMs: 6 * MIN, mergeRetestMs: 3 * MIN, baselineCheckMs: 0, checkLeaseWaitMs: MIN, queueWaitMs: 12 * MIN, holdWaitMs: 2 * MIN };
const EMPTY = {
  rows: [], checkStats: [], releases: [], spend: EMPTY_SPEND,
  timeSplit: { ...TIME, llmActiveMs: 0, initialCheckMs: 0, mergeRetestMs: 0, checkLeaseWaitMs: 0, queueWaitMs: 0, holdWaitMs: 0 },
  failures: [], verdicts: [], cacheByModel: [], suggestions: [],
};
const SPEND = {
  totalCostUsd: 4.5, reportedCostUsd: 4.5, estimatedCostUsd: 0, costSource: 'reported', uncostedTurns: 0,
  categories: [{ category: 'delivery', dispatches: 5, turns: 9, costUsd: 4.5, reportedCostUsd: 4.5, estimatedCostUsd: 0, costSource: 'reported', activeMs: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null }],
  phases: [{ phase: 'build', dispatches: 5, costUsd: 4.5, reportedCostUsd: 4.5, estimatedCostUsd: 0, costSource: 'reported', activeMs: 1 }],
};
const reportOf = (over: object = {}) => ({
  ...EMPTY, since: NOW - 30 * DAY, until: NOW, rows: [RANKING], checkStats: [CHECK, { ...CHECK, phase: 'merge_retest', runs: 2 }], releases: [RELEASE], spend: SPEND, timeSplit: TIME,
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
  releaseId: 'rel-1', version: '3.1.0', title: 'Login release', totalSlices: 1, truncated: false,
  slices: [{ sliceId: SLICE, title: 'Add login', sliceKind: 'feature', state: 'completed', hold: null, workflowSlug: 'feature', deliveryMs: 5 * MIN, activeMs: 4 * MIN, costUsd: 1.5, costSource: 'reported', dispatches: 3, repairs: 1, firstPass: false, finalVerdict: 'approve' }],
};
const WATERFALL = {
  sliceId: SLICE, title: 'Add login', sliceKind: 'feature', state: 'completed', hold: null, releaseId: 'rel-1', runId: null, runs: [],
  summary: { deliveryMs: 8 * MIN, queueWaitMs: 0, holdWaitMs: 0, llmActiveMs: 3 * MIN, checkDurationMs: 0, checkLeaseWaitMs: 0, costUsd: 0.5, reportedCostUsd: 0.5, estimatedCostUsd: 0, costSource: 'reported', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, cacheHitRate: null },
  steps: [], events: [], truncated: false,
};
const body = (selector: string) => Array.from(document.body.querySelectorAll<HTMLElement>(selector));
const click = (node: Element | null | undefined) => act(() => void node?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const button = (label: string) => body('button, [role="radio"]').find((node) => node.textContent === label);
/** A Radix tab selects on mouse down, not on click. */
const tab = (label: string) => act(() => void body('[role="tab"]').find((node) => node.textContent === label)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
/** The Panel or FlatGroup titled `title`. */
const panel = (title: string) =>
  body('section').find((node) => node.getAttribute('aria-label') === title || node.querySelector(':scope > header')?.textContent?.startsWith(title));
const flatList = (label: string) => body(`[role="list"][aria-label="${label}"] [role="listitem"]`);
const checkRows = () => flatList('Check telemetry');
test('the window selector offers 24 hours to 90 days, reads again over the chosen window and shows only the latest answer', async () => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const screen = renderPage();
  expect(panel('Key metrics')?.textContent).toContain('Total spend');
  expect(panel('Key metrics')?.textContent).toContain('Cache hit rate');
  click(button('24 hours'));
  click(button('7 days'));
  click(button('90 days'));
  expect(screen.calls('efficiency.report')).toEqual([
    { since: NOW - 30 * DAY, until: NOW },
    { since: NOW - DAY, until: NOW },
    { since: NOW - 7 * DAY, until: NOW },
    { since: NOW - 90 * DAY, until: NOW },
  ]);
  await screen.answer('efficiency.report', reportOf(), 2);
  expect(document.querySelector('table')).toBeNull();
  await screen.answer('efficiency.report', reportOf({ rows: [], checkStats: [], releases: [] }));
  tab('Spend & Time');
  expect(checkRows()).toEqual([]);
});
test('choosing a release opens its slices, choosing a slice its waterfall, and closing returns to the overview without reading the report again', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf());
  expect(flatList('Releases')).toHaveLength(1);
  const releaseRow = flatList('Releases')[0]?.querySelector('[role="button"]');
  click(releaseRow);
  expect(screen.calls('efficiency.releaseSlices')).toEqual([{ releaseId: 'rel-1' }]);
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);
  const sliceRow = body('[role="dialog"] [role="button"]')[0];
  click(sliceRow);
  expect(screen.calls('efficiency.sliceWaterfall')).toEqual([{ sliceId: SLICE }]);
  expect(panel('Slices')).toBeUndefined();
  await screen.answer('efficiency.sliceWaterfall', WATERFALL);
  click(button('Back to release'));
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);
  expect(body('[role="dialog"] [role="button"]')).toHaveLength(1);
  click(document.querySelector('button[aria-label="Close"]'));
  expect(body('[role="dialog"]')).toEqual([]);
  expect(flatList('Releases')).toHaveLength(1);
  expect(screen.calls('efficiency.report')).toHaveLength(1);
});
test('Spend & Time renders Spend by work kind and expandable Check telemetry as flat lists without a 13-column table', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf({ checkStats: [{ ...CHECK, cwd: 'packages/web' }, { ...CHECK, phase: 'merge_retest', runs: 2 }] }));
  tab('Spend & Time');
  expect(document.querySelector('table[aria-label="Check telemetry"]')).toBeNull();
  const [kindRow] = flatList('Spend by work kind');
  expect(kindRow?.textContent).toContain('Delivery');
  expect(kindRow?.textContent).toContain('100% of spend');
  const rows = checkRows();
  expect(rows).toHaveLength(2);
  const first = rows[0]!;
  const toggle = first.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(first.textContent).toContain('packages/web/npm test');
  expect(toggle.getAttribute('aria-label')).toMatch(/^packages\/web\/npm test · .+ · 5 runs · avg /);
  expect(first.querySelector('dl')).toBeNull();
  click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  const detail = first.querySelector('dl')!.textContent;
  for (const fact of ['CPU budget', '2.0 cores', 'Parallelism', '3.5', 'Peak procs', '17', 'Timed out', '1 of 5', 'packages/web/']) {
    expect(detail).toContain(fact);
  }
  click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(first.querySelector('dl')).toBeNull();
});
test('every recommendation kind has a button that opens the screen where it is fixed', async () => {
  const screen = renderPage();
  const kinds = {
    cache_bleed: ['Open Workflows', '#/p/p-a/efficiency?settings=workflows'],
    over_provisioned: ['Open Workflows', '#/p/p-a/efficiency?settings=workflows'],
    false_economy: ['Open Workflows', '#/p/p-a/efficiency?settings=workflows'],
    bottleneck: ['Open Workflows', '#/p/p-a/efficiency?settings=workflows'],
    check_oversubscribed: ['Project settings', '#/p/p-a/settings'],
    check_contention: ['Resource governor', '#/p/p-a/efficiency?settings=server.resources'],
    check_high_memory: ['Project settings', '#/p/p-a/settings'],
    check_flaky_timeouts: ['Project settings', '#/p/p-a/settings'],
    check_slow: ['Project settings', '#/p/p-a/settings'],
    merge_retest_overhead: ['Project settings', '#/p/p-a/settings'],
    runner_abort_rate: ['Open Subscriptions', '#/p/p-a/efficiency?settings=subscriptions'],
  } as const;
  const suggestions = Object.keys(kinds).map((kind) => ({ kind, workflowSlug: null, stepName: null, route: null, instead: null, command: null, detail: kind }));
  await screen.answer('efficiency.report', reportOf({ suggestions }));
  tab('Quality & Models');
  const cards = Array.from(panel('Recommendations')?.querySelectorAll('[role="article"]') ?? []);
  expect(cards).toHaveLength(11);
  cards.forEach((card, index) => {
    const [label, hash] = Object.values(kinds)[index] ?? [];
    window.location.hash = '#/p/p-a/efficiency';
    const action = Array.from(card.querySelectorAll('button')).find((node) => node.textContent === label);
    expect(action, label).toBeTruthy();
    click(action);
    expect(window.location.hash).toBe(hash);
  });
});
