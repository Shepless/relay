// @vitest-environment jsdom
import type { SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { LeadRail } from './LeadRail';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string } };

const MILESTONE = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';
const sliceId = (n: number) => `${n.toString(16)}b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f` as SliceId;
const held = (code: string, reason: string) => ({ hold: { code, reason, since: 0 } });
/** A slice as the `workRail` view carries it. */
const railSlice = (n: number, title: string, over: object = {}) => ({
  sliceId: sliceId(n), milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Rail', title, state: 'active', hold: null, nextRetryAt: null,
  currentStep: null, workflowSlug: 'feature', queuedSeq: null, updatedAt: 0, ...over,
});
const WORK = {
  active: [
    railSlice(1, 'Composer', { currentStep: 'build' }),
    railSlice(2, 'Retry one', { nextRetryAt: 5, currentStep: 'test' }),
    railSlice(3, 'Gated one', held('waiting_owner', 'Ready for review')),
    railSlice(4, 'Merge one', held('merge_failed', 'Main moved under it')),
    railSlice(5, 'Stopped one', held('stopped', 'Stopped by the owner')),
    railSlice(6, 'Quota one', held('quota', 'Out of quota until 3pm')),
  ],
  queued: [railSlice(7, 'Next up', { state: 'queued', queuedSeq: 1, workflowSlug: 'bugfix' }), railSlice(8, 'After that', { state: 'queued', queuedSeq: 2 })],
  recent: [
    railSlice(9, 'Shipped one', { state: 'released' }),
    railSlice(10, 'Merged one', { state: 'completed' }),
    railSlice(11, 'Merged two', { state: 'completed' }),
    railSlice(12, 'Merged three', { state: 'completed' }),
  ],
};

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

/** The rail on a fake wire, docked (`wide`) or slid open over a phone, with the work rail and one need sent. */
function renderRail(wide: boolean) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const opened: SliceId[] = [];
  const setSheet = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  const needs = [{ id: 'n1', sessionId: null, sliceId: sliceId(3), title: 'Approve the gate', at: 0 }];
  act(() => root.render(
    <TransportProvider socket={socket}>
      <LeadRail
        projectId="p1" rail={{ wide, open: true, toggle: () => undefined, setSheet }} needs={needs} leadChats={[]} chatsKnown runningAgents={[]} opened={null}
        onOpenChat={() => undefined} onLeaveChat={() => undefined} onOpenAgent={() => undefined} onOpenSlice={(id) => void opened.push(id)}
      />
    </TransportProvider>,
  ));
  const subId = sent.find((message) => message.view?.name === 'workRail')?.subId;
  act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: 1, view: { name: 'workRail', value: WORK } })));
  return { sent, opened, setSheet };
}

const rail = () => document.querySelector('aside[aria-label="Lead panel"], [role="dialog"]');
const section = (title: string) => rail()?.querySelector(`section[aria-label="${title}"]`);
const labels = (within: Element | null | undefined) => Array.from(within?.querySelectorAll('section') ?? []).map((each) => each.getAttribute('aria-label'));
const rows = (title: string) => Array.from(section(title)?.querySelectorAll('li > button') ?? []).map((row) => row.textContent);
const groupToggle = (title: string) => section(title)?.querySelector('button[aria-expanded]') as HTMLButtonElement;

test("the docked rail reads only the bounded work rail and shows Needs you, Live work (Queued, Running, Recents) and Agents, then Chats, with no Held", () => {
  const { sent, opened } = renderRail(true);
  expect(sent.filter((message) => message.type === 'view.sub').map((message) => message.view?.name)).toEqual(['workRail']);
  expect(rail()?.className).toContain('w-78');
  expect(labels(rail())).toEqual(['Needs you', 'Live work', 'Queued', 'Running', 'Recents', 'Agents', 'Chats']);

  // a slice a need already names shows once, as that need; held for the system or stopped, a slice is off the rail
  expect(rows('Needs you')).toEqual(['Approve the gate', 'Merge oneMerge failed']);
  expect(rail()?.textContent).not.toMatch(/Stopped one|Quota one/);

  expect(rows('Queued')).toEqual(['Next up#1', 'After that#2']);
  expect(section('Queued')?.querySelector('[data-slot="work-type-icon"]')?.getAttribute('aria-label')).toBe('Bug fix');
  // only the slice being built pulses, with its step; a retry waits calmly
  expect(rows('Running')).toEqual(['Composerbuild', 'Retry onetestRetrying']);
  expect(Array.from(rail()?.querySelectorAll('[data-tone="building"]') ?? []).map((dot) => dot.closest('li')?.textContent)).toEqual(['Composerbuild']);
  expect(rows('Recents')).toEqual(['Shipped oneReleased', 'Merged oneMerged', 'Merged twoMerged', 'Merged threeMerged']);

  act(() => (section('Recents')?.querySelector('li > button') as HTMLButtonElement).click());
  expect(opened).toEqual([sliceId(9)]);

  act(() => groupToggle('Queued').click());
  expect(groupToggle('Queued').getAttribute('aria-expanded')).toBe('false');
  expect(rows('Queued')).toEqual([]);
});

test('at phone width the rail is a slide-over of 40 px touch rows that closes as a slice opens', () => {
  const { opened, setSheet } = renderRail(false);
  expect(rail()?.getAttribute('role')).toBe('dialog');
  expect(rail()?.className).toContain('w-[85vw]');
  const row = section('Running')?.querySelector('li > button') as HTMLButtonElement;
  expect(row.className).toMatch(/(^| )min-h-10( |$)/);
  expect(row.className).toContain('min-w-0');
  act(() => row.click());
  expect(opened).toEqual([sliceId(1)]);
  expect(setSheet).toHaveBeenCalledWith(false);
});
