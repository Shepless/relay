// @vitest-environment jsdom
import { pageRoot, unmountPages } from '../transport/fake-wire';
import type { DispatchId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { StepHandoffPill } from './StepHandoffPill';
import { cacheHitPercent, exactTokens } from './format-tokens';
const DISPATCH = '77777777-7777-4777-8777-777777777777' as DispatchId;
const HANDOFF = { kind: 'build_to_review', tokens: 1_200, preview: 'diff head', fromStep: 'build' } as const;
afterEach(unmountPages);
function mount(node: React.ReactNode, call: (...args: unknown[]) => Promise<unknown> = () => Promise.resolve({})) {
  const root = pageRoot();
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
test('the handoff is folded, read once on the first open and never again, and can be copied', async () => {
  const call = vi.fn(() => Promise.resolve({ dispatchId: DISPATCH, kind: 'build_to_review', tokens: 1_200, text: 'FULL TEXT', fromStep: 'build' }));
  const writeText = vi.fn(() => Promise.resolve());
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  mount(<StepHandoffPill projectId="p1" dispatchId={DISPATCH} handoff={HANDOFF} />, call);
  expect(pill().getAttribute('aria-expanded')).toBe('false');
  expect(call).not.toHaveBeenCalled();
  await act(async () => pill().click());
  expect(call).toHaveBeenCalledExactlyOnceWith('pipeline.dispatchHandoff', { dispatchId: DISPATCH }, 'p1');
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
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t load the handoff');
  await act(async () => (Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Try again') as HTMLButtonElement).click());
  expect(call).toHaveBeenCalledTimes(2);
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
