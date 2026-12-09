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
/** Overview rollups this screen does not show yet, empty. */
const OVERVIEW = {
  releases: [],
  spend: { totalCostUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0, costSource: 'unknown', uncostedTurns: 0, categories: [], phases: [] },
  timeSplit: { llmActiveMs: 0, llmWaitMs: 0, initialCheckMs: 0, mergeRetestMs: 0, baselineCheckMs: 0, checkLeaseWaitMs: 0, queueWaitMs: 0, holdWaitMs: 0 },
  failures: [], verdicts: [], cacheByModel: [],
};
const REPORT = {
  since: NOW - 30 * DAY, until: NOW, rows: [RANKING], checkStats: [CHECK], ...OVERVIEW,
  suggestions: [
    { kind: 'check_oversubscribed', workflowSlug: null, stepName: null, route: null, instead: null, command: 'npm test', detail: 'npm test runs 3.5x parallel on a 2-core budget.' },
    { kind: 'over_provisioned', workflowSlug: 'feature', stepName: 'build', route: 'claude/opus@high', instead: 'claude/sonnet@medium', detail: 'A cheaper model passes as often.' },
  ],
};

const rows = (table: string) =>
  Array.from(document.querySelectorAll(`table[aria-label="${table}"] tbody tr`)).map((row) => Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent));

test('the screen reads the 30-day report for the project and shows recommendations, step rankings and check telemetry', async () => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const screen = renderPage();
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Reading the efficiency report…');
  expect(screen.calls('efficiency.report')).toEqual([{ since: NOW - 30 * DAY, until: NOW }]);
  await screen.answer('efficiency.report', REPORT);

  const cards = Array.from(document.querySelectorAll('[role="region"][aria-label="Recommendations"] [role="article"]'));
  expect(cards.map((card) => card.getAttribute('aria-label'))).toEqual(['Check oversubscribed', 'Over-provisioned']);
  expect(cards[0]?.textContent).toContain('npm test');
  expect(cards[0]?.querySelector('[data-slot="badge"]')?.className).toContain('text-warning');
  expect(cards[1]?.textContent).toContain('claude/opus@high');
  expect(cards[1]?.textContent).toContain('Instead: claude/sonnet@medium');

  expect(rows('Step rankings')).toEqual([['feature · build', 'claude/opus@high', '4', '75%', '25%', '$0.600', '$2.40', '2.0 min', '—']]);
  expect(rows('Check telemetry')).toEqual([['npm test', '5', '3', '1', '1', '1.0 min', '1.6 min', '4.2 s', '2.0', '3.5', '2048 MB', '17', '+2.75']]);
});

test('the window selector reads the report again over the chosen window and shows only the latest answer', async () => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const screen = renderPage();
  const pick = (label: string) => act(() => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Window"] [role="radio"]')).find((each) => each.textContent === label)?.click());
  pick('24 hours');
  pick('7 days');
  expect(screen.calls('efficiency.report')).toEqual([
    { since: NOW - 30 * DAY, until: NOW },
    { since: NOW - DAY, until: NOW },
    { since: NOW - 7 * DAY, until: NOW },
  ]);
  // an older read answering late is never shown
  await screen.answer('efficiency.report', REPORT, 1);
  expect(document.querySelector('table')).toBeNull();
  await screen.answer('efficiency.report', { since: NOW - 7 * DAY, until: NOW, rows: [], checkStats: [], ...OVERVIEW, suggestions: [] });
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Nothing ran in this window yet');
});

test('a section with nothing in it says so, a report without suggestions has none, and a failed read says why', async () => {
  const screen = renderPage();
  await screen.answer('efficiency.report', { since: 0, until: 1, rows: [RANKING], checkStats: [], ...OVERVIEW });
  const region = (title: string) => document.querySelector(`[role="region"][aria-label="${title}"]`);
  expect(region('Recommendations')?.textContent).toContain('No recommendations');
  expect(region('Check telemetry')?.textContent).toContain('No check runs in this window.');
  expect(rows('Step rankings')).toHaveLength(1);

  act(() => roots.splice(0).forEach((root) => root.unmount()));
  const failing = renderPage();
  await failing.fail('efficiency.report', 'engine asleep');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('The efficiency report could not be read: engine asleep');
});

test('the app opens Efficiency at #/efficiency in place of its placeholder', async () => {
  localStorage.clear();
  window.location.hash = '#/efficiency';
  renderPage((socket) => <App socket={socket} themePreference={new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: socket })} />);
  await act(() => import('./Efficiency'));
  expect(document.body.textContent).toContain('Choose a project in the sidebar to see how its models and checks perform.');
  expect(document.body.textContent).not.toContain('arrives with its own screen');
});
