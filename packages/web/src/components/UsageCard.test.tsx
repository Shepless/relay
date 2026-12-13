// @vitest-environment jsdom
import { DEFAULT_VERSION, EMPTY_CAPABILITIES } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { RelaySocket } from '../transport/ws';
import { UsageCard } from './UsageCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string }; readonly call?: { readonly name: string; readonly input: unknown } };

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

function renderCard(onDismiss: () => void = () => undefined) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><UsageCard onDismiss={onDismiss} /></TooltipProvider></TransportProvider>));
  let rev = 0;
  const feed = (subscriptions: object[]) => {
    const subId = sent.find((message) => message.view?.name === 'subscriptions')?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: ++rev, view: { name: 'subscriptions', value: { subscriptions } } })));
  };
  return { sent, feed };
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

test('Refresh polls every subscription again; Esc and the X dismiss', () => {
  const onDismiss = vi.fn();
  const { sent } = renderCard(onDismiss);
  act(() => button('Refresh usage').click());
  expect(sent.find((message) => message.call?.name === 'global.subscriptions.change')?.call?.input).toEqual({ op: 'refreshUsage', force: true });
  act(() => button('Dismiss (Esc)').click());
  act(() => void card().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(onDismiss).toHaveBeenCalledTimes(2);
});
