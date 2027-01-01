// @vitest-environment jsdom
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { UsageBurnPanel } from './UsageBurnPanel';
type Sent = { readonly subId?: string; readonly view?: { readonly name: string }; readonly callId?: number; readonly call?: { readonly name: string; readonly input: { readonly days?: number } } };
afterEach(unmountPages);
function renderPanel() {
  const { sent, events, socket } = openWire<Sent>();
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><UsageBurnPanel /></TransportProvider>));
  const answer = async (output: object) => {
    const call = sent.findLast((message) => message.call?.name === 'global.usage.summary');
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name: 'global.usage.summary', output } })));
  };
  const fail = async () => {
    const call = sent.findLast((message) => message.call?.name === 'global.usage.summary');
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.error', callId: call?.callId, error: { code: 'invalid', message: 'ledger down' } })));
  };
  return { sent, events, answer, fail };
}
const counters = (over: object = {}) => ({ turns: 3, inputTokens: 1000, cacheReadTokens: 3000, cacheWriteTokens: 0, outputTokens: 500, costUsd: 1.5, partialTurns: 0, cacheHitRate: 0.75, ...over });
const summary = (days: number, over: object = {}) => ({
  days, sinceDayUtc: '2026-12-01', untilDayUtc: '2026-12-02', totals: counters(),
  bySubscription: [{ subscriptionId: 'claude', label: 'Claude Max', providerKey: 'claude', ...counters({ partialTurns: 1 }), byModel: [{ model: 'claude-opus-4-6', ...counters() }] }],
  byProject: [{ projectId: 'p1', projectName: 'Relay', ...counters() }],
  byRole: [{ role: 'lead', ...counters() }],
  daily: [{ dayUtc: '2026-12-01', ...counters(), bySubscription: [{ subscriptionId: 'claude', inputTokens: 1000, outputTokens: 500, cacheReadTokens: 3000, cacheWriteTokens: 200 }] }],
  ...over,
});
const text = () => document.body.textContent ?? '';
const buttonNamed = (name: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="radio"], button')).find((each) => each.textContent === name)!;

test('loads, then shows stats, the daily chart, and formatted FlatList breakdowns; switching range reads that range again', async () => {
  const { sent, events, answer } = renderPanel();
  expect(document.querySelector('[aria-label="Loading usage"]')).not.toBeNull();
  await answer(summary(30));
  expect(sent.findLast((message) => message.call !== undefined)?.call?.input).toEqual({ days: 30 });
  // the ledger has no icons: they come from the host's projects view
  const subId = sent.findLast((message) => message.view?.name === 'projects')?.subId;
  const projects = [{ projectId: 'p1', iconUrl: '/api/projects/p1/icon?v=a', engine: 'cold', summary: { title: 'Relay', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } }];
  await act(async () => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: 1, view: { name: 'projects', value: { projects } } })));
  expect(document.querySelector('[aria-label="By project"] img')?.getAttribute('src')).toBe('/api/projects/p1/icon?v=a');
  expect(text()).toContain('Claude Opus 4.6');
  expect(document.querySelector('[title="claude-opus-4-6"]')).not.toBeNull();
  expect(text()).toContain('approx.');
  expect(text()).toContain('1 Dec – 2 Dec · UTC');
  expect(document.querySelector('[role="list"][aria-label="By subscription"]')).not.toBeNull();
  expect(document.querySelector('[role="list"][aria-label="By project"]')).not.toBeNull();
  expect(document.querySelector('[role="list"][aria-label="By role"]')).not.toBeNull();
  act(() => buttonNamed('Table').click());
  expect(document.querySelector('table td')?.textContent).toBe('4,700'); // input + output + cache read + cache write, as the totals count a prompt
  act(() => buttonNamed('Chart').click());
  expect(text()).toContain('4.5k');
  expect(text()).toContain('75% cached');
  expect(text()).toContain('Est. API value$1.50At API list prices, not Plan quota');
  expect(text()).not.toContain('No price');
  act(() => buttonNamed('7d').click());
  expect(sent.at(-1)?.call?.input).toEqual({ days: 7 });
  expect(document.querySelector('[aria-label="Loading usage"]')).not.toBeNull();
});

test('says "No price", never $0.00, for tokens of a model with no price', async () => {
  const { answer } = renderPanel();
  const free = counters({ costUsd: 0 });
  const models = (...byModel: object[]) => [{ subscriptionId: 'claude', label: 'Claude Max', providerKey: 'claude', ...counters(), byModel }];
  await answer(summary(30, { totals: free, bySubscription: models({ model: 'mystery-1', ...free }) }));
  expect(text()).toContain('Est. API valueNo price');
  expect(text()).toContain('Mystery 1· No price');
  expect(text()).not.toContain('$0.00');
  act(() => buttonNamed('7d').click());
  await answer(summary(7, { bySubscription: models({ model: 'claude-opus-4-6', ...counters() }, { model: 'mystery-1', ...free }) }));
  expect(text()).toContain('Est. API value$1.50Excludes models with no price');
});

test('shows an empty state when no turns were recorded and lets a 7d window jump to 30d', async () => {
  const { sent, answer } = renderPanel();
  await answer(summary(30, { totals: counters({ turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, cacheHitRate: null }), bySubscription: [], byProject: [], byRole: [], daily: [] }));
  expect(text()).toContain('No usage in the last 30 days');
  act(() => buttonNamed('7d').click());
  await answer(summary(7, { totals: counters({ turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, cacheHitRate: null }), bySubscription: [], byProject: [], byRole: [], daily: [] }));
  expect(text()).toContain('No usage in the last 7 days');
  act(() => buttonNamed('Show 30 days').click());
  expect(sent.at(-1)?.call?.input).toEqual({ days: 30 });
});

test('shows an error alert on failure and retries the same range', async () => {
  const { sent, fail, answer } = renderPanel();
  await fail();
  expect(document.body.textContent).toContain('This page is out of date');
  expect(document.body.textContent).not.toContain('ledger down');
  act(() => buttonNamed('Technical details').click());
  expect(document.querySelector('[data-slot="surface-details"] pre')?.textContent).toBe('ledger down');
  act(() => buttonNamed('Try again').click());
  expect(sent.length).toBe(2);
  expect(sent.at(-1)?.call?.input).toEqual({ days: 30 });
  expect(document.querySelector('[aria-label="Loading usage"]')).not.toBeNull();
  await answer(summary(30));
  expect(text()).toContain('4.5k');
});
