// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { App } from '../App';
import { ThemePreference } from '../components/theme-preference';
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
const region = (title: string) => document.querySelector(`[role="region"][aria-label="${title}"]`);
const skeletons = () => body('[data-slot="skeleton"]').length;
const checkRows = () => body('table[aria-label="Check telemetry"] tbody tr').map((row) => Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent));

test('the screen reads the 30-day report and splits it over three tabs under one figures strip, with each check row told apart by phase', async () => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const screen = renderPage();
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Reading the efficiency report…');
  expect(screen.calls('efficiency.report')).toEqual([{ since: NOW - 30 * DAY, until: NOW }]);
  await screen.answer('efficiency.report', reportOf());

  expect(body('[role="tab"]').map((tab) => `${tab.textContent}${tab.getAttribute('aria-selected') === 'true' ? '*' : ''}`)).toEqual(['Releases*', 'Spend & Time', 'Quality & Models']);
  const strip = () => body('[data-slot="card"]').slice(0, 4).map((card) => card.querySelector('p')?.textContent);
  expect(strip()).toEqual(['Total spend', 'Delivery time', 'First-pass rate', 'Cache hit rate']);
  expect(body('[aria-label="Release trends"]')).toHaveLength(1);
  expect(body('[aria-label="Breakdown"], [aria-label="Diagnostics"], [aria-label="Step model comparison"], table')).toEqual([]);
  expect(body('[aria-label="Releases, newest first"] li')[0]?.textContent).toContain('3.1.0');

  click(button('Quality & Models'));
  expect(strip()).toEqual(['Total spend', 'Delivery time', 'First-pass rate', 'Cache hit rate']); // the strip stays on every tab
  expect(body('[aria-label="Release trends"], [aria-label="Breakdown"]')).toEqual([]);
  expect(text()).toContain('Failure reasons');
  expect(body('[aria-label="Step model comparison"] li')[0]?.textContent).toContain('claude/opus@high');

  click(button('Spend & Time'));
  expect(body('[role="tabpanel"]').map((panel) => panel.getAttribute('aria-label'))).toEqual(['Spend & Time']);
  expect(text()).toContain('Spend by category and phase');
  expect(body('[aria-label="Diagnostics"], [aria-label="Step model comparison"]')).toEqual([]);

  expect(checkRows().map((row) => row.slice(0, 3))).toEqual([['npm test', 'Initial', '5'], ['npm test', 'Merge retest', '2']]);
  expect(checkRows()[0]).toEqual(['npm test', 'Initial', '5', '3', '1', '1', '1.0 min', '1.6 min', '4.2 s', '2.0', '3.5', '2048 MB', '17']);
  expect(body('table[aria-label="Check telemetry"] [data-slot="badge"]').map((badge) => badge.textContent)).toEqual(['Initial', 'Merge retest']);

  click(button('Quality & Models'));
  const cards = Array.from(document.querySelectorAll('[role="region"][aria-label="Recommendations"] [role="article"]'));
  expect(cards.map((card) => card.getAttribute('aria-label'))).toEqual(['Check oversubscribed', 'Over-provisioned']);
  expect(cards[0]?.querySelector('[data-slot="badge"]')?.className).toContain('text-warning');
  expect(cards[1]?.textContent).toContain('Instead: claude/sonnet@medium');
});

test('the window selector offers 24 hours to 90 days, reads again over the chosen window and shows only the latest answer', async () => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const screen = renderPage();
  expect(body('[role="radiogroup"][aria-label="Window"] [role="radio"]').map((radio) => radio.textContent)).toEqual(['24 hours', '7 days', '30 days', '90 days']);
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
  click(button('Spend & Time'));
  expect(checkRows()).toEqual([]);
  expect(region('Check telemetry')?.textContent).toContain('No check runs in this window.');
});

test('Refresh and a new window draw an outline of the screen instead of a bare spinner, and keep the chosen tab', async () => {
  const screen = renderPage();
  expect(skeletons()).toBeGreaterThan(0);
  expect(body('[role="tab"]')).toHaveLength(3); // the tabs are there while the figures load
  await screen.answer('efficiency.report', reportOf());
  expect(skeletons()).toBe(0);
  click(button('Spend & Time'));
  expect(button('Refresh')?.hasAttribute('disabled')).toBe(false);

  click(button('Refresh'));
  expect(screen.calls('efficiency.report')).toHaveLength(2);
  expect(button('Refresh')?.hasAttribute('disabled')).toBe(true);
  expect(body('[aria-busy="true"] [data-slot="skeleton"]').length).toBeGreaterThan(0);
  expect(checkRows()).toEqual([]);
  expect(button('Spend & Time')?.getAttribute('aria-selected')).toBe('true');
  await screen.answer('efficiency.report', reportOf({ checkStats: [CHECK] }));
  expect(skeletons()).toBe(0);
  expect(checkRows()).toHaveLength(1);
  expect(button('Refresh')?.hasAttribute('disabled')).toBe(false);

  click(button('Refresh'));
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
  const releaseRow = body('[aria-label="Releases, newest first"] button')[0];
  expect(releaseRow?.className).toContain('cursor-pointer');
  expect(releaseRow?.querySelector('svg.lucide-chevron-right')).not.toBeNull();
  click(releaseRow);
  expect(screen.calls('efficiency.releaseSlices')).toEqual([{ releaseId: 'rel-1' }]);
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);
  expect(text()).toContain('Login release · 1 slice');

  const sliceRow = body('[aria-label="Slices"] button')[0];
  expect(sliceRow?.className).toContain('cursor-pointer');
  expect(sliceRow?.querySelector('svg.lucide-chevron-right')).not.toBeNull();
  click(sliceRow);
  expect(screen.calls('efficiency.sliceWaterfall')).toEqual([{ sliceId: SLICE }]);
  expect(body('[aria-label="Slices"]')).toEqual([]);
  await screen.answer('efficiency.sliceWaterfall', WATERFALL);
  expect(text()).toContain('Back to release');

  click(button('Back to release'));
  await screen.answer('efficiency.releaseSlices', RELEASE_SLICES);
  expect(body('[aria-label="Slices"] > li')).toHaveLength(1);

  click(button('Close'));
  expect(body('[role="dialog"]')).toEqual([]);
  expect(body('[aria-label="Releases, newest first"]')).toHaveLength(1);
  expect(screen.calls('efficiency.report')).toHaveLength(1);
});

test('an empty window says so and offers a longer one', async () => {
  const screen = renderPage();
  click(button('7 days'));
  await screen.answer('efficiency.report', reportOf(EMPTY));
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Nothing ran in this window yet');
  click(button('Show 30 days'));
  expect(screen.calls('efficiency.report')).toHaveLength(3);
  expect(button('30 days')?.getAttribute('aria-checked')).toBe('true');
});

test('a window with only uncosted turns is not empty', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf({ ...EMPTY, spend: { ...EMPTY_SPEND, uncostedTurns: 3 } }));
  expect(document.body.textContent).not.toContain('Nothing ran in this window yet');
  click(button('Spend & Time'));
  expect(region('Check telemetry')).toBeTruthy();
});

test('a section with nothing in it says so', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', reportOf({ checkStats: [], suggestions: undefined }));
  click(button('Quality & Models'));
  expect(region('Recommendations')?.textContent).toContain('No recommendations');
  click(button('Spend & Time'));
  expect(region('Check telemetry')?.textContent).toContain('No check runs in this window.');
});

test('without a project the screen asks for one, and the app opens Efficiency at #/efficiency', async () => {
  renderPage(() => <Efficiency projectId={null} />);
  expect(text()).toContain('Choose a project in the sidebar to see how its models and checks perform.');
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';

  localStorage.clear();
  window.location.hash = '#/efficiency';
  renderPage((socket) => <App socket={socket} themePreference={new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: socket })} />);
  await act(() => import('./Efficiency'));
  expect(text()).toContain('Choose a project in the sidebar to see how its models and checks perform.');
  expect(text()).not.toContain('arrives with its own screen');
});
