// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { Efficiency } from './Efficiency';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly callId?: number; readonly project?: string; readonly call?: { readonly name: string; readonly input: unknown } };

const roots: Root[] = [];

/** `page` on a socket over a fake wire: `calls` reads calls' inputs, `answer`/`fail` settle the last call of a name. */
function renderPage(page: (socket: RelaySocket) => ReactNode = () => <Efficiency projectId="p-a" />) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider>{page(socket)}</TooltipProvider></TransportProvider>));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  return {
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object, nth = -1) => say({ type: 'rpc.answer', callId: named(name).at(nth)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
  };
}

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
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
const text = () => document.body.textContent ?? '';
const click = (node: Element | null | undefined) => act(() => void node?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const button = (label: string) => body('button, [role="radio"]').find((node) => node.textContent === label);
/** A Radix tab selects on mouse down, not on click. */
const tab = (label: string) => act(() => void body('[role="tab"]').find((node) => node.textContent === label)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
const refresh = () => document.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
/** The Panel titled `title`: its header starts with it (a count may follow). */
const panel = (title: string) => body('section').find((node) => node.querySelector(':scope > header')?.textContent?.startsWith(title));
const skeletons = () => body('.shimmer').length;
const kpis = () => body('.display').map((value) => value.previousElementSibling?.textContent);
const checkRows = () => body('table[aria-label="Check telemetry"] tbody tr').map((row) => Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent));

test('the screen reads the 30-day report and splits it over three tabs under one figures strip, with each check row told apart by phase', async () => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const screen = renderPage();
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Reading the efficiency report…');
  expect(screen.calls('efficiency.report')).toEqual([{ since: NOW - 30 * DAY, until: NOW }]);
  await screen.answer('efficiency.report', reportOf());

  expect(body('[role="tab"]').map((tab) => `${tab.textContent}${tab.getAttribute('aria-selected') === 'true' ? '*' : ''}`)).toEqual(['Releases*', 'Spend & Time', 'Quality & Models']);
  const STRIP = ['Total spend', 'Delivery time', 'First-pass rate', 'Cache hit rate'];
  expect(kpis()).toEqual(STRIP);
  expect(panel('Releases')?.querySelectorAll('[role="button"]')[0]?.textContent).toContain('3.1.0');
  expect(panel('Failure reasons')).toBeUndefined();
  expect(body('table')).toEqual([]);

  tab('Quality & Models');
  expect(kpis()).toEqual(STRIP); // the strip stays on every tab
  expect(panel('Releases')).toBeUndefined();
  expect(panel('Failure reasons')).toBeTruthy();
  expect(panel('feature · build')?.textContent).toContain('claude/opus@high');

  tab('Spend & Time');
  expect(body('[role="tabpanel"]').map((each) => each.getAttribute('aria-label'))).toEqual(['Spend & Time']);
  expect(panel('Spend by phase')).toBeTruthy();
  expect(panel('Spend by kind of work')).toBeTruthy();
  expect(panel('Failure reasons')).toBeUndefined();

  expect(checkRows().map((row) => row.slice(0, 3))).toEqual([['npm test', 'Initial', '5'], ['npm test', 'Merge retest', '2']]);
  expect(checkRows()[0]).toEqual(['npm test', 'Initial', '5', '3', '1', '1', '1.0 min', '1.6 min', '4.2 s', '2.0', '3.5', '2048 MB', '17']);
  expect(body('table[aria-label="Check telemetry"] tbody td:nth-child(2) > span').map((badge) => badge.textContent)).toEqual(['Initial', 'Merge retest']);

  tab('Quality & Models');
  const cards = Array.from(panel('Recommendations')?.querySelectorAll('[role="article"]') ?? []);
  expect(cards.map((card) => card.getAttribute('aria-label'))).toEqual(['Check oversubscribed', 'Over-provisioned']);
  expect(cards[0]?.querySelector('[data-tone]')?.getAttribute('data-tone')).toBe('needs_user');
  expect(cards[1]?.textContent).toContain('Instead: claude/sonnet@medium');
});

test('the window selector offers 24 hours to 90 days, reads again over the chosen window and shows only the latest answer', async () => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const screen = renderPage();
  expect(body('[aria-label="Window"] [role="radio"]').map((radio) => radio.textContent)).toEqual(['24 hours', '7 days', '30 days', '90 days']);
  click(button('24 hours'));
  click(button('7 days'));
  click(button('90 days'));
  expect(screen.calls('efficiency.report')).toEqual([
    { since: NOW - 30 * DAY, until: NOW },
    { since: NOW - DAY, until: NOW },
    { since: NOW - 7 * DAY, until: NOW },
    { since: NOW - 90 * DAY, until: NOW },
  ]);
  // an older read answering late is never shown
  await screen.answer('efficiency.report', reportOf(), 2);
  expect(document.querySelector('table')).toBeNull();
  expect(skeletons()).toBeGreaterThan(0);
  await screen.answer('efficiency.report', reportOf({ rows: [], checkStats: [], releases: [] }));
  tab('Spend & Time');
  expect(checkRows()).toEqual([]);
  expect(panel('Check telemetry')?.textContent).toContain('No check runs in this window.');
});

test('check rows from different folders stay apart, a subfolder labelled with a muted folder prefix and the root left bare', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf({ checkStats: [{ ...CHECK, cwd: 'game' }, { ...CHECK, cwd: 'ticket fetcher' }, { ...CHECK, cwd: '.' }] }));
  tab('Spend & Time');
  expect(checkRows().map((row) => row[0])).toEqual(['game/npm test', 'ticket fetcher/npm test', 'npm test']);
  expect(body('table[aria-label="Check telemetry"] tbody td:first-child .text-muted-foreground').map((prefix) => prefix.textContent)).toEqual(['game/', 'ticket fetcher/']);
});

test('Refresh and a new window draw an outline of the screen instead of a bare spinner, and keep the chosen tab', async () => {
  const screen = renderPage();
  expect(skeletons()).toBeGreaterThan(0);
  expect(body('[role="tab"]')).toHaveLength(3); // the tabs are there while the figures load
  await screen.answer('efficiency.report', reportOf());
  expect(skeletons()).toBe(0);
  tab('Spend & Time');
  expect(refresh()?.disabled).toBe(false);

  click(refresh());
  expect(screen.calls('efficiency.report')).toHaveLength(2);
  expect(refresh()?.disabled).toBe(true);
  expect(body('[aria-busy="true"] .shimmer').length).toBeGreaterThan(0);
  expect(checkRows()).toEqual([]);
  expect(button('Spend & Time')?.getAttribute('aria-selected')).toBe('true');
  await screen.answer('efficiency.report', reportOf({ checkStats: [CHECK] }));
  expect(skeletons()).toBe(0);
  expect(checkRows()).toHaveLength(1);
  expect(refresh()?.disabled).toBe(false);

  click(refresh());
  await screen.fail('efficiency.report', 'engine asleep');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('The efficiency report could not be read: engine asleep');
  expect(skeletons()).toBe(0);
  click(button('Retry'));
  expect(screen.calls('efficiency.report')).toHaveLength(4);
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await screen.answer('efficiency.report', reportOf());
  expect(checkRows()).toHaveLength(2);
});

test('choosing a release opens its slices, choosing a slice its waterfall, and closing returns to the overview without reading the report again', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf());
  const releaseRow = panel('Releases')?.querySelector('[role="button"]');
  expect(releaseRow?.className).toContain('cursor-pointer');
  expect(releaseRow?.querySelector('svg.lucide-chevron-right')).not.toBeNull();
  click(releaseRow);
  expect(screen.calls('efficiency.releaseSlices')).toEqual([{ releaseId: 'rel-1' }]);
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);
  expect(text()).toContain('Login release · 1 slice');
  expect(body('[role="dialog"]')[0]?.className).toContain('w-sheet-lg'); // an inspector sheet

  const sliceRow = body('[role="dialog"] [role="button"]')[0];
  expect(sliceRow?.className).toContain('cursor-pointer');
  click(sliceRow);
  expect(screen.calls('efficiency.sliceWaterfall')).toEqual([{ sliceId: SLICE }]);
  expect(panel('Slices')).toBeUndefined();
  await screen.answer('efficiency.sliceWaterfall', WATERFALL);
  expect(text()).toContain('Back to release');

  click(button('Back to release'));
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);
  expect(body('[role="dialog"] [role="button"]')).toHaveLength(1);

  click(document.querySelector('button[aria-label="Close"]'));
  expect(body('[role="dialog"]')).toEqual([]);
  expect(panel('Releases')).toBeTruthy();
  expect(screen.calls('efficiency.report')).toHaveLength(1);
});

test('an empty window says so and offers a longer one', async () => {
  const screen = renderPage();
  const metrics = document.querySelector('[aria-label="Key metrics"]');
  const labels = kpis();
  click(button('7 days'));
  expect(metrics?.querySelectorAll('.display .shimmer')).toHaveLength(4);
  await screen.answer('efficiency.report', reportOf(EMPTY));
  expect(document.querySelector('[aria-label="Key metrics"]')).toBe(metrics);
  expect(kpis()).toEqual(labels);
  expect(metrics?.getAttribute('aria-busy')).toBe('false');
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Nothing ran in this window yet');
  expect(metrics?.parentElement?.querySelector('[data-empty-state="page"]')).toBeNull();
  click(button('Show 30 days'));
  expect(screen.calls('efficiency.report')).toHaveLength(3);
  expect(button('30 days')?.getAttribute('aria-checked')).toBe('true');
});

test('a window with only uncosted turns is not empty', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf({ ...EMPTY, spend: { ...EMPTY_SPEND, uncostedTurns: 3 } }));
  expect(document.body.textContent).not.toContain('Nothing ran in this window yet');
  tab('Spend & Time');
  expect(panel('Check telemetry')).toBeTruthy();
});

test('a section with nothing in it says so', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf({ checkStats: [], suggestions: undefined }));
  tab('Quality & Models');
  expect(panel('Recommendations')?.textContent).toContain('No recommendations');
  tab('Spend & Time');
  expect(panel('Check telemetry')?.textContent).toContain('No check runs in this window.');
});

test('at 390px the tabs share the width under the title, the window uses touch segments and Refresh stays in the header', async () => {
  window.matchMedia = ((query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  onTestFinished(() => void delete (window as Partial<Window>).matchMedia);
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf());
  expect(body('[aria-label="Window"] [role="radio"]').map((radio) => radio.textContent)).toEqual(['24 hours', '7 days', '30 days', '90 days']);
  expect(body('[aria-label="Window"][data-slot="toggle-group"]')[0]?.classList.contains('h-11')).toBe(true);
  expect(body('[role="tab"]').map((each) => each.className.includes('flex-1'))).toEqual([true, true, true]);
  expect(refresh()?.className).toContain('size-11');
  click(button('7 days'));
  expect(screen.calls('efficiency.report')).toHaveLength(2);
});

test('an unmetered route reads "No cost data" in the step comparison, never $0.00', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf({ rows: [{ ...RANKING, model: 'codex', totalCostUsd: 0, avgCostUsd: 0, costSource: 'unknown' }] }));
  tab('Quality & Models');
  const row = panel('feature · build')?.textContent ?? '';
  expect(row).toContain('No cost data');
  expect(row).not.toContain('$0');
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
