// @vitest-environment jsdom
import type { SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { AgentTranscriptSlideOver } from './AgentTranscriptSlideOver';
import { SliceSlideOver } from './SliceSlideOver';
import type { RunningAgent } from './lead-chat-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent: RunningAgent = { sessionId: '66666666-6666-4666-8666-666666666666' as RunningAgent['sessionId'], agent: 'claude', title: 'Review the **gate** card', kind: 'worker', state: 'running', startedAt: Date.now() - 65_000, endedAt: null };

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  vi.restoreAllMocks();
  unmountPages();
});

function show(shown: RunningAgent | null, onClose: () => void = () => undefined) {
  let events: { opened(): void; message(text: string): void } | undefined;
  let frame: (() => void) | undefined;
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
  }, { frames: { request: (callback) => ((frame = callback), 1), cancel: () => (frame = undefined) }, timer: () => () => undefined });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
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
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
  expect(dialog.className).toContain('[&>header]:border-hairline');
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
  act(() => header.querySelector<HTMLButtonElement>('button[aria-label^="Back"]')!.click());
  expect(closed).toBe(2);
});

test('a slice transcript keeps the step visible beside a long title and switches to the compact code when the plan arrives', async () => {
  const sliceId = '11111111-1111-4111-8111-111111111116' as SliceId;
  const title = 'Investigate the inconsistent progress indicators across the roadmap, work board and live agent panel on mobile';
  const wire = renderOnWire(<SliceSlideOver projectId="p1" sliceId={sliceId} onClose={vi.fn()} onOpenSlice={vi.fn()} />);
  await wire.answer('roadmap.item', { title, plan: '' });
  const review = { name: 'Review', type: 'review', status: 'running', sessionId: agent.sessionId, startedAt: agent.startedAt };
  await wire.show('slice', {
    sliceId, state: 'active', hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: review.name,
    steps: [review],
    checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false,
  });
  await wire.answer('pipeline.runs', { more: false, runs: [{
    runId: '44444444-4444-4444-8444-444444444444', sliceId, sessionId: null, step: review.name,
    status: review.status, startedAt: review.startedAt, endedAt: null, steps: [review],
  }] });
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Slice details"] button'));
  act(() => tabs.find(tab => tab.textContent === 'Timeline')!.click());
  act(() => document.querySelector<HTMLButtonElement>('ol[aria-label="Timeline"] button[aria-label="Open Review transcript"]')!.click());
  const back = document.querySelector<HTMLButtonElement>('header button[aria-label^="Back"]')!;
  expect(back.querySelector('.truncate')?.textContent).toBe(title);
  expect(back.lastElementChild?.classList.contains('shrink-0')).toBe(true);
  expect(back.lastElementChild?.textContent).toBe(' · Review');

  const slice = { sliceId, title, state: 'active', hold: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: 'Review', releaseId: null, deps: [] };
  const siblings = Array.from({ length: 5 }, (_, index) => ({
    ...slice, sliceId: `11111111-1111-4111-8111-11111111111${index + 1}`, title: `Slice ${index + 1}`, state: 'planned', currentStep: null,
  }));
  await wire.show('plan', { milestones: [{
    milestoneId: '33333333-3333-4333-8333-333333333333', code: 'M130', title: 'Work', purpose: '', status: 'active',
    slices: [...siblings, slice],
  }] });
  expect(back.textContent).toBe('M130-6 · Review');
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

test('the latest turn supplies route and usage above grouped tool output and assistant prose', () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
  const wire = show(agent);
  const base = { turnId: 1, at: 0, streaming: false };
  wire.receive({
    more: false,
    items: [
      { ...base, id: 1, ordinal: 1, kind: 'tool_call', callId: 'c1', title: 'git status', toolKind: 'execute', state: 'completed', output: 'clean tree' },
      { ...base, id: 2, ordinal: 2, kind: 'assistant_message', text: 'Review **complete**.' },
    ],
    turnMeta: [{
      turnId: 1, runner: 'codex', model: 'GPT-5.4', effort: 'high', state: 'done', startedAt: 0, endedAt: 100, activeMs: 100, waitMs: 0,
      inputTokens: 6000, cacheReadTokens: 200, cacheWriteTokens: 4, outputTokens: 80, thoughtTokens: 10, contextUsed: null, contextSize: null,
      telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null,
    }],
  });
  const header = document.querySelector('header')!;
  expect(header.textContent).toMatch(/GPT-5.4.*high.*6,284 tokens/);
  expect(header.querySelector('[data-provider-logo="codex"]')).not.toBeNull();
  const article = document.querySelector('article')!;
  expect(article.querySelector('strong')?.textContent).toBe('complete');
  const expand = () => act(() => article.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
  expect(article.textContent).not.toContain('clean tree');
  expand();
  expand();
  expect(article.textContent).toContain('clean tree');
});
