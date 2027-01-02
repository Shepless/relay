// @vitest-environment jsdom
import type { MilestoneId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { BELOW_MD } from '../ui/use-media-query';
import { indexOf, type Milestone, type Plan } from './work-index';
import { NO_FILTER } from './WorkFilters';
import { WorkRoadmap } from './WorkRoadmap';
import { RoadmapGraph } from './RoadmapGraph';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
type Slice = Milestone['slices'][number];
const MILESTONE = '00000000-0000-4000-8000-000000000100' as MilestoneId;
const milestone = (over: Partial<Milestone>, slices: Slice[] = []): Milestone => ({ milestoneId: MILESTONE, code: 'M6', title: 'Work screen', purpose: '', status: 'active', slices, ...over });
const roots: Root[] = [];
afterEach(() => { act(() => roots.splice(0).forEach((root) => root.unmount())); document.body.innerHTML = ''; vi.unstubAllGlobals(); });

/** The roadmap on a fake wire, on a desktop or a 390px phone drilled into the milestone; release settings, when read, are answered (or refused). */
async function show(chosen: Milestone, phone: boolean, mode: 'direct' | 'pull_request' | Error = 'direct') {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: phone && query === BELOW_MD, addEventListener() {}, removeEventListener() {} }));
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), { frames: { request: () => 1, cancel: () => undefined }, timer: () => () => undefined });
  act(() => events?.opened());
  const plan: Plan = { milestones: [chosen] };
  const none = { busy: false, archive: () => undefined, unarchive: () => undefined } as never;
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <WorkRoadmap projectId="p1" plan={plan} index={indexOf(plan)} onOpen={() => undefined} initialMilestoneId={MILESTONE} highlightSliceIds={new Set()} highlightMilestoneIds={new Set()} onClearHighlight={() => undefined}
          filter={NO_FILTER} onFilter={() => undefined} archived={{ plan: null, error: null, reload: () => undefined }} changes={none} scope={null} query="" onQuery={() => undefined} types={[]} drilled={phone ? chosen : undefined} onDrill={() => undefined} backTo="#/p1/work" onCloseSlice={() => undefined} />
      </TooltipProvider>
    </TransportProvider>,
  ));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const reply = {
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    calls: (name: string) => named(name).map((message) => message.call?.input),
    toasts: () => socket.toasts.get(),
  };
  if (reply.calls('release.settings').length > 0) {
    await (mode instanceof Error ? reply.fail('release.settings', mode.message) : reply.answer('release.settings', { settings: { targetBranch: 'main', milestoneMergeMode: mode } }));
  }
  return reply;
}
const landButton = () => Array.from(document.querySelectorAll('button')).find((each) => /^(Merge to|Open combined)/.test(each.textContent ?? ''));
test('a milestone without a branch reads no release settings, and an unreadable setting is shown rather than hiding the action silently', async () => {
  const plain = await show(milestone({}), false);
  expect(plain.calls('release.settings')).toEqual([]);
  act(() => void roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  await show(milestone({ branchName: 'relay/milestone-m6' }), false, new Error('Settings unavailable'));
  expect(landButton()).toBeUndefined();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
});

test.each([['desktop', false], ['390px phone', true]])('a milestone branch on a %s shows its pill and Preview link and merges to the target, refusals inline and a failed push as a toast', async (_name, phone) => {
  const reply = await show(milestone({ branchName: 'relay/milestone-m6' }), phone);
  act(() => (landButton() as HTMLElement).click());
  expect(reply.calls('release.landMilestone')).toEqual([{ milestoneId: MILESTONE }]);
  await reply.fail('release.landMilestone', 'Slices are still unfinished');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');

  act(() => (landButton() as HTMLElement).click());
  const warning = 'Warning: merged locally, but main could not be pushed to origin (offline)';
  await reply.answer('release.landMilestone', { mode: 'direct', prUrl: null, prNumber: null, warning });
  // With an action, since phones hide a toast that has none.
  expect(reply.toasts()).toMatchObject([{ tone: 'warning', body: warning, action: { label: 'Push settings' } }]);
});

const text = (node: Element | null) => node?.textContent ?? '';

test('the desktop header states title, purpose (clamped, full text on hover) then progress with the branch, and Clear highlight only while highlighting', async () => {
  await show(milestone({ purpose: 'Calmer header', branchName: 'relay/milestone-m6' }), false);
  const purpose = document.querySelector('p[title="Calmer header"]') as HTMLElement;
  expect(purpose.className).toContain('line-clamp-2');
  const lines = Array.from(document.querySelectorAll('h2, p[title], code')).map((each) => each.tagName);
  expect(lines).toEqual(['H2', 'P', 'CODE']);
  expect(text(document.body)).not.toContain('Clear highlight');
});

test('the phone page shows the purpose', async () => {
  await show(milestone({ purpose: 'Calmer header' }), true);
  expect(text(document.querySelector('p[title="Calmer header"]'))).toBe('Calmer header');
});

/** A slice that waits on the given earlier ones (by position, from 1). */
const slice = (at: number, ...deps: number[]): Slice => ({
  sliceId: `00000000-0000-4000-8000-0000000002${String(at).padStart(2, '0')}`, title: `Slice ${at}`, lifecycle: 'planned', hold: null, currentStep: null, workflowSlug: 'feature',
  deps: deps.map((dep) => `00000000-0000-4000-8000-0000000002${String(dep).padStart(2, '0')}`),
}) as unknown as Slice;
const diamond = [slice(1), slice(2, 1), slice(3, 1), slice(4, 2, 3)];
const serial = [slice(1), slice(2, 1), slice(3, 2), slice(4, 3)];
const button = (name: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === name);
const press = (name: string) => act(async () => (button(name) as HTMLElement).click());
const headings = () => Array.from(document.querySelectorAll('section > h2')).map(text);

test('a healthy milestone states its waves in the list and header, with no warning or Ask Lead', async () => {
  await show(milestone({}, diamond), false);
  expect(text(document.body)).toContain('3 waves · up to 2 in parallel');
  expect(text(document.body)).not.toContain('Serial');
  expect(button('Ask Lead to parallelize')).toBeUndefined();
});

test.each([['shipped', { status: 'shipped' as const }, diamond], ['one-slice', {}, [slice(1)]]])('a %s milestone gets no wave cue and no Waves layout', async (_name, over, slices) => {
  await show(milestone(over, slices), false);
  expect(text(document.body)).not.toMatch(/\d waves?\b|Serial/);
  expect(button('Waves')).toBeUndefined();
  expect(button('List')).toBeDefined();
});

test.each([['desktop', false], ['390px phone', true]])('a serial chain on a %s warns and asks Lead, reporting a failure and then the way to its chat', async (_name, phone) => {
  const reply = await show(milestone({}, serial), phone);
  expect(text(document.body)).toContain('4 waves · Serial');
  await press('Ask Lead to parallelize');
  await reply.fail('chat.open', 'Lead is unavailable');
  expect(text(document.querySelector('[role="alert"]'))).toContain('Something went wrong on Relay’s side.');
  await press('Ask Lead to parallelize');
  await reply.answer('chat.open', { sessionId: '00000000-0000-4000-8000-000000000300' });
  await reply.answer('chat.send', { ok: true });
  expect(reply.calls('chat.send')).toEqual([expect.objectContaining({ kind: 'message', text: expect.stringContaining('serial chain') })]);
  expect(text(document.querySelector('[role="status"]'))).toBe('Sent to Lead · Open Lead chat');
  expect(document.querySelector('[role="status"] a')?.getAttribute('href')).toContain('lead');
  expect(button('Ask Lead to parallelize')).toBeUndefined();
});

test.each([['desktop', false], ['390px phone', true]])('on a %s List is the default and Waves groups by wave, folding one-slice waves, each group collapsible', async (_name, phone) => {
  await show(milestone({}, [slice(1), slice(2, 1), slice(3, 1), slice(4, 2, 3), slice(5, 4)]), phone);
  expect(headings()).toEqual([]);
  await press('Waves');
  expect(headings()).toEqual(['Wave 11Ready', 'Wave 22', 'Waves 3–4One slice each']);
  const toggle = document.querySelector('section[aria-label="Wave 2"] button[aria-expanded]') as HTMLElement;
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  act(() => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(text(document.body)).not.toContain('Slice 2');
  expect(text(document.body)).toContain('Slice 5');
});

describe('RoadmapGraph', () => {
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
});
