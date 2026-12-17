// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { AgentTranscriptSlideOver } from './AgentTranscriptSlideOver';
import type { RunningAgent } from './lead-chat-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent: RunningAgent = { sessionId: '66666666-6666-4666-8666-666666666666' as RunningAgent['sessionId'], agent: 'claude', title: 'Review the **gate** card', kind: 'worker', state: 'running', startedAt: Date.now() - 65_000, endedAt: null };

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

function show(shown: RunningAgent | null, onClose: () => void = () => undefined) {
  let events: { opened(): void; message(text: string): void } | undefined;
  const subscriptions: string[] = [];
  const socket = new RelaySocket((handlers) => {
    events = handlers;
    return {
      send(text) {
        const message = JSON.parse(text) as { type: string; subId: string };
        if (message.type === 'stream.sub') subscriptions.push(message.subId);
      },
      close: () => undefined,
    };
  }, { frames: { request: () => 1, cancel: () => undefined }, timer: () => () => undefined });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><AgentTranscriptSlideOver projectId="p1" agent={shown} onClose={onClose} /></TransportProvider>));
  return {
    subscriptions,
    end: () => act(() => events?.message(JSON.stringify({ type: 'sub.error', subId: subscriptions.at(-1), error: { code: 'failed', message: 'Engine stopped' } }))),
  };
}

test('a watched agent opens as an inspector sheet: its title, brand, state and elapsed time under it, a read-only feed with no composer, and Close', () => {
  let closed = 0;
  show(agent, () => void (closed += 1));
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
  expect(dialog.className).toContain('md:w-sheet-lg');
  expect(dialog.className).toContain('max-md:h-[92vh]'); // a definite height below md, so the virtual feed has room
  expect(dialog.querySelector('h2')?.textContent).toBe('Review the gate card');
  const header = dialog.querySelector('header') as HTMLElement;
  expect(header.querySelector('[data-provider-logo="claude"]')).not.toBeNull();
  expect(header.textContent).toContain('claude');
  expect(header.textContent).toMatch(/1m$/); // running: counts up to now
  expect(document.activeElement).toBe(header.querySelector('h2'));
  expect(dialog.querySelector('[aria-label="Loading transcript"]')).not.toBeNull();
  expect(dialog.querySelector('textarea')).toBeNull();
  act(() => (header.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
  expect(closed).toBe(1);
});

test('no agent shown means no sheet', () => {
  show(null);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test('Reconnect starts a fresh subscription after the server ends the stream', () => {
  const wire = show(agent);
  wire.end();
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain('Engine stopped');
  act(() => alert!.querySelector('button')!.click());
  expect(new Set(wire.subscriptions).size).toBe(2);
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
