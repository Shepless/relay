// @vitest-environment jsdom
import type { DispatchId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { StepHandoffPill } from './StepHandoffPill';
import { StepTokenBadge } from './StepTokenBadge';
import { cacheHitPercent, exactTokens } from './format-tokens';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DISPATCH = '77777777-7777-4777-8777-777777777777' as DispatchId;
const HANDOFF = { kind: 'build_to_review', tokens: 1_200, preview: 'diff head', fromStep: 'build' } as const;

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

function mount(node: React.ReactNode, call: (...args: unknown[]) => Promise<unknown> = () => Promise.resolve({})) {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  const render = (next: React.ReactNode) => act(() => root.render(<TransportProvider socket={{ call } as unknown as RelaySocket}>{next}</TransportProvider>));
  render(node);
  return render;
}
const pill = () => document.querySelector('button[aria-expanded]') as HTMLButtonElement;

test('cache hit counts cache writes in its denominator, is omitted for partial steps without cache reads and approximate for partial steps with them', () => {
  expect(cacheHitPercent(12, 88, 0, false)).toEqual({ percent: 88, approx: false });
  expect(cacheHitPercent(4, 23_696, 29_926, false)).toEqual({ percent: 44, approx: false });
  expect(cacheHitPercent(12, 88, 0, true)).toEqual({ percent: 88, approx: true });
  expect(cacheHitPercent(100, 0, 0, true)).toBeNull();
  expect(cacheHitPercent(0, 0, 0, false)).toBeNull();
  expect(exactTokens(48_213)).toBe('48,213');
});

test('the token badge reads compact on its face, and opens the exact breakdown on a tap', () => {
  mount(<StepTokenBadge step={{ inputTokens: 12_000, outputTokens: 3_100, cacheReadTokens: 88_000, costUsd: 0.5 }} />);
  const badge = document.querySelector('[data-step-tokens]') as HTMLButtonElement;
  expect(badge.textContent).toBe('12.0k in · 88% cached · 3.1k out');
  act(() => badge.click());
  const text = document.querySelector('[data-slot="popover-content"]')?.textContent ?? '';
  expect(text).toContain('Input12,000');
  expect(text).toContain('Cache read88,000');
  expect(text).toContain('Cost$0.500');
});

test('a partial step is marked approximate with an approx. label, and an unknown cost or zero count is left out of the breakdown', () => {
  mount(<StepTokenBadge step={{ inputTokens: 31_400, outputTokens: 1_900, cacheReadTokens: 100, cacheWriteTokens: 0, thoughtTokens: 0, costUsd: 0, partialTelemetry: true }} />);
  const badge = document.querySelector('[data-step-tokens]') as HTMLButtonElement;
  expect(badge.textContent).toContain('≈ 31.4k');
  expect(document.querySelector('[data-approx]')?.textContent).toBe('approx.');
  act(() => badge.click());
  const text = document.querySelector('[data-slot="popover-content"]')?.textContent ?? '';
  expect(text).toContain('Cache read100');
  expect(text).not.toContain('Cache write');
  expect(text).not.toContain('Thinking');
  expect(text).not.toContain('Cost');
});

test('a step with no usage shows nothing, whether its counts are absent or the zeros pipeline.runs reports for non-model steps', () => {
  mount(<StepTokenBadge step={{}} />);
  mount(<StepTokenBadge step={{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, costUsd: 0, partialTelemetry: false }} />);
  expect(document.querySelector('[data-step-tokens]')).toBeNull();
});

test('the handoff is folded, read once on the first open and never again, and can be copied', async () => {
  const call = vi.fn(() => Promise.resolve({ dispatchId: DISPATCH, kind: 'build_to_review', tokens: 1_200, text: 'FULL TEXT', fromStep: 'build' }));
  const writeText = vi.fn(() => Promise.resolve());
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  mount(<StepHandoffPill projectId="p1" dispatchId={DISPATCH} handoff={HANDOFF} />, call);
  expect(pill().getAttribute('aria-expanded')).toBe('false');
  expect(pill().textContent).toContain('Handoff · 1.2k tokens · diff + commit');
  expect(call).not.toHaveBeenCalled();
  await act(async () => pill().click());
  expect(call).toHaveBeenCalledExactlyOnceWith('pipeline.dispatchHandoff', { dispatchId: DISPATCH }, 'p1');
  expect(document.querySelector('[role="region"]')?.textContent).toContain('FULL TEXT');
  await act(async () => pill().click());
  await act(async () => pill().click());
  expect(call).toHaveBeenCalledTimes(1);
  await act(async () => (Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Copy') as HTMLButtonElement).click());
  expect(writeText).toHaveBeenCalledWith('FULL TEXT');
  vi.unstubAllGlobals();
});

test('a failed read says why and Retry reads it again', async () => {
  const call = vi.fn().mockRejectedValueOnce(new Error('blob missing')).mockResolvedValueOnce({ dispatchId: DISPATCH, kind: null, tokens: 0, text: 'OK', fromStep: null });
  mount(<StepHandoffPill projectId="p1" dispatchId={DISPATCH} handoff={HANDOFF} />, call);
  await act(async () => pill().click());
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('blob missing');
  await act(async () => (Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Retry') as HTMLButtonElement).click());
  expect(call).toHaveBeenCalledTimes(2);
  expect(document.querySelector('[role="region"]')?.textContent).toContain('OK');
});

test('a pill moved to another dispatch starts folded and unread, and drops the old dispatch\'s late answer', async () => {
  let resolve: (value: unknown) => void = () => undefined;
  const call = vi.fn(() => new Promise((done) => { resolve = done; }));
  const render = mount(<StepHandoffPill projectId="p1" dispatchId={DISPATCH} handoff={HANDOFF} />, call);
  await act(async () => pill().click());
  render(<StepHandoffPill projectId="p1" dispatchId={'99999999-9999-4999-8999-999999999999' as DispatchId} handoff={HANDOFF} />);
  await act(async () => resolve({ dispatchId: DISPATCH, kind: 'build_to_review', tokens: 1_200, text: 'STALE', fromStep: 'build' }));
  expect(pill().getAttribute('aria-expanded')).toBe('false');
  expect(document.body.textContent).not.toContain('STALE');
});
