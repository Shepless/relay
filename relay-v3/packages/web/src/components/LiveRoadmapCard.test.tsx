// @vitest-environment jsdom
import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket, type ViewValue } from '../transport/ws';
import type { RoadmapItem } from './chat-exchanges';
import { LiveRoadmapCard } from './LiveRoadmapCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

/** The card mounted on a fake wire: `show` pushes its `roadmapScope` view, `unmount` takes it away. */
function mount(items: readonly RoadmapItem[]) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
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

test('the card takes its mode from how much changed: a full slice card, compact rows, milestone groups, or a milestone card', async () => {
  // one slice: the full live card
  const one = mount([item(1, [], [sliceChange(3, 6)])]);
  await one.show({
    milestones: [liveMilestone(6)],
    slices: [live(3, 6, {
      state: 'completed', outcome: 'Cards update live.', checks: { met: 2, total: 2 },
      steps: [{ name: 'build', type: 'build', status: 'succeeded' }, { name: 'repair', type: 'repair', status: 'pending' }, { name: 'merge', type: 'merge', status: 'succeeded' }],
      timing: { createdAt: 0, startedAt: 1_000, endedAt: 600_000, mergeMs: 9_000, currentStepStartedAt: null },
    })],
  });
  expect(text()).toContain('Merged');
  expect(text()).toContain('Feature');
  expect(text()).toContain('M6 · 3');
  expect(text()).toContain('Plan to merged in 10 min · merging took 9 s');
  expect(text()).toContain('2 checks · 2 of 2 checked ›');
  expect(all('[data-step]').map((step) => step.textContent)).toEqual(['Build', 'Merge']); // a repair step only once it ran
  cleanup();

  // 2–5 slices: one card of compact rows
  const few = mount([item(1, [], [sliceChange(1, 6), sliceChange(2, 6), sliceChange(3, 6, 'edited')])]);
  await few.show({ milestones: [liveMilestone(6)], slices: [live(1, 6), live(2, 6), live(3, 6)] });
  expect(all('[data-slice]')).toHaveLength(3);
  expect(all('[data-milestone]')).toHaveLength(0);
  cleanup();

  // a milestone changed beside its own slices is said too: above the rows, or quietly in the one slice's card
  const withMilestone = mount([item(1, [milestoneChange(6)], [sliceChange(1, 6), sliceChange(2, 6), sliceChange(3, 6)])]);
  await withMilestone.show({ milestones: [liveMilestone(6)], slices: [live(1, 6), live(2, 6), live(3, 6)] });
  expect(all('[data-slice]')).toHaveLength(3);
  expect(text()).toContain('M6Milestone 6');
  cleanup();
  const sliceWithMilestone = mount([item(1, [milestoneChange(6)], [sliceChange(3, 6)])]);
  await sliceWithMilestone.show({ milestones: [liveMilestone(6)], slices: [live(3, 6)] });
  expect(text()).toContain('Slice');
  expect(text()).toContain('M6Milestone 6');
  expect(all('[aria-label="Added"]')).toHaveLength(2);
  cleanup();

  // a milestone changed beside slices of another: grouped, so neither is dropped
  const elsewhere = mount([item(1, [milestoneChange(7, 'removed')], [sliceChange(1, 6, 'edited')])]);
  await elsewhere.show({ milestones: [liveMilestone(6)], slices: [live(1, 6)] });
  expect(all('[data-milestone]').map((group) => group.dataset.milestone).sort()).toEqual([mid(6), mid(7)]);
  cleanup();

  // 6 or more slices, or 2 or more milestones: groups, collapsed, with a summary line and "Show all N" past 8
  const slices = [...Array.from({ length: 12 }, (_, at) => sliceChange(at + 1, 1)), ...Array.from({ length: 8 }, (_, at) => sliceChange(at + 21, 2)), sliceChange(31, 3, 'edited'), sliceChange(32, 3, 'edited')];
  const many = mount([item(1, [milestoneChange(1), milestoneChange(2)], slices)]);
  await many.show({ milestones: [liveMilestone(1), liveMilestone(2), liveMilestone(3)], slices: slices.map((change) => live(Number(change.sliceId.slice(-2)), Number(change.milestoneId.slice(-1)))) });
  expect(text()).toContain('Roadmap changes');
  expect(text()).toContain('+ 2 milestones · + 20 slices · ~ 2 edited');
  expect(all('[data-milestone]')).toHaveLength(3);
  expect(all('[data-slice]')).toHaveLength(0);
  await act(async () => all('[data-milestone="' + mid(1) + '"] button')[0]?.click());
  expect(all('[data-slice]')).toHaveLength(8);
  await click(/^Show all 12$/);
  expect(all('[data-slice]')).toHaveLength(12);
  cleanup();

  // a milestone alone: its status and how its slices stand
  const milestone = mount([item(1, [milestoneChange(4, 'edited')], [])]);
  await milestone.show({ milestones: [liveMilestone(4, { stateCounts: { ...counts, total: 4, planned: 2, active: 1, completed: 1 } })], slices: [] });
  expect(text()).toContain('Active');
  expect(text()).toContain('2 planned');
  expect(text()).toContain('1 running');
  expect(text()).toContain('1 merged');
});

test('a card holds one roadmapScope subscription for its sorted ids, updates in place on each patch, and drops it on unmount', async () => {
  // the exchange's two turns name slice 2 twice: created, then edited (still created); slice 1 only edited
  const card = mount([
    item(1, [], Array.from({ length: 19 }, (_, at) => sliceChange(20 - at, 1))),
    item(2, [milestoneChange(1, 'edited')], [sliceChange(1, 1, 'edited'), sliceChange(2, 1, 'edited')]),
  ]);
  expect(card.subs()).toHaveLength(1);
  expect(card.subs()[0]?.view).toEqual({ name: 'roadmapScope', projectId: 'p1', sliceIds: Array.from({ length: 20 }, (_, at) => sid(at + 1)), milestoneIds: [mid(1)] });

  const scope = (merged: number): Scope => ({
    milestones: [liveMilestone(1)],
    slices: Array.from({ length: 20 }, (_, at) => live(at + 1, 1, { state: at < merged ? 'completed' : 'active' })),
  });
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
  expect(card.sent.filter((message) => message.type === 'view.unsub')).toEqual([{ type: 'view.unsub', subId }]);
});

test('a growing exchange keeps its new entities marked as theirs while their view loads, and changes netting to nothing hold no view', async () => {
  const first = item(1, [], [sliceChange(1, 1), sliceChange(2, 1)]);
  const card = mount([first]);
  await card.show({ milestones: [liveMilestone(1)], slices: [live(1, 1), live(2, 1)] });

  card.render([first, item(2, [milestoneChange(2)], [sliceChange(3, 2)])]);
  expect(card.subs()).toHaveLength(2);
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

test('a docs slice shows its own steps, no Review among them, as they move', async () => {
  const card = mount([item(1, [], [sliceChange(1, 1)])]);
  const steps = (write: 'running' | 'succeeded') => [
    { name: 'plan', type: 'plan', status: 'succeeded' as const }, { name: 'write', type: 'build', status: write }, { name: 'merge', type: 'merge', status: 'pending' as const },
  ];
  await card.show({ milestones: [liveMilestone(1)], slices: [live(1, 1, { workflowSlug: 'docs', state: 'active', steps: steps('running') })] });
  expect(text()).toContain('Docs');
  expect(all('[data-step]').map((step) => `${step.textContent}:${step.dataset.status}`)).toEqual(['Plan:succeeded', 'Write:running', 'Merge:pending']);
  await card.show({ milestones: [liveMilestone(1)], slices: [live(1, 1, { workflowSlug: 'docs', state: 'active', steps: steps('succeeded') })] });
  expect(all('[data-step="write"]')[0]?.dataset.status).toBe('succeeded');
});

test('rows sort by milestone then slice position, and a long title is kept to one line with the whole of it on hover', async () => {
  const long = 'A very long slice title that would never fit on a phone screen at 360 pixels wide';
  const card = mount([item(1, [], [sliceChange(5, 10), sliceChange(4, 2), sliceChange(1, 10)])]);
  await card.show({
    milestones: [liveMilestone(10, { position: 2 }), liveMilestone(2, { position: 1 })],
    slices: [live(5, 10, { position: 2, title: long }), live(4, 2, { position: 7 }), live(1, 10, { position: 1 })],
  });
  expect(all('[data-slice]').map((row) => row.dataset.slice)).toEqual([sid(4), sid(1), sid(5)]);
  const title = all(`[data-slice="${sid(5)}"] [title]`)[0];
  expect(title?.getAttribute('title')).toBe(long);
  expect(title?.className).toMatch(/\btruncate\b/);
  expect(title?.className).toMatch(/\bmin-w-0\b/);

  // calm tokens: neutral frames, and every coloured badge a 12% tint, never a solid fill
  expect(all('[data-slot="card"], ul').every((frame) => !/\bborder-(primary|destructive|warning|success|info)\b/.test(frame.className))).toBe(true);
  const tinted = all('[data-slot="badge"]').filter((badge) => /\bbg-(primary|destructive|warning|success|info)/.test(badge.className));
  expect(tinted.length).toBeGreaterThan(3);
  expect(tinted.every((badge) => /\bbg-(primary|destructive|warning|success|info)\/12\b/.test(badge.className))).toBe(true);
});

test('rows read where each slice stands from its hold and retry: stopped, at gate, retrying, held, each with its own dot', async () => {
  const hold = (code: NonNullable<LiveSlice['hold']>['code']) => ({ hold: { code, reason: code, since: 0 } });
  const card = mount([item(1, [], [1, 2, 3, 4, 5].map((n) => sliceChange(n, 1)))]);
  await card.show({
    milestones: [liveMilestone(1)],
    slices: [
      live(1, 1, { state: 'active', ...hold('stopped') }),
      live(2, 1, { state: 'awaiting_gate' }), // an unheld gate reads as the gate hold
      live(3, 1, { state: 'active', nextRetryAt: 5 }),
      live(4, 1, { state: 'active', ...hold('quota') }),
      live(5, 1, { state: 'completed', ...hold('merge_failed') }), // merged wins over a stale hold
    ],
  });
  const row = (n: number) => document.querySelector<HTMLElement>(`[data-slice="${sid(n)}"]`);
  const badge = (n: number) => row(n)?.querySelector('[data-slot="badge"]:last-child')?.textContent;
  const dot = (n: number) => row(n)?.querySelector('span.rounded-full')?.className ?? '';
  expect([1, 2, 3, 4, 5].map(badge)).toEqual(['Stopped', 'At gate', 'Retrying', 'Waiting for quota', 'Merged']);
  expect([dot(1), dot(2), dot(3), dot(4), dot(5)].map((cls) => /bg-(muted-foreground|warning|success)/.exec(cls)?.[1])).toEqual([
    'muted-foreground', 'warning', 'muted-foreground', 'muted-foreground', 'success',
  ]);
  expect(text()).toContain('1 of 5 merged');
});
