// @vitest-environment jsdom
import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkBoard, indexOf, type Plan } from './WorkBoard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Slice = Plan['milestones'][number]['slices'][number];
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` as SliceId;
const slice = (n: number, title: string, over: Partial<Slice> = {}): Slice => ({
  sliceId: sid(n), title, state: 'planned', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [], ...over,
});
const plan = (slices: Slice[]): Plan => ({
  milestones: [{ milestoneId: sid(100) as string as MilestoneId, code: 'M6', title: 'Work screen', purpose: '', status: 'active', slices }],
});

let root: Root | null = null;
beforeEach(() => {
  // a 390px phone: below `md`
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

function render(slices: Slice[], onClearFilters?: () => void) {
  const opened: SliceId[] = [];
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root?.render(<WorkBoard index={indexOf(plan(slices))} onOpen={(id) => void opened.push(id)} onClearFilters={onClearFilters} />));
  return opened;
}
const pills = () => Array.from(document.querySelectorAll('[role="radiogroup"] [role="radio"]'), (pill) => `${pill.textContent}${pill.getAttribute('aria-checked') === 'true' ? '*' : ''}`);
const pick = (label: string) => act(() => (Array.from(document.querySelectorAll<HTMLElement>('[role="radio"]')).find((pill) => pill.textContent?.startsWith(label)) as HTMLElement).click());
const panel = () => document.querySelector('section[aria-label]') as HTMLElement;

test('a phone shows one lane at a time from lane pills, opening on the first lane with work, each card its place, type, title and one cue', () => {
  const opened = render([
    slice(1, 'Engine', { state: 'active', currentStep: 'build' }),
    slice(2, 'Screen'),
    slice(3, 'Tests', { state: 'queued', workflowSlug: 'bugfix' }),
  ]);
  // Needs you and Held only while something is; In progress opens, as the first lane with work
  expect(pills()).toEqual(['In progress1*', 'Queued1', 'Planned1', 'Done0']);
  expect(document.querySelectorAll('section[aria-label]')).toHaveLength(1); // never the desktop columns
  expect(panel().getAttribute('aria-label')).toBe('In progress');
  // the lane says Running, so the badge carries only the step
  expect(panel().querySelector('[data-slice]')?.textContent).toBe('EngineM6 · 01Featurebuild');

  pick('Queued');
  expect(pills()).toEqual(['In progress1', 'Queued1*', 'Planned1', 'Done0']);
  expect(panel().textContent).toBe('TestsM6 · 03Bug fix#1 in queue');
  act(() => (panel().querySelector('[data-slice] button') as HTMLElement).click());
  expect(opened).toEqual([sid(3)]);

  pick('Done');
  expect(panel().textContent).toBe('Nothing merged yet');
});

test('a slice that needs the owner marks its pill and offers a 44px Review that opens it, and a lane its filters empty offers to clear them', () => {
  const clear = vi.fn();
  const opened = render([slice(1, 'Gate', { state: 'active', hold: { code: 'waiting_owner', reason: 'gate', since: 1 } })], clear);
  expect(pills()[0]).toBe('Needs you1*');
  expect(document.querySelector('[role="radio"] [data-tone]')?.getAttribute('data-tone')).toBe('needs_user');
  act(() => (Array.from(panel().querySelectorAll('button')).find((each) => each.textContent === 'Review') as HTMLElement).click());
  expect(opened).toEqual([sid(1)]);
  pick('Planned');
  expect(panel().textContent).toBe('Nothing planned that matches your filtersClear filters');
  act(() => (panel().querySelector('button') as HTMLButtonElement).click());
  expect(clear).toHaveBeenCalledOnce();
});
