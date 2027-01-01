// @vitest-environment jsdom
import { openWire, renderOnWire, unmountPages } from '../transport/fake-wire';
import { encodeSurfaceDetails, type MilestoneId, type SliceId } from '@relay-v3/contract';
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
afterEach(() => { act(() => roots.splice(0).forEach((root) => root.unmount())); unmountPages(); });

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
  expect(text()).toContain('19 of 20 complete');
  await card.show(scope(20));
  expect(text()).toContain('20 of 20 complete');
  expect(document.body.firstElementChild?.firstElementChild).toBe(frame); // the same card, changed in place
  expect(card.subs()).toHaveLength(1);
  // slice 20 gone from the view since: shown removed
  await card.show({ ...scope(20), slices: scope(20).slices.slice(0, 19) });
  await act(async () => all('[data-milestone] button')[0]?.click());
  await click(/^Show all 20$/);
  const marks = (n: number) => document.querySelector(`[data-slice="${sid(n)}"] [aria-label]`)?.textContent;
  expect([marks(1), marks(2), marks(20)]).toEqual(['~', '+', '−']);
  expect(text()).toContain('19 of 19 complete');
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
test('a read-only card follows its slice through the slot queue but offers no decision', async () => {
  const card = (readOnly: boolean) => renderOnWire(
    <LiveRoadmapCard readOnly={readOnly} projectId="p1" items={[item(1, [], [sliceChange(1, 1)])]} onOpenSlice={() => undefined} onOpenRoadmap={() => undefined} />,
  );
  const running = live(1, 1, { state: 'active', currentStep: 'test', steps: [{ name: 'test', type: 'command', status: 'running' }] });
  const rail = (waitingFor: 'test_slot' | 'agent_slot' | null) => ({
    active: [{
      sliceId: sid(1), milestoneId: mid(1), milestoneCode: 'M1', milestoneTitle: 'Milestone 1', title: 'Slice 1', state: 'active', hold: null, nextRetryAt: null,
      currentStep: 'test', stepNames: ['test'], workflowSlug: 'feature', queuedSeq: null, updatedAt: 0, waitingFor,
    }],
    queued: [], playbooks: [], gates: [],
  });
  const shown = () => [document.querySelector('[data-slot="card-head"]')?.textContent, document.querySelector('[aria-label^="Test · "]')?.getAttribute('aria-label')];
  const archived = card(true);
  await archived.show('roadmapScope', { milestones: [], slices: [running] });
  for (const [slot, label] of [['test_slot', 'Waiting for test slot'], ['agent_slot', 'Waiting for build slot'], [null, 'Running']] as const) {
    await archived.show('workRail', rail(slot));
    expect(shown()).toEqual([expect.stringContaining(label), `Test · ${label}`]);
  }

  const undecided = { milestones: [], slices: [{ ...running, hold: { code: 'needs_decision', reason: encodeSurfaceDetails('Review keeps failing', 'Private log', ['Failed line']), since: 1 } }] };
  await archived.show('roadmapScope', undecided);
  expect(text()).toContain('Review keeps failing');
  expect(text()).not.toMatch(/Private log|Failed line/);
  expect(all('button').map((each) => each.textContent)).toEqual(['Open slice']);
  unmountPages();
  const active = card(false);
  await active.show('roadmapScope', undecided);
  expect(all('button').map(each => each.textContent)).toEqual(['Reply & continue', 'Approve as-is', 'Open slice']);
  const hold = { code: 'escalation_exhausted', reason: 'Repair budget exhausted', since: 2 };
  await active.show('roadmapScope', { milestones: [], slices: [{ ...running, hold }] });
  await active.show('slice', {
    sliceId: sid(1), state: 'active', hold, nextRetryAt: null, workflowSlug: 'feature', currentStep: 'test',
    holdDetail: { code: hold.code, stepName: 'test', attempts: 3, lastError: 'Review failed', findings: ['Missing validation'] },
    steps: [], checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false,
  });
  expect(text()).toContain('Missing validation');
  expect(text()).not.toContain(hold.reason);
  expect(all('button').map(each => each.textContent)).toEqual(['Technical details', 'Ask Lead to fix', 'Open slice']);
});

test('a merging card says its live merge phase and "Project checks off"; sign-off opens the slice without approving', async () => {
  const opened: SliceId[] = [];
  const card = renderOnWire(<LiveRoadmapCard projectId="p1" items={[item(1, [], [sliceChange(1, 1)])]} onOpenSlice={id => opened.push(id)} onOpenRoadmap={() => undefined} />);
  const built = { name: 'build', type: 'agent', status: 'succeeded' } as const;
  const steps = [built, { name: 'merge', type: 'merge', status: 'running' } as const];
  await card.show('roadmapScope', { milestones: [], slices: [live(1, 1, { state: 'active', currentStep: 'merge', steps })] });
  const rail = (progress: Partial<ViewValue<'workRail'>['active'][number]>) => card.show('workRail', {
    active: [{
      sliceId: sid(1), milestoneId: mid(1), milestoneCode: 'M1', milestoneTitle: 'Milestone 1', title: 'Slice 1', state: 'active', hold: null, nextRetryAt: null,
      currentStep: 'merge', stepNames: ['build', 'merge'], stepTypes: { build: 'agent', merge: 'merge' }, workflowSlug: 'feature', queuedSeq: null, updatedAt: 0,
      ...progress,
    }],
    queued: [], playbooks: [], gates: [],
  });
  const head = () => document.querySelector('[data-slot="card-head"]')?.textContent;
  const mergeLabel = () => all('[aria-label]').map(each => each.getAttribute('aria-label')).find(label => /^(Check & deliver|Deliver) ·/.test(label ?? ''));
  await rail({ mergeActivity: { phase: 'batch_checking', count: 3 } });
  expect(head()).toContain('Batch-checking 3 slices');
  expect(mergeLabel()).toBe('Check & deliver · Batch-checking 3 slices');
  expect(text()).not.toContain('Project checks off');

  await rail({ checksOff: true, mergeActivity: { phase: 'rebasing' } });
  expect(text()).toContain('Project checks off');
  expect(mergeLabel()).toBe('Deliver · Rebasing · Guardrails still apply');

  const failed = async (reason: string, checksOff: boolean) => {
    const hold = { code: 'merge_failed', reason, since: 1 } as const;
    await rail({ hold, ...(checksOff ? { checksOff: true } : {}), stepOutcomes: { merge: 'failed' } });
    await card.show('roadmapScope', { milestones: [], slices: [live(1, 1, {
      state: 'active', currentStep: 'merge', hold, steps: [built, { name: 'merge', type: 'merge', status: 'failed' }],
    })] });
  };
  await failed('The build fails a guardrail. Fix it on the slice’s branch, then retry the merge.', true);
  expect(mergeLabel()).toMatch(/^Deliver · Failed · The build fails a guardrail/);
  await failed('The build fails the project’s checks. Fix it on the slice’s branch, then retry the merge.', false);
  expect(mergeLabel()).toMatch(/^Check & deliver · Failed · The build fails the project’s checks/);

  // The engine records the paused merge as a failed attempt; the card still paints it as waiting on the owner.
  const hold = { code: 'owner_requested', reason: 'Confirm these checks before merging: Empty state copy', since: 1 } as const;
  await card.show('roadmapScope', { milestones: [], slices: [live(1, 1, { state: 'active', currentStep: 'merge', hold, steps: [built, { name: 'merge', type: 'merge', status: 'failed' }] })] });
  await card.show('workRail', { active: [], queued: [], playbooks: [], gates: [] });
  expect(head()).toContain('Needs your sign-off');
  expect(all('[aria-label]').map((each) => each.getAttribute('aria-label')).filter((label) => label?.startsWith('Check & deliver')))
    .toEqual(['Check & deliver · Needs your sign-off']);
  expect(all('button').map(button => button.textContent)).not.toContain('Approve checks');
  await click(/^Open slice$/);
  expect(opened).toEqual([sid(1)]);
  expect(card.calls('pipeline.resolve')).toEqual([]);
});
