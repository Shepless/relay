// @vitest-environment jsdom
import { DEFAULT_VERSION, EMPTY_CAPABILITIES } from '@relay-v3/contract';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { RelaySocket } from '../transport/ws';
import { UsageCard } from './UsageCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly callId?: number; readonly subId?: string; readonly view?: { readonly name: string }; readonly call?: { readonly name: string; readonly input: unknown } };

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

const NEVER = Date.now() + 3_600_000;
const subscription = (id: string, label: string, over: object = {}) => ({
  id, label, providerKey: 'acp', launch: { command: id, args: [], env: {} }, status: 'ready', lastError: null, lastProbedAt: null,
  auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] }, capabilities: EMPTY_CAPABILITIES, options: [], models: [],
  version: DEFAULT_VERSION, quotaWindows: [], ...over,
});

function renderCard(props: Partial<ComponentProps<typeof UsageCard>> = {}) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><UsageCard onOpenUsage={() => undefined} onDismiss={() => undefined} {...props} /></TooltipProvider></TransportProvider>));
  let rev = 0;
  const feed = (subscriptions: object[]) => {
    const subId = sent.find((message) => message.view?.name === 'subscriptions')?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: ++rev, view: { name: 'subscriptions', value: { subscriptions } } })));
  };
  const answer = async (name: string, output: object) => {
    const call = sent.findLast((message) => message.call?.name === name);
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name, output } })));
  };
  return { sent, feed, answer };
}

const card = () => document.querySelector('section[aria-label="Usage"]')!;
const button = (label: string) => card().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

test('shows loading, then an empty note, then each subscription with its windows, percent and reset, or why it has none', () => {
  const { feed } = renderCard();
  expect(card().textContent).toContain('Loading…');
  feed([]);
  expect(card().textContent).toContain('No subscriptions configured');
  vi.spyOn(Date, 'now').mockReturnValue(1_000);
  feed([
    subscription('claude', 'Claude Max', { quotaWindows: [{ id: 'w', label: '5-hour', scope: null, usedPercent: 42.4, resetsAt: NEVER, status: null, polledAt: 0 }] }),
    subscription('codex', 'Codex', { auth: { signedIn: false, account: null, signInCommand: null, authMethods: [] } }),
  ]);
  vi.restoreAllMocks();
  const claude = card().querySelector('[aria-label="Claude Max"]')!;
  expect(claude.textContent).toContain('5-hour');
  expect(claude.textContent).toContain('42%');
  expect(claude.textContent).toContain('resets');
  expect(claude.querySelector('[role="progressbar"]')).not.toBeNull();
  expect(card().querySelector('[aria-label="Codex"]')?.textContent).toContain('Signed out');
});

test('metered windows show counters; only a capped one draws a bar', () => {
  const { feed } = renderCard();
  const base = { scope: null, resetsAt: null, status: null, polledAt: 0, unit: 'credits' as const };
  feed([
    subscription('copilot', 'GitHub Copilot', {
      providerKey: 'copilot',
      quotaWindows: [
        { ...base, id: 'u', label: 'Monthly', usedPercent: 0, usedValue: 62056, limitValue: null, unlimited: true, note: 'No monthly limit set by your organization' },
        { ...base, id: 'c', label: 'Premium', usedPercent: 23.7, usedValue: 450, limitValue: 1900 },
        { ...base, id: 'r', label: 'Chat', unit: 'requests', usedPercent: 50, usedValue: 150, limitValue: 300 },
        { ...base, id: 'x', label: 'Pool', usedPercent: 100, usedValue: 900, limitValue: null, unlimited: false, status: 'exhausted' },
      ],
    }),
  ]);
  const copilot = card().querySelector('[aria-label="GitHub Copilot"]')!;
  expect(copilot.textContent).toContain('62,056 AI credits used');
  expect(copilot.textContent).toContain('No monthly limit set by your organization');
  expect(copilot.textContent).toContain('450 / 1,900 AI credits · 24%');
  expect(copilot.textContent).toContain('150 / 300 requests · 50%');
  expect(copilot.textContent).toContain('900 AI credits used · 100%');
  expect(copilot.textContent).toContain('exhausted');
  expect(Array.from(copilot.querySelectorAll('[role="progressbar"]')).map((meter) => meter.getAttribute('aria-valuenow'))).toEqual(['24', '50', '100']);
});

test('Refresh polls every subscription again; Esc and the X dismiss', () => {
  const onDismiss = vi.fn();
  const { sent } = renderCard({ onDismiss });
  act(() => button('Refresh usage').click());
  expect(sent.find((message) => message.call?.name === 'global.subscriptions.change')?.call?.input).toEqual({ op: 'refreshUsage', force: true });
  act(() => button('Dismiss (Esc)').click());
  act(() => void card().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(onDismiss).toHaveBeenCalledTimes(2);
});

const counters = { turns: 4, inputTokens: 1000, cacheReadTokens: 3000, cacheWriteTokens: 0, outputTokens: 500, costUsd: 1, partialTurns: 1, cacheHitRate: 0.75 };
const threadUsage = {
  asOfTurnId: 3, totalTurns: 2, totalInputTokens: 2000, totalOutputTokens: 400, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCostUsd: 0, hasPartialTelemetry: true,
  byModel: [{ runner: 'claude', model: 'opus', turns: 1, inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, partialTurns: 0 }, { runner: 'codex', model: null, turns: 1, inputTokens: 800, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, partialTurns: 1 }],
};

test('shows this thread per model, the host burn for 7d then 30d, and the link to Usage & Burn', async () => {
  const onOpenUsage = vi.fn();
  const { sent, answer } = renderCard({ threadUsage, onOpenUsage });
  const thread = card().querySelector('[data-thread-usage]')!;
  expect(thread.textContent).toContain('2k in / 400 out · approx.');
  expect(thread.textContent).toContain('opus');
  expect(thread.textContent).toContain('codex');
  expect(card().textContent).toContain('Live quotas');
  const summaries = () => sent.filter((message) => message.call?.name === 'global.usage.summary').map((message) => message.call?.input);
  expect(summaries()).toEqual([{ days: 7 }]);
  await answer('global.usage.summary', { days: 7, sinceDayUtc: 'a', untilDayUtc: 'b', totals: counters, bySubscription: [], byProject: [], byRole: [], daily: [] });
  expect(card().querySelector('[data-host-burn]')?.textContent).toContain('4.5k tokens · 75% cached · approx.');
  act(() => Array.from(card().querySelectorAll<HTMLElement>('[data-host-burn] [role="radio"], [data-host-burn] button')).find((each) => each.textContent === '30d')!.click());
  expect(summaries()).toEqual([{ days: 7 }, { days: 30 }]);
  act(() => Array.from(card().querySelectorAll('button')).find((each) => each.textContent?.includes('Usage & Burn'))!.click());
  expect(onOpenUsage).toHaveBeenCalledTimes(1);
});
