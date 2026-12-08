// @vitest-environment jsdom
import type { MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { Work } from './Work';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // jsdom has no layout: React Flow only needs these to exist.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} } as unknown as typeof DOMMatrixReadOnly;
});

type Sent = { readonly callId?: number; readonly subId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
type Plan = RpcOutput<'roadmap.get'>;
type Slice = Plan['milestones'][number]['slices'][number];

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [MERGED, READY, BLOCKED, RUNNING, QUEUED, GATE, LATER, DECIDE] = [1, 2, 3, 4, 5, 6, 7, 8].map(id) as SliceId[] as [SliceId, SliceId, SliceId, SliceId, SliceId, SliceId, SliceId, SliceId];
const [M1, M2] = [id(101), id(102)] as [MilestoneId, MilestoneId];

const slice = (sliceId: SliceId, title: string, over: Partial<Slice> = {}): Slice => ({
  sliceId, title, state: 'planned', holdKind: null, holdCode: null, currentStep: null, workflowSlug: 'delivery', deps: [], ...over,
});
const PLAN: Plan = {
  milestones: [
    {
      milestoneId: M1, code: 'M6', title: 'Work screen', purpose: 'Board and roadmap.', status: 'active',
      slices: [
        slice(MERGED, 'Contract', { state: 'completed' }),
        slice(READY, 'Screen', { deps: [MERGED] }),
        slice(BLOCKED, 'Docs', { deps: [RUNNING] }),
        slice(RUNNING, 'Engine', { state: 'active', currentStep: 'build' }),
        slice(QUEUED, 'Tests', { state: 'queued' }),
        slice(GATE, 'Gate card', { state: 'awaiting_gate' }),
        slice(DECIDE, 'Pick a path', { state: 'active', currentStep: 'plan', holdKind: 'owner', holdCode: 'needs_decision' }),
      ],
    },
    { milestoneId: M2, code: 'M7', title: 'Cutover', purpose: '', status: 'scoped', slices: [slice(LATER, 'Migrate', { deps: [READY] })] },
  ],
};

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

/** Work for project p1 on a fake wire: `show` pushes a view, `answer` settles the latest call of a name. */
async function render() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><Work projectId="p1" /></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  let rev = 0;
  const screen = {
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    show: (name: string, value: object) =>
      say({ type: 'view.patch', subId: sent.filter((message) => message.view?.name === name).at(-1)?.subId, rev: (rev += 1), view: { name, value } }),
  };
  await screen.show('plan', PLAN);
  await screen.show('baseline', { standing: 'passing', checkedAt: null });
  return screen;
}

const button = (text: string, within: ParentNode = document) => {
  const found = Array.from(within.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (element: HTMLElement) => act(() => element.click());
const lane = (label: string) => document.querySelector(`section[aria-label="${label}"]`);
const cueOf = (sliceId: SliceId) => document.querySelector(`[data-slice="${sliceId}"] > span:last-child > span:last-child`)?.textContent ?? '';
const titlesIn = (label: string) => Array.from(lane(label)?.querySelectorAll('[data-slice] > span:first-child') ?? []).map((each) => each.textContent);

test('the Board sorts live slices into lanes, builds what is ready, and resolves a held slice in the slide-over', async () => {
  const screen = await render();
  expect(titlesIn('Needs you')).toEqual(['Gate card', 'Pick a path']);
  // an owner hold shows what the owner must do, not the step it stopped on; no card repeats its lane's word
  expect(cueOf(DECIDE)).toBe('Decide');
  expect([MERGED, RUNNING, QUEUED, READY].map(cueOf)).toEqual(['M6', 'build', 'M6', 'M6']);
  expect(titlesIn('Running')).toEqual(['Engine']);
  expect(titlesIn('Queued')).toEqual(['Tests']);
  expect(titlesIn('Planned')).toEqual(['Screen', 'Docs', 'Migrate']);
  expect(titlesIn('Done')).toEqual(['Contract']);
  expect(lane('Running')?.querySelector('[data-slice]')?.textContent).toContain('build');
  expect(document.body.textContent).toContain('Baseline passing');

  // only Screen is planned, unheld and has every dependency merged
  await click(button('Build ready · 1'));
  expect(screen.calls('pipeline.build')).toEqual([{ target: 'ready' }]);

  await click(lane('Needs you')?.querySelector<HTMLButtonElement>(`[data-slice="${GATE}"]`) as HTMLButtonElement);
  await screen.show('slice', {
    sliceId: GATE, state: 'awaiting_gate', holdKind: null, holdReason: null, workflowSlug: 'delivery', currentStep: null,
    steps: [], checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false,
  });
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
  await click(button('Approve', dialog));
  expect(screen.calls('pipeline.resolve')).toEqual([{ of: 'gate', sliceId: GATE, approve: true }]);

  await click(button('Releases'));
  expect(lane('Running')).toBeNull();
  await screen.show('releases', { releases: [{
    releaseId: 'r1', milestoneId: M1, milestoneCode: 'M6', milestoneTitle: 'Work screen', version: '3.6.0', state: 'awaiting_gate',
    notes: '- Board', notYet: false, notYetNote: null, steps: [], releasedAt: null,
  }] });
  await click(button('Release it'));
  expect(screen.calls('release.decide')).toEqual([{ milestoneId: M1, decision: 'go' }]);
});

test('the Roadmap shows the chosen milestone on the right, as rows or a graph, and opens a slice', async () => {
  const screen = await render();
  await click(button('Roadmap'));
  const nav = document.querySelector('nav[aria-label="Milestones"]') as HTMLElement;
  const pane = () => document.querySelector('section h2')?.textContent;
  expect(pane()).toBe('Work screen');
  expect(nav.querySelector('[aria-current="true"]')?.textContent).toContain('1/7 merged');
  expect(document.body.textContent).toContain('Board and roadmap.');
  expect(document.querySelector('[aria-label="Milestone"]')).not.toBeNull();
  expect(document.querySelector(`ul [data-slice="${DECIDE}"]`)?.textContent).toContain('Decide');
  // scoped to the milestone, not repeated in the header
  expect(Array.from(document.querySelectorAll('button')).filter((each) => each.textContent?.startsWith('Build ready'))).toHaveLength(1);
  await click(button('Build ready · 1'));
  expect(screen.calls('pipeline.build')).toEqual([{ target: 'ready', milestoneId: M1 }]);

  await click(Array.from(nav.querySelectorAll('button')).find((each) => each.textContent?.includes('Cutover')) as HTMLButtonElement);
  expect(pane()).toBe('Cutover');
  expect(Array.from(document.querySelectorAll('ul [data-slice]')).map((each) => each.getAttribute('data-slice'))).toEqual([LATER]);
  expect(document.body.textContent).not.toContain('Build ready'); // Migrate waits on an unmerged slice

  await click(button('Graph'));
  expect(document.querySelector('[aria-label="Cutover dependency graph"]')).not.toBeNull();
  expect(document.querySelector('ul [data-slice]')).toBeNull();

  await click(button('List'));
  await click(document.querySelector<HTMLButtonElement>(`ul [data-slice="${LATER}"]`) as HTMLButtonElement);
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
});
