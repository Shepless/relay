// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { RoadmapGraph } from './RoadmapGraph';
import type { Milestone } from './work-index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const slice = (sliceId: string, ...deps: string[]) =>
  ({ sliceId, deps, title: sliceId, state: 'planned', hold: null, currentStep: null, workflowSlug: null }) as unknown as Milestone['slices'][number];

test('the graph places slices in a column per wave and a row in roadmap order, with a cycle in the first column', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const slices = [slice('d', 'b', 'c'), slice('a'), slice('b', 'a'), slice('c', 'a'), slice('x', 'y'), slice('y', 'x')];
  const milestone = { milestoneId: 'm1', title: 'M1', slices } as unknown as Milestone;
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<RoadmapGraph milestone={milestone} onOpen={() => undefined} />));
  const at = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)?.style.transform;
  expect(Object.fromEntries(slices.map(({ sliceId }) => [sliceId, at(sliceId)]))).toEqual({
    a: 'translate(0px,0px)', x: 'translate(0px,60px)', y: 'translate(0px,120px)',
    b: 'translate(264px,0px)', c: 'translate(264px,60px)', d: 'translate(528px,0px)',
  });
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
