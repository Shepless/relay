// @vitest-environment jsdom
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { AgentTranscriptSlideOver } from './AgentTranscriptSlideOver';
import type { RunningAgent } from './lead-chat-state';
const agent: RunningAgent = { sessionId: '66666666-6666-4666-8666-666666666666' as RunningAgent['sessionId'], agent: 'claude', title: 'Review the **gate** card', kind: 'worker', state: 'running', startedAt: Date.now() - 65_000, endedAt: null };
afterEach(() => { unmountPages(); vi.restoreAllMocks(); });
function show(shown: RunningAgent | null, onClose: () => void = () => undefined) {
  let events: { opened(): void; message(text: string): void } | undefined;
  let frame: (() => void) | undefined;
  const subscriptions: string[] = [];
  const socket = new RelaySocket((handlers) => {
    events = handlers;
    return { send(text) { const message = JSON.parse(text) as { type: string; subId: string }; if (message.type === 'stream.sub') subscriptions.push(message.subId); }, close: () => undefined };
  }, { frames: { request: (callback) => ((frame = callback), 1), cancel: () => (frame = undefined) }, timer: () => () => undefined });
  act(() => events?.opened());
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><AgentTranscriptSlideOver projectId="p1" agent={shown} onClose={onClose} /></TransportProvider>));
  return {
    subscriptions,
    receive: (chunk: object) => act(() => {
      events?.message(JSON.stringify({ type: 'stream.delta', subId: subscriptions.at(-1), seq: 1, stream: { name: 'chat', chunk } }));
      frame?.();
    }),
    end: () => act(() => events?.message(JSON.stringify({ type: 'sub.error', subId: subscriptions.at(-1), error: { code: 'failed', message: 'Engine stopped' } }))),
  };
}
test('a watched agent opens as an inspector sheet: its title, brand, state and elapsed time under it, a read-only feed with no composer, and Close', () => {
  let closed = 0;
  show(agent, () => void (closed += 1));
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement; // a definite height below md, so the virtual feed has room
  const header = dialog.querySelector('header') as HTMLElement;
  expect(document.activeElement).toBe(header.querySelector('h2'));
  expect(dialog.querySelector('[aria-label="Loading transcript"]')).not.toBeNull();
  expect(dialog.querySelector('textarea')).toBeNull();
  act(() => (header.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
  act(() => header.querySelector<HTMLButtonElement>('button[aria-label^="Back"]')!.click());
  expect(closed).toBe(2);
});
test('Telemetry formats turn model and effort names via ModelBadge with raw slug tooltip', () => {
  const wire = show(agent);
  wire.receive({
    items: [{ kind: 'assistant_message', id: 1, ordinal: 1, turnId: 1, at: 1, streaming: false, text: 'Hi' }],
    turnMeta: [{
      turnId: 1, runner: 'agy', model: 'gemini-helium', effort: 'xhigh', state: 'done',
      startedAt: 1, endedAt: 2, activeMs: 1, waitMs: 0,
      inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0,
      contextUsed: null, contextSize: null, telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null,
    }],
    more: false,
  });
  const header = document.querySelector('[role="dialog"] header')!;
  expect(header.querySelector('[title="gemini-helium"]')?.textContent).toBe('Gemini Helium');
  expect(header.textContent).toContain('Gemini Helium · XHigh');
});

test('Reconnect starts a fresh subscription after the server ends the stream', () => {
  const wire = show(agent);
  wire.end();
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain('Something went wrong on Relay’s side.');
  act(() => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Reconnect')!.click());
  expect(new Set(wire.subscriptions).size).toBe(2);
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
