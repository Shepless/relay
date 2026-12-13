// @vitest-environment jsdom
import type { MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { RoadmapGraph } from './RoadmapGraph';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // jsdom has no layout: React Flow only needs these to exist; every size it draws with comes from the layout.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} } as unknown as typeof DOMMatrixReadOnly;
});

type Milestone = RpcOutput<'roadmap.get'>['milestones'][number];

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A, B, C, D, E, OUTSIDE] = [id(1), id(2), id(3), id(4), id(5), id(9)] as [SliceId, SliceId, SliceId, SliceId, SliceId, SliceId];
const MILESTONE = id(100) as MilestoneId;

const slice = (sliceId: SliceId, title: string, over: Partial<Milestone['slices'][number]> = {}): Milestone['slices'][number] => ({
  sliceId, title, state: 'planned', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [], ...over,
});
const MILESTONE_ROW: Milestone = {
  milestoneId: MILESTONE, code: 'M6', title: 'Work screen', purpose: '', status: 'active',
  slices: [
    slice(A, 'Contract', { state: 'completed' }),
    slice(B, 'Engine', { state: 'active', deps: [A] }),
    slice(C, 'Screen', { hold: { code: 'needs_decision', reason: 'Two ways', since: 1 }, deps: [B, OUTSIDE] }),
    slice(D, 'Docs', { state: 'active', hold: { code: 'waiting_owner', reason: 'Waiting for review', since: 1 }, workflowSlug: 'docs' }),
    slice(E, 'Halt', { state: 'active', currentStep: 'review', hold: { code: 'stopped', reason: 'Stopped by you', since: 1 } }),
  ],
};

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

/** `page` on a fake wire it never needs to answer. */
function render(page: ReactNode) {
  let events: { opened(): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: () => undefined, close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const host = document.body.appendChild(document.createElement('div'));
  host.style.cssText = 'width:1200px;height:700px';
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}>{page}</TransportProvider>));
}

test('the graph draws one node per slice with its status and an edge per dependency inside the milestone, dashed until met, and a node opens its slice', () => {
  const opened: SliceId[] = [];
  render(<RoadmapGraph milestone={MILESTONE_ROW} onOpen={(sliceId) => void opened.push(sliceId)} />);
  const node = (sliceId: SliceId) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${sliceId}"]`);
  const look = (sliceId: SliceId, selector: string) => node(sliceId)?.querySelector(selector)?.className ?? '';
  // a hold names itself, never the step it stopped on; only a slice the owner must move stands out
  expect([A, B, C, D, E].map((each) => node(each)?.textContent)).toEqual(['ContractFeatureMerged', 'EngineFeatureRunning', 'ScreenFeatureNeeds decision', 'DocsDocsAt gate', 'HaltFeatureStopped']);
  expect([C, D, E].map((each) => look(each, '[role="button"]').includes('border-warning/60'))).toEqual([true, true, false]);
  // the shared colour code: work type as its label, status as its glyph, and a pointer on what opens
  expect([A, D].map((each) => node(each)?.querySelector('[data-work-type]')?.getAttribute('data-work-type'))).toEqual(['feature', 'docs']);
  expect([A, B].map((each) => node(each)?.querySelector('[data-tone]')?.getAttribute('data-tone'))).toEqual(['completed', 'building']);
  expect(look(A, '[role="button"]')).toContain('cursor-pointer');
  // by dependency depth: each slice one column right of what it waits on
  const x = (sliceId: SliceId) => Number(/translate\(([-\d.]+)px/.exec(node(sliceId)?.style.transform ?? '')?.[1]);
  expect(x(A) < x(B) && x(B) < x(C)).toBe(true);
  const dash = (edge: string) => document.querySelector(`[data-id="${edge}"] path.react-flow__edge-path`)?.getAttribute('style')?.includes('stroke-dasharray');
  expect(document.querySelectorAll('.react-flow__edge')).toHaveLength(2); // the dependency outside the milestone draws none
  expect([dash(`${A}>${B}`), dash(`${B}>${C}`)]).toEqual([false, true]);
  expect(document.querySelector('.react-flow__node.connectable')).toBeNull();
  expect(document.querySelector('.react-flow__attribution')).toBeNull();

  act(() => node(B)?.click());
  act(() => (node(C)?.querySelector('[role="button"]') as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(opened).toEqual([B, C]);
});
