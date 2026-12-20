// @vitest-environment jsdom
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { Efficiency } from './Efficiency';

const renderPage = () => {
  window.location.hash = '#/p/p-a/efficiency';
  return renderOnWire(<Efficiency projectId="p-a" />);
};
const setPhone = (matches: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
};
afterEach(() => {
  unmountPages();
  window.location.hash = '';
  delete (window as Partial<Window>).matchMedia;
});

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
const clickAndPop = async (node: Element | null | undefined) => {
  const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
  click(node);
  await act(() => popped);
};
const button = (label: string) => body('button, [role="radio"]').find((node) => node.textContent === label);
/** A Radix tab selects on mouse down, not on click. */
const tab = (label: string) => act(() => void body('[role="tab"]').find((node) => node.textContent === label)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
/** The Panel or FlatGroup titled `title`. */
const panel = (title: string) =>
  body('section').find((node) => node.getAttribute('aria-label') === title || node.querySelector(':scope > header')?.textContent?.startsWith(title));
/** The FlatGroup titled `label`. */
const group = (label: string) => body(`section[aria-label="${label}"]`)[0];
const flatList = (label: string) => body(`[role="list"][aria-label="${label}"] [role="listitem"]`);
const checkRows = () => flatList('Check telemetry');

test('compact 24h to 90d window selector reads again over the chosen window, shows FlatGroup skeletons while loading, and keeps only the latest answer', async () => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const screen = renderPage();
  expect(panel('Key metrics')?.textContent).toContain('Total spend');
  expect(panel('Key metrics')?.textContent).toContain('Cache hit rate');
  expect(group('Releases')?.querySelector('[role="list"]')).toBeTruthy();
  expect(document.querySelector('[data-slot="panel"]')).toBeNull();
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
  expect(document.querySelector('table')).toBeNull();
  await screen.answer('efficiency.report', reportOf({ rows: [], checkStats: [], releases: [] }));
  tab('Spend & Time');
  expect(checkRows()).toEqual([]);
});

test('phone renders Releases | Spend | Quality touch tabs with compact window segments in a sub-bar, and load errors offer Try again', async () => {
  setPhone(true);
  const screen = renderPage();
  expect(body('[role="tab"]').map((node) => node.textContent)).toEqual(['Releases', 'Spend', 'Quality']);
  expect(body('[role="radio"]').map((node) => node.textContent)).toEqual(['24h', '7d', '30d', '90d']);
  await screen.fail('efficiency.report', 'engine waking');
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Couldn't read the efficiency report");
  expect(alert?.textContent).toContain('engine waking');
  expect(panel('Key metrics')).toBeUndefined();
  click(button('Try again'));
  expect(screen.calls('efficiency.report')).toHaveLength(2);
  await screen.answer('efficiency.report', reportOf());
  expect(flatList('Releases')).toHaveLength(1);
});

test('choosing a release and slice drills via URL (?release=&slice=) inline on desktop without re-fetching efficiency.report', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf());
  expect(flatList('Releases')).toHaveLength(1);
  click(flatList('Releases')[0]?.querySelector('[role="button"]'));
  expect(window.location.hash).toBe('#/p/p-a/efficiency?release=rel-1');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(screen.calls('efficiency.releaseSlices')).toEqual([{ releaseId: 'rel-1' }]);
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);
  expect(document.querySelector('[data-slot="detail-header"]')?.textContent).toContain('All releases');
  click(flatList('Slices')[0]?.querySelector('[role="button"]'));
  expect(window.location.hash).toBe(`#/p/p-a/efficiency?release=rel-1&slice=${SLICE}`);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(screen.calls('efficiency.sliceWaterfall')).toEqual([{ sliceId: SLICE }]);
  expect(panel('Slices')).toBeUndefined();
  await screen.answer('efficiency.sliceWaterfall', WATERFALL);
  expect(document.querySelector('[data-slot="detail-header"]')?.textContent).toContain('3.1.0');
  await clickAndPop(document.querySelector('button[aria-label="Back to 3.1.0"]'));
  expect(window.location.hash).toBe('#/p/p-a/efficiency?release=rel-1');
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);
  expect(flatList('Slices')).toHaveLength(1);
  await clickAndPop(document.querySelector('button[aria-label="Back to All releases"]'));
  expect(window.location.hash).toBe('#/p/p-a/efficiency');
  expect(flatList('Releases')).toHaveLength(1);
  expect(screen.calls('efficiency.report')).toHaveLength(1);
});

test('on 390px phone, release and slice push DrillPage headers without opening bottom sheets or re-fetching efficiency.report', async () => {
  setPhone(true);
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf());
  click(flatList('Releases')[0]?.querySelector('[role="button"]'));
  expect(window.location.hash).toBe('#/p/p-a/efficiency?release=rel-1');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);
  expect(document.querySelector('button[aria-label="Back to Efficiency"]')).toBeTruthy();
  click(flatList('Slices')[0]?.querySelector('[role="button"]'));
  expect(window.location.hash).toBe(`#/p/p-a/efficiency?release=rel-1&slice=${SLICE}`);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await screen.answer('efficiency.sliceWaterfall', WATERFALL);
  await clickAndPop(document.querySelector('button[aria-label="Back to 3.1.0"]'));
  expect(window.location.hash).toBe('#/p/p-a/efficiency?release=rel-1');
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

function listItems(label: string): Element[] {
  const section = group(label);
  expect(section, label).toBeTruthy();
  const list = section!.querySelector('[role="list"]');
  expect(list, `${label} list`).toBeTruthy();
  return Array.from(list!.querySelectorAll('[role="listitem"]'));
}

test('Quality & Models renders FlatGroup diagnostics with BrandIcon meters and ModelBadge step comparisons', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf({
    failures: [
      { failureKind: 'tests_failed', count: 2, timeLostMs: MIN, costLostUsd: 0.5 },
      { failureKind: 'legacy_kind', count: 1, timeLostMs: 30_000, costLostUsd: 0.1 },
    ],
    cacheByModel: [
      { runner: 'claude', model: 'claude-opus-4-6', dispatches: 2, inputTokens: 100, outputTokens: 10, cacheReadTokens: 300, cacheWriteTokens: 0, thoughtTokens: 0, totalCostUsd: 1, reportedCostUsd: 1, estimatedCostUsd: 0, costSource: 'reported', cacheHitRate: 0.75 },
      { runner: 'agy', model: 'gemini-4-argon', dispatches: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalCostUsd: 0.2, reportedCostUsd: 0.2, estimatedCostUsd: 0, costSource: 'reported', cacheHitRate: null },
    ],
    rows: [
      { ...RANKING, model: 'claude-opus-4-6', effort: 'high', dispatches: 4 },
      { ...RANKING, runner: 'agy', model: 'gemini-4-argon', effort: null, dispatches: 2, costSource: 'estimated', cacheHitRate: 0.5 },
    ],
  }));
  tab('Quality & Models');

  const [failA, failB] = listItems('Failure reasons');
  expect([failA?.textContent, failB?.textContent]).toEqual([
    expect.stringContaining('Tests failed'),
    expect.stringContaining('Retired'),
  ]);
  expect(failB?.textContent).toContain('legacy_kind');
  expect(listItems('Review verdicts').map((row) => row.textContent)).toEqual([expect.stringContaining('Approve')]);

  const [cacheA, cacheB] = listItems('Prompt cache');
  expect(cacheA!.querySelector('[data-provider-logo="claude"]')).toBeTruthy();
  expect(cacheA!.querySelector('[title="claude/claude-opus-4-6"]')?.textContent).toBe('Claude Opus 4.6');
  const meter = cacheA!.querySelector('[role="meter"]');
  expect([meter?.getAttribute('aria-label'), meter?.getAttribute('aria-valuenow'), meter?.getAttribute('aria-valuemin'), meter?.getAttribute('aria-valuemax')]).toEqual([
    'Claude Opus 4.6 cache hit rate', '75', '0', '100',
  ]);
  expect(cacheB!.querySelector('[title="agy/gemini-4-argon"]')?.textContent).toBe('Gemini 4 Argon');
  expect(cacheB!.textContent).toContain('Not reported');

  const [routeA, routeB] = listItems('feature · build');
  expect(routeA!.querySelector('[data-provider-logo="claude"]')).toBeTruthy();
  expect(routeA!.querySelector('[title="claude-opus-4-6"]')?.textContent).toBe('Claude Opus 4.6');
  expect(routeA!.textContent).toContain('High');
  expect(routeA!.textContent).toContain('n = 4');
  expect(routeA!.textContent).not.toContain('Low sample');
  expect(Array.from(routeA!.querySelectorAll('dt')).map((dt) => dt.textContent)).toEqual([
    'First pass', 'Repair', 'Avg cost', 'Total', 'Avg time', 'Cache',
  ]);
  expect(routeB!.querySelector('[data-provider-logo="agy"]')).toBeTruthy();
  expect(routeB!.textContent).toContain('n = 2 · Low sample');
  expect(routeB!.textContent).toContain('Estimated');
});

test('every recommendation kind renders inside a FlatGroup list with a StatusIcon and navigates where it is fixed', async () => {
  const screen = renderPage();
  const kinds = {
    cache_bleed: ['Open Workflows', '#/p/p-a/efficiency?settings=workflows', 'review'],
    over_provisioned: ['Open Workflows', '#/p/p-a/efficiency?settings=workflows', 'review'],
    false_economy: ['Open Workflows', '#/p/p-a/efficiency?settings=workflows', 'review'],
    bottleneck: ['Open Workflows', '#/p/p-a/efficiency?settings=workflows', 'needs_user'],
    check_oversubscribed: ['Project settings', '#/p/p-a/settings', 'needs_user'],
    check_contention: ['Resource governor', '#/p/p-a/efficiency?settings=server.resources', 'needs_user'],
    check_high_memory: ['Project settings', '#/p/p-a/settings', 'needs_user'],
    check_flaky_timeouts: ['Project settings', '#/p/p-a/settings', 'failed'],
    check_slow: ['Project settings', '#/p/p-a/settings', 'needs_user'],
    merge_retest_overhead: ['Project settings', '#/p/p-a/settings', 'needs_user'],
    runner_abort_rate: ['Open Subscriptions', '#/p/p-a/efficiency?settings=subscriptions', 'failed'],
  } as const;
  const suggestions = Object.keys(kinds).map((kind) => ({
    kind, workflowSlug: 'feature', stepName: 'build', route: null, instead: 'claude/sonnet@medium', command: kind === 'check_flaky_timeouts' ? 'npm test' : null, detail: `Detail for ${kind}`,
  }));
  await screen.answer('efficiency.report', reportOf({ suggestions }));
  tab('Quality & Models');
  const recs = group('Recommendations');
  expect(recs?.querySelector('[role="list"]')?.querySelectorAll('[role="listitem"]')).toHaveLength(11);
  const cards = Array.from(recs?.querySelectorAll('[role="article"]') ?? []);
  expect(cards).toHaveLength(11);
  cards.forEach((card, index) => {
    const [kind, [label, hash, tone]] = Object.entries(kinds)[index]!;
    expect(card.querySelector('[data-tone]')?.getAttribute('data-tone')).toBe(tone);
    expect(card.textContent).toContain(`Detail for ${kind}`);
    expect(card.textContent).toContain('Instead: claude/sonnet@medium');
    expect(card.querySelector('code')?.textContent).toBe('claude/sonnet@medium');
    window.location.hash = '#/p/p-a/efficiency';
    const action = Array.from(card.querySelectorAll('button')).find((node) => node.textContent === label);
    expect(action, label).toBeTruthy();
    click(action);
    expect(window.location.hash).toBe(hash);
  });
  expect(cards[7]?.textContent).toContain('npm test');
});
