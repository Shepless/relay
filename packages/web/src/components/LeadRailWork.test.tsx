// @vitest-environment jsdom
import type { RpcOutput, SessionId, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { LeadRail } from './LeadRail';
import type { RunningAgent } from './lead-chat-state';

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
const RELEASE = { milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Rail', notes: '', notYet: false, notYetNote: null, steps: [], commitId: null, releasedAt: null, updatedAt: 0 };
const RELEASES = [
  { ...RELEASE, releaseId: 'r3', version: 'v3.14.0', state: 'awaiting_gate' },
  { ...RELEASE, releaseId: 'r2', version: 'v3.13.0', state: 'released', commitId: 'e325b03abc', releasedAt: 0 },
];
const AGENT: RunningAgent = { sessionId: '22222222-3333-4444-8555-666666666666' as SessionId, agent: 'Coder', title: 'Fix the parser', kind: 'worker', state: 'running', startedAt: 0, endedAt: null };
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
  playbooks: [],
};

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

/** A window as wide as `xl` (1280px) or not: only the rail's own `min-width: 1280px` query matches when wide. */
const screenWidth = (wide: boolean) =>
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: wide && query === '(min-width: 1280px)', media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));

type Fed = { readonly work: object; readonly releases: readonly object[]; readonly needs: RpcOutput<'chat.inbox'>['needs']; readonly agents: readonly RunningAgent[] };
const BUSY: Fed = { work: WORK, releases: RELEASES, needs: [{ id: 'n1', sessionId: null, sliceId: sliceId(3), title: 'Approve the gate', at: 0 }], agents: [AGENT] };

/** The docked rail on a fake wire, with the work rail and releases views sent. */
function renderRail(fed: Fed = BUSY, wide = true) {
  screenWidth(wide);
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const opened: SliceId[] = [];
  const agents: string[] = [];
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <LeadRail
        projectId="p1" needs={fed.needs} leadChats={[]} runningAgents={fed.agents}
        onOpenChat={() => undefined} onOpenAgent={(agent) => void agents.push(agent.title)} onOpenSlice={(id) => void opened.push(id)}
      />
    </TransportProvider>,
  ));
  const patch = (name: string, value: object) => {
    const subId = sent.find((message) => message.view?.name === name)?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: 1, view: { name, value } })));
  };
  patch('workRail', fed.work);
  patch('releases', { releases: fed.releases });
  return { sent, opened, agents };
}

const rail = () => document.querySelector('aside[aria-label="Lead panel"]');
const section = (title: string) => rail()?.querySelector(`section[aria-label="${title}"]`);
const labels = () => Array.from(rail()?.querySelectorAll('section') ?? []).map((each) => each.getAttribute('aria-label'));
const rows = (title: string) => Array.from(section(title)?.querySelectorAll('li > button, li > [data-slot="collapsible"] > button') ?? []);
const texts = (title: string) => rows(title).map((row) => row.textContent);
const tabs = () => Array.from(rail()?.querySelectorAll('[role="tab"]') ?? []) as HTMLButtonElement[];
const link = (label: string) => Array.from(rail()?.querySelectorAll<HTMLElement>('[data-slot="button"]') ?? []).find((each) => each.textContent === label)!;

test('below xl the rail mounts nothing and opens no view subscription; from xl up it docks and subscribes', () => {
  const narrow = renderRail(BUSY, false);
  expect(rail()).toBeNull();
  expect(narrow.sent.filter((message) => message.type === 'view.sub')).toEqual([]);
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  renderRail(BUSY, true);
  expect(rail()).not.toBeNull();
});

test('the docked rail is all work: Live holds Needs you (amber rule), Active slices and agents and Queued; no chats, no Held', () => {
  const { sent } = renderRail();
  expect(sent.filter((message) => message.type === 'view.sub').map((message) => message.view?.name)).toEqual(['workRail', 'releases']);
  expect(rail()?.className).toContain('w-78');
  expect(tabs().map((tab) => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([['Live8', 'true'], ['Recent5', 'false']]);
  expect(labels()).toEqual(['Needs you', 'Active', 'Queued']);

  // a release at its gate, then the need, then an owner-held slice no need names; held for the system or stopped, a slice is off the rail
  expect(section('Needs you')?.querySelector('ul')?.className).toContain('border-warning');
  expect(texts('Needs you')).toEqual(['Approve release v3.14.0Gate', 'Approve the gateWaiting', 'Merge oneMerge failed']);
  expect(rows('Needs you').map((row) => row.querySelector('[role="img"]')?.getAttribute('aria-label'))).toEqual(['Release gate', 'Waiting on you', 'Waiting on you']);
  expect(rail()?.textContent).not.toMatch(/Stopped one|Quota one/);

  // the slices in flight cue their step (a retry waits calmly; only a build pulses), then the agents their run time
  expect(texts('Active')).toEqual(['Composerbuild', 'Retry onetest', expect.stringMatching(/^Fix the parser\d+[smhd]$/)]);
  expect(rows('Active').map((row) => row.querySelector('[data-slot="status-dot"]')?.getAttribute('data-tone'))).toEqual(['building', 'retrying', 'building']);
  expect(rows('Active')[0]?.querySelector('[data-slot="work-type-icon"]')?.className).toContain('size-6');
  expect(rows('Active')[2]?.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Agent run');
  expect(texts('Queued')).toEqual(['Next up#1', 'After that#2']);
  expect(section('Queued')?.querySelector('[data-slot="work-type-icon"]')?.getAttribute('aria-label')).toBe('Bug fix');
});

test('a Needs you or Active row unfolds in place to its full title, facts and links, and folds again', () => {
  const { opened, agents } = renderRail();
  const composer = () => rows('Active')[0] as HTMLButtonElement;
  expect(composer().getAttribute('aria-expanded')).toBe('false');
  expect(composer().querySelector('span.truncate')?.className).toContain('group-data-[state=open]:whitespace-normal');
  act(() => composer().click());
  expect(composer().getAttribute('aria-expanded')).toBe('true');
  const drawer = () => section('Active')?.querySelector('[data-slot="collapsible-content"]');
  expect(Array.from(drawer()?.querySelectorAll('dt') ?? []).map((term) => term.textContent)).toEqual(['Slice', 'Step', 'Status', 'Updated']);
  expect(drawer()?.querySelector('dd')?.textContent).toBe('M6 · Rail');
  act(() => link('Open slice').click());
  expect(opened).toEqual([sliceId(1)]);
  act(() => composer().click());
  expect(drawer()).toBeNull();

  act(() => (rows('Active')[2] as HTMLButtonElement).click());
  act(() => link('View transcript').click());
  expect(agents).toEqual(['Fix the parser']);

  act(() => (rows('Needs you')[0] as HTMLButtonElement).click());
  expect(link('Review').getAttribute('href')).toBe('#/p/p1/releases');
});

test('Recent lists the finished slices with a calm dot and age (no status pills) and the shipped releases, which unfold', () => {
  const { opened } = renderRail();
  act(() => tabs()[1]!.click());
  expect(tabs()[1]?.getAttribute('aria-selected')).toBe('true');
  expect(labels()).toEqual(['Recent']);
  expect(texts('Recent').map((text) => text?.replace(/\d+[smhd]$/, ''))).toEqual(['Shipped one', 'Merged one', 'Merged two', 'Merged three', 'v3.13.0 · Rail']);
  expect(section('Recent')?.textContent).not.toMatch(/Released|Merged$/);
  expect(link('Open Work').getAttribute('href')).toBe('#/p/p1/work');
  act(() => (rows('Recent')[0] as HTMLButtonElement).click());
  expect(opened).toEqual([sliceId(9)]);
  act(() => (rows('Recent')[4] as HTMLButtonElement).click());
  expect(section('Recent')?.querySelector('[data-slot="collapsible-content"] .font-mono')?.textContent).toBe('e325b03');
});

test('with nothing live the rail says one calm "All quiet" with a way to Work, never a run of empty sections', () => {
  renderRail({ work: { active: [], queued: [], recent: [], playbooks: [] }, releases: [], needs: [], agents: [] });
  expect(labels()).toEqual([]);
  expect(rail()?.querySelector('[role="tabpanel"]')?.textContent).toBe('All quietOpen Work');
  const cta = link('Open Work');
  expect(cta.tagName).toBe('A');
  expect(cta.getAttribute('href')).toBe('#/p/p1/work');
  expect(cta.className).toContain('border-foreground/15');
  expect(cta.className).toMatch(/(^| )h-7( |$)/);
  expect(cta.className).not.toContain('underline-offset-4');
});
