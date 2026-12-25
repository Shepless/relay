// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { CheckingCard } from './architecture/MapStatus';
import type { ArchitectureView } from './architecture/tone';
import { ArchitectureReviewCard } from './ArchitectureReviewCard';
import { groupExchanges, type ArchitectureReview, type ChatItem } from './chat-exchanges';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const roots: Root[] = [];
afterEach(() => { act(() => roots.splice(0).forEach((root) => root.unmount())); document.body.innerHTML = ''; });

const RUNNING: ArchitectureReview = { runId: 'run', state: 'running', depth: 'fast', label: 'Checking code quality…', progressPct: 60, startedAt: 0, endedAt: null };

/** The review as the chat reads it from its notice. */
function read(card: object): ArchitectureReview {
  const item = { id: 1, ordinal: 1, kind: 'notice', noticeKind: 'architecture_review', text: JSON.stringify(card), state: null, turnId: null, streaming: false, at: 0 } as unknown as ChatItem;
  const [entry] = groupExchanges([item])[0]!.entries;
  if (entry?.type !== 'archreview') throw new Error('not a review card');
  return entry.review;
}

function render(review: ArchitectureReview) {
  const actions = { cancel: vi.fn(() => Promise.resolve()), open: vi.fn() };
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<ArchitectureReviewCard review={review} actions={actions} />));
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === label);
  return { actions, button };
}

test('a running review reads its pass and progress, and offers Cancel and Open Architecture', async () => {
  const { actions, button } = render(read(RUNNING));
  expect(document.body.textContent).toContain('Checking code quality…');
  expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('60');
  await act(async () => button('Cancel')!.click());
  act(() => button('Open Architecture')!.click());
  expect([actions.cancel.mock.calls.length, actions.open.mock.calls.length]).toEqual([1, 1]);
});

test('a finished review settles with its results and no Cancel', () => {
  const stats = { findings: 3, trouble: 1, watch: 2, patterns: 4, filesRead: 12, healthPct: 90 };
  const { button } = render(read({ ...RUNNING, state: 'completed', endedAt: 65_000, stats }));
  expect(document.body.textContent).toContain('Fast architecture review · 1:05');
  expect(document.body.textContent).toContain('3 open findings (High priority: 1, Minor: 2)');
  expect(button('Cancel')).toBeUndefined();
});

test('only a Deep audit reads its percentage', () => {
  render(read(RUNNING));
  expect(document.body.textContent).not.toContain('%');
  render(read({ ...RUNNING, depth: 'deep', label: 'Pass 2/3 · web' }));
  expect(document.body.textContent).toContain('Pass 2/3 · web60%');
});

test.each([['deep', true], ['fast', false]] as const)('the Architecture page card of a %s review reads its percentage: %s', (depth, shown) => {
  const step = { id: 'read', label: 'Reading web…', status: 'running', detail: '40%' } as const;
  const checking: ArchitectureView['checking'] = { active: true, total: 3, done: 0, files: [], startedAt: 0, error: null, depth, progressPct: 40, steps: [step] };
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<CheckingCard checking={checking} />));
  expect(document.body.textContent).toContain('Reading web…');
  expect(document.body.textContent?.includes('40%')).toBe(shown);
  expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('40');
});
