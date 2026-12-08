// @vitest-environment jsdom
import type { MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { RoadmapGraph } from './RoadmapGraph';
import { WorkReleases } from './WorkReleases';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // jsdom has no layout: React Flow only needs these to exist; every size it draws with comes from the layout.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} } as unknown as typeof DOMMatrixReadOnly;
});

type Sent = { readonly callId?: number; readonly subId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
type Milestone = RpcOutput<'roadmap.get'>['milestones'][number];
type Release = RpcOutput<'release.list'>['releases'][number];

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A, B, C, D, E, OUTSIDE] = [id(1), id(2), id(3), id(4), id(5), id(9)] as [SliceId, SliceId, SliceId, SliceId, SliceId, SliceId];
const MILESTONE = id(100) as MilestoneId;

const slice = (sliceId: SliceId, title: string, over: Partial<Milestone['slices'][number]> = {}): Milestone['slices'][number] => ({
  sliceId, title, state: 'planned', holdKind: null, holdCode: null, currentStep: null, workflowSlug: 'feature', deps: [], ...over,
});
const MILESTONE_ROW: Milestone = {
  milestoneId: MILESTONE, code: 'M6', title: 'Work screen', purpose: '', status: 'active',
  slices: [
    slice(A, 'Contract', { state: 'completed' }),
    slice(B, 'Engine', { state: 'active', deps: [A] }),
    slice(C, 'Screen', { holdKind: 'owner', holdCode: 'needs_decision', hold: { code: 'needs_decision', reason: 'Two ways', since: 1 }, deps: [B, OUTSIDE] }),
    slice(D, 'Docs', { state: 'awaiting_gate', workflowSlug: 'docs' }), // the runner enters a gate with no hold: it still waits on the owner
    slice(E, 'Halt', { state: 'active', currentStep: 'review', holdKind: 'stopped', hold: { code: 'stopped', reason: 'Stopped by you', since: 1 } }),
  ],
};

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

/** `page` on a fake wire: `calls` reads a call's inputs, `answer` settles its latest call, `show` pushes a view. */
function render(page: ReactNode) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const host = document.body.appendChild(document.createElement('div'));
  host.style.cssText = 'width:1200px;height:700px';
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}>{page}</TransportProvider>));
  let rev = 0;
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  return {
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    show: (name: string, value: object) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === name)?.subId, rev: (rev += 1), view: { name, value } }),
  };
}

const click = (text: string) =>
  act(() => (Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text) as HTMLButtonElement).click());

test('the graph draws one node per slice with its status and an edge per dependency inside the milestone, dashed until met, and a node opens its slice', () => {
  const opened: SliceId[] = [];
  render(<RoadmapGraph milestone={MILESTONE_ROW} onOpen={(sliceId) => void opened.push(sliceId)} />);
  const node = (sliceId: SliceId) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${sliceId}"]`);
  const look = (sliceId: SliceId, selector: string) => node(sliceId)?.querySelector(selector)?.className ?? '';
  // a hold names itself, never the step it stopped on; only a slice the owner must move stands out
  expect([A, B, C, D, E].map((each) => node(each)?.textContent)).toEqual(['ContractFeatureMerged', 'EngineFeatureRunning', 'ScreenFeatureNeeds decision', 'DocsDocsAt gate', 'HaltFeatureStopped']);
  expect([C, D, E].map((each) => look(each, '[role="button"]').includes('border-primary/60'))).toEqual([true, true, false]);
  // the shared colour code: work type as its badge tint, status as its dot, and a pointer on what opens
  expect([look(A, '[data-slot="badge"]'), look(D, '[data-slot="badge"]')].map((tint) => /bg-(primary|info)\/12/.exec(tint)?.[1])).toEqual(['primary', 'info']);
  expect([look(A, 'span[aria-hidden]'), look(B, 'span[aria-hidden]')].map((dot) => /bg-(success|primary)\b/.exec(dot)?.[1])).toEqual(['success', 'primary']);
  expect(look(A, '[role="button"]')).toContain('cursor-pointer');
  // by dependency depth: each slice one column right of what it waits on
  const x = (sliceId: SliceId) => Number(/translate\(([-\d.]+)px/.exec(node(sliceId)?.style.transform ?? '')?.[1]);
  expect(x(A) < x(B) && x(B) < x(C)).toBe(true);
  const dash = (edge: string) => document.querySelector(`[data-id="${edge}"] path.react-flow__edge-path`)?.getAttribute('style')?.includes('stroke-dasharray');
  expect(document.querySelectorAll('.react-flow__edge')).toHaveLength(2); // the dependency outside the milestone draws none
  expect([dash(`${A}>${B}`), dash(`${B}>${C}`)]).toEqual([false, true]);
  expect(document.querySelector('.react-flow__node.connectable')).toBeNull();

  act(() => node(B)?.click());
  act(() => (node(C)?.querySelector('[role="button"]') as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(opened).toEqual([B, C]);
});

const release = (over: Partial<Release>): Release => ({
  releaseId: 'rel-1', milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Work screen', version: '3.6.0', state: 'awaiting_gate',
  notes: '- One\n- Two\n- Three\n- Four\n- Five\n- Six', notYet: false, notYetNote: null, steps: [{ name: 'tag', type: 'tag', status: 'pending' }], releasedAt: null, ...over,
});

test('a prepared release goes or is held back with a note, shows open pull requests in PR mode, and shipped ones list below', async () => {
  const screen = render(<WorkReleases projectId="p1" />);
  await screen.show('releases', { releases: [release({}), release({ releaseId: 'rel-0', milestoneCode: 'M5', milestoneTitle: 'Settings', version: '3.5.0', state: 'released', releasedAt: 1 })] });
  await screen.answer('release.settings', { settings: { pullRequests: true } });
  await screen.answer('release.pullRequests', { canOpen: true, reason: null, open: [{ number: 42, title: 'Work screen', url: 'https://example.test/pr/42' }] });
  const card = document.querySelector('[aria-label="M6 · Work screen"]');
  expect(card?.querySelectorAll('li')).toHaveLength(5 + 1 + 1); // five note bullets, one step, one pull request
  expect(card?.querySelector('a[href="https://example.test/pr/42"]')?.textContent).toBe('#42');
  expect(card?.querySelector('[data-slot="badge"]')?.className).toContain('bg-success/12'); // the release work type, coloured as everywhere
  expect(Array.from(card?.querySelectorAll('button') ?? []).every((button) => button.className.includes('cursor-pointer'))).toBe(true);
  expect(document.querySelector('section[aria-label="Shipped"]')?.textContent).toContain('M5 · Settings');

  click('Not yet');
  act(() => {
    const note = document.querySelector<HTMLTextAreaElement>('textarea') as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, 'After the demo');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  click('Hold it back');
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { releases: [release({ state: 'held', notYet: true, notYetNote: 'After the demo' })] });
  expect(card?.textContent).toContain('Held back: After the demo');
  expect(Array.from(document.querySelectorAll('button')).map((each) => each.textContent)).toEqual(['Release it']);

  click('Release it');
  expect(screen.calls('release.decide')).toEqual([
    { milestoneId: MILESTONE, decision: 'notYet', note: 'After the demo' },
    { milestoneId: MILESTONE, decision: 'go' },
  ]);
});
