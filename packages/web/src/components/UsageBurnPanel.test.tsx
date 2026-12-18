// @vitest-environment jsdom
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { UsageBurnPanel } from './UsageBurnPanel';
type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: { readonly days?: number } } };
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
  return { sent, answer, fail };
}
const counters = (over: object = {}) => ({ turns: 3, inputTokens: 1000, cacheReadTokens: 3000, cacheWriteTokens: 0, outputTokens: 500, costUsd: 1.5, partialTurns: 0, cacheHitRate: 0.75, ...over });
const summary = (days: number, over: object = {}) => ({
  days, sinceDayUtc: '2026-12-01', untilDayUtc: '2026-12-02', totals: counters(),
  bySubscription: [{ subscriptionId: 'claude', label: 'Claude Max', providerKey: 'claude', ...counters({ partialTurns: 1 }), byModel: [{ model: 'opus', ...counters() }] }],
  byProject: [{ projectId: 'p1', projectName: 'Relay', ...counters() }],
  byRole: [{ role: 'lead', ...counters() }],
  daily: [{ dayUtc: '2026-12-01', ...counters(), bySubscription: [{ subscriptionId: 'claude', inputTokens: 1000, outputTokens: 500, cacheReadTokens: 3000, cacheWriteTokens: 200 }] }],
  ...over,
});
const text = () => document.body.textContent ?? '';
test('loads, then shows stats, the daily chart, honest breakdowns; switching range reads that range again', async () => {
  const { sent, answer } = renderPanel();
  expect(document.querySelector('[aria-label="Loading usage"]')).not.toBeNull();
  await answer(summary(30));
  expect(sent.at(-1)?.call?.input).toEqual({ days: 30 });
  act(() => Array.from(document.querySelectorAll<HTMLElement>('[role="radio"], button')).find((each) => each.textContent === 'Table')!.click());
  expect(document.querySelector('table td')?.textContent).toBe('4,700'); // input + output + cache read + cache write, as the totals count a prompt
  act(() => Array.from(document.querySelectorAll<HTMLElement>('[role="radio"], button')).find((each) => each.textContent === 'Chart')!.click());
  expect(text()).toContain('4.5k');
  expect(text()).toContain('75% cached');
  act(() => Array.from(document.querySelectorAll<HTMLElement>('[role="radio"], button')).find((each) => each.textContent === '7d')!.click());
  expect(sent.at(-1)?.call?.input).toEqual({ days: 7 });
  expect(document.querySelector('[aria-label="Loading usage"]')).not.toBeNull();
});
