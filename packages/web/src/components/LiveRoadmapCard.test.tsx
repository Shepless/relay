// @vitest-environment jsdom
import { openWire } from '../transport/fake-wire';
import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { type ViewValue } from '../transport/ws';
import type { RoadmapItem } from './chat-exchanges';
import { LiveRoadmapCard } from './LiveRoadmapCard';
type Scope = ViewValue<'roadmapScope'>;
type LiveSlice = Scope['slices'][number];
type LiveMilestone = Scope['milestones'][number];
type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string; readonly sliceIds?: string[]; readonly milestoneIds?: string[] } };
const uuid = (lead: string, n: number) => `${lead}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sid = (n: number) => uuid('00000000', n) as SliceId;
const mid = (n: number) => uuid('11111111', n) as MilestoneId;
const item = (id: number, milestones: RoadmapItem['milestones'], slices: RoadmapItem['slices']): RoadmapItem =>
  ({ kind: 'roadmap_changes', id, ordinal: id, turnId: id, at: 1, streaming: false, milestones, slices });
const sliceChange = (n: number, milestone: number, op: 'created' | 'edited' | 'removed' = 'created') =>
  ({ sliceId: sid(n), milestoneId: mid(milestone), op, title: `Slice ${n}` });
const milestoneChange = (n: number, op: 'created' | 'edited' | 'removed' = 'created') => ({ milestoneId: mid(n), op, code: `M${n}`, title: `Milestone ${n}` });
const live = (n: number, milestone: number, over: Partial<LiveSlice> = {}): LiveSlice => ({
  sliceId: sid(n), milestoneId: mid(milestone), position: n, title: `Slice ${n}`, state: 'planned', hold: null, nextRetryAt: null,
  workflowSlug: 'feature', currentStep: null, outcome: '', steps: [], checks: { met: 0, total: 0 },
  timing: { createdAt: 0, startedAt: null, endedAt: null, mergeMs: null, currentStepStartedAt: null }, ...over,
});
const counts = { total: 0, planned: 0, queued: 0, active: 0, waitingOwner: 0, stopped: 0, held: 0, completed: 0, released: 0 };
const liveMilestone = (n: number, over: Partial<LiveMilestone> = {}): LiveMilestone =>
  ({ milestoneId: mid(n), code: `M${n}`, title: `Milestone ${n}`, position: n, status: 'active', stateCounts: counts, ...over });
const roots: Root[] = [];
afterEach(() => { act(() => roots.splice(0).forEach((root) => root.unmount())); document.body.innerHTML = ''; });

/** The card mounted on a fake wire: `show` pushes its `roadmapScope` view, `unmount` takes it away. */
function mount(items: readonly RoadmapItem[]) {
  const { sent, events, socket, elapse } = openWire<Sent>();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  const render = (shown: readonly RoadmapItem[]) => act(() => root.render(
    <TransportProvider socket={socket}>
      <LiveRoadmapCard projectId="p1" items={shown} onOpenSlice={() => undefined} onOpenRoadmap={() => undefined} />
    </TransportProvider>,
  ));
  render(items);
  let rev = 0;
  const subs = () => sent.filter((message) => message.type === 'view.sub');
  return {
    sent,
    subs,
    render,
    elapse,
    show: (value: Scope) => act(async () => events?.message(JSON.stringify({ type: 'view.patch', subId: subs().at(-1)?.subId, rev: (rev += 1), view: { name: 'roadmapScope', value } }))),
    unmount: () => act(() => roots.splice(roots.indexOf(root), 1)[0]?.unmount()),
  };
}
const text = () => document.body.textContent ?? '';
const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector));
const button = (label: RegExp) => {
  const found = all('button').find((each) => label.test(each.textContent ?? ''));
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: RegExp) => act(() => button(label).click());
const cleanup = () => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
};
test('a card holds one roadmapScope subscription for its sorted ids, updates in place on each patch, and drops it on unmount', async () => {
  const card = mount([
    item(1, [], Array.from({ length: 19 }, (_, at) => sliceChange(20 - at, 1))),
    item(2, [milestoneChange(1, 'edited')], [sliceChange(1, 1, 'edited'), sliceChange(2, 1, 'edited')]),
  ]);
  expect(card.subs()).toHaveLength(1);
  expect(card.subs()[0]?.view).toEqual({ name: 'roadmapScope', projectId: 'p1', sliceIds: Array.from({ length: 20 }, (_, at) => sid(at + 1)), milestoneIds: [mid(1)] });
  const scope = (merged: number): Scope => ({ milestones: [liveMilestone(1)], slices: Array.from({ length: 20 }, (_, at) => live(at + 1, 1, { state: at < merged ? 'completed' : 'active' })) });
  await card.show(scope(19));
  const frame = document.body.firstElementChild?.firstElementChild;
  expect(text()).toContain('19 of 20 merged');
  await card.show(scope(20));
  expect(text()).toContain('20 of 20 merged');
  expect(document.body.firstElementChild?.firstElementChild).toBe(frame); // the same card, changed in place
  expect(card.subs()).toHaveLength(1);
  // slice 20 gone from the view since: shown removed
  await card.show({ ...scope(20), slices: scope(20).slices.slice(0, 19) });
  await act(async () => all('[data-milestone] button')[0]?.click());
  await click(/^Show all 20$/);
  const marks = (n: number) => document.querySelector(`[data-slice="${sid(n)}"] [aria-label]`)?.textContent;
  expect([marks(1), marks(2), marks(20)]).toEqual(['~', '+', '−']);
  expect(text()).toContain('19 of 19 merged');
  const subId = card.subs()[0]?.subId;
  card.unmount();
  card.elapse(); // the view lingers 5 min after its card
  expect(card.sent.filter((message) => message.type === 'view.unsub')).toEqual([{ type: 'view.unsub', subId }]);
});
test('a growing exchange keeps its new entities marked as theirs while their view loads, and changes netting to nothing hold no view', async () => {
  const first = item(1, [], [sliceChange(1, 1), sliceChange(2, 1)]);
  const card = mount([first]);
  await card.show({ milestones: [liveMilestone(1)], slices: [live(1, 1), live(2, 1)] });
  card.render([first, item(2, [milestoneChange(2)], [sliceChange(3, 2)])]);
  expect(card.subs()).toHaveLength(2);
  card.elapse();
  expect(card.sent.filter((message) => message.type === 'view.unsub')).toHaveLength(1);
  await act(async () => all(`[data-milestone="${mid(2)}"] button`)[0]?.click());
  expect(all('[aria-label="Added"]')).toHaveLength(2); // the last view never asked for slice 3 or milestone 2
  expect(all('[aria-label="Removed"]')).toHaveLength(0);
  await card.show({ milestones: [liveMilestone(1), liveMilestone(2)], slices: [live(1, 1), live(2, 1)] });
  expect(all('[aria-label="Removed"]')).toHaveLength(1); // read for it now, and slice 3 is gone
  cleanup();
  const none = mount([item(1, [], [sliceChange(1, 1)]), item(2, [], [sliceChange(1, 1, 'removed')])]);
  expect(none.subs()).toHaveLength(0);
  expect(document.body.textContent).toBe('');
});
