// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { UsageBurnPanel } from './UsageBurnPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: { readonly days?: number } } };
const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

function renderPanel() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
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
  expect(text()).toContain('Daily token burn');
  act(() => Array.from(document.querySelectorAll<HTMLElement>('[role="radio"], button')).find((each) => each.textContent === 'Table')!.click());
  expect(document.querySelector('table td')?.textContent).toBe('4,700'); // input + output + cache read + cache write, as the totals count a prompt
  act(() => Array.from(document.querySelectorAll<HTMLElement>('[role="radio"], button')).find((each) => each.textContent === 'Chart')!.click());
  expect(text()).toContain('4.5k');
  expect(text()).toContain('By subscription');
  expect(text()).toContain('Claude Max');
  expect(text()).toContain('approx.');
  expect(text()).toContain('75% cached');
  expect(text()).toContain('Relay');
  expect(text()).toContain('Lead chat');
  act(() => Array.from(document.querySelectorAll<HTMLElement>('[role="radio"], button')).find((each) => each.textContent === '7d')!.click());
  expect(sent.at(-1)?.call?.input).toEqual({ days: 7 });
  expect(document.querySelector('[aria-label="Loading usage"]')).not.toBeNull();
});

test('an empty window says so', async () => {
  await renderPanel().answer(summary(30, { totals: counters({ turns: 0 }) }));
  expect(text()).toContain('No usage recorded');
});

test('a failed read says why, with Retry', async () => {
  await renderPanel().fail();
  expect(text()).toContain('ledger down');
  expect(text()).toContain('Retry');
});
