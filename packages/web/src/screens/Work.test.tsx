// @vitest-environment jsdom
import type { HoldCode, MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { workHref } from '../layouts/nav';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { Work } from './Work';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // jsdom has no layout: React Flow and Radix only need these to exist.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} } as unknown as typeof DOMMatrixReadOnly;
});

type Sent = { readonly callId?: number; readonly subId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
type Plan = RpcOutput<'roadmap.get'>;
type Slice = Plan['milestones'][number]['slices'][number];

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sid = (n: number) => id(n) as SliceId;
const [MERGED, READY, BLOCKED, RUNNING, QUEUED, GATE, LATER, DECIDE, STOPPED, QUOTA, RETRY] = [sid(1), sid(2), sid(3), sid(4), sid(5), sid(6), sid(7), sid(8), sid(9), sid(10), sid(11)];
const [M1, M2] = [id(101), id(102)] as [MilestoneId, MilestoneId];
const HOUR = 3_600_000;

const slice = (sliceId: SliceId, title: string, over: Partial<Slice> = {}): Slice => ({
  sliceId, title, state: 'planned', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [], ...over,
});
const hold = (code: HoldCode) => ({ hold: { code, reason: code, since: 1 } });
const PLAN: Plan = {
  milestones: [
    {
      milestoneId: M1, code: 'M6', title: 'Work screen', purpose: 'Board and roadmap.', status: 'active',
      slices: [
        slice(MERGED, 'Contract', { state: 'completed', updatedAt: Date.now() - 2 * HOUR }),
        slice(READY, 'Screen', { deps: [MERGED], outcome: 'The screen shows the plan.', tasks: { done: 1, total: 3 } }),
        slice(BLOCKED, 'Docs', { deps: [RUNNING], workflowSlug: 'docs' }),
        slice(RUNNING, 'Engine', { state: 'active', currentStep: 'build', checks: { met: 2, total: 4 }, tasks: { done: 3, total: 3 } }),
        slice(QUEUED, 'Tests', { state: 'queued', workflowSlug: 'bugfix' }),
        slice(GATE, 'Gate card', { state: 'active', ...hold('waiting_owner') }),
        slice(DECIDE, 'Pick a path', { state: 'active', currentStep: 'plan', ...hold('needs_decision') }),
        slice(STOPPED, 'Halted', { state: 'active', currentStep: 'review', ...hold('stopped') }),
        slice(QUOTA, 'Out of quota', { state: 'active', ...hold('quota') }),
        slice(RETRY, 'Flaky', { state: 'active', currentStep: 'test', nextRetryAt: Date.now() + HOUR }),
      ],
    },
    { milestoneId: M2, code: 'M7', title: 'Cutover', purpose: '', status: 'scoped', slices: [slice(LATER, 'Migrate', { deps: [READY] })] },
  ],
};

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  window.location.hash = '';
  delete (Element.prototype as Partial<Element>).scrollIntoView;
  vi.unstubAllGlobals();
});

/** Follows a link the way the browser does: the hash changes, then `hashchange` fires. */
const go = (hash: string) => act(() => void ((window.location.hash = hash), window.dispatchEvent(new HashChangeEvent('hashchange'))));

/** Work for project p1 on a fake wire: `show` pushes a view, `fail` refuses the latest call of a name. */
async function render(hash = '#/p/p1/work') {
  window.history.replaceState(null, '', hash);
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Work projectId="p1" /></TooltipProvider></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  let rev = 0;
  const screen = {
    calls: (name: string) => named(name).map((message) => message.call?.input),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    show: (name: string, value: object) =>
      say({ type: 'view.patch', subId: sent.filter((message) => message.view?.name === name).at(-1)?.subId, rev: (rev += 1), view: { name, value } }),
  };
  await screen.show('plan', PLAN);
  // a phone header has no main tests, so no `baseline` view to answer
  if (sent.some((message) => message.view?.name === 'baseline')) await screen.show('baseline', { standing: 'passing', checkedAt: Date.now() - 2 * HOUR });
  return screen;
}

const button = (text: string, within: ParentNode = document) => {
  const found = Array.from(within.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (element: HTMLElement) => act(() => element.click());
const lane = (label: string) => document.querySelector(`section[aria-label="${label}"]`);
const card = (sliceId: SliceId) => document.querySelector<HTMLElement>(`[data-slice="${sliceId}"]`) as HTMLElement;
/** A card's line under its title: work type, place, its status only where the lane does not say it, and its cue. */
const footOf = (sliceId: SliceId) => card(sliceId).querySelector(':scope > span:last-child')?.textContent ?? '';
const titlesIn = (label: string) => Array.from(lane(label)?.querySelectorAll('[data-slice] > span:first-child') ?? []).map((each) => each.textContent);
const dialog = () => document.querySelector('[role="dialog"]');
const press = (element: Element, key: string) => act(() => void element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
/** Types into a React-controlled input as the browser does: the native value, then `input`. */
const type = (input: HTMLInputElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const byLabel = <E extends Element = HTMLElement>(label: string) => document.querySelector<E & HTMLElement>(`[aria-label="${label}"]`) as E & HTMLElement;
/** The Archive item of a milestone's `⋯` menu, opened from the keyboard as Radix allows in jsdom. */
const archiveItem = (milestone: string) => {
  press(byLabel(`${milestone} actions`), 'Enter');
  return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((each) => each.textContent?.includes('Archive milestone')) as HTMLElement;
};
const rowTitles = () => Array.from(document.querySelectorAll('[data-slice]')).map((each) => each.getAttribute('data-slice'));
const DETAIL = { hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: null, steps: [], checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false };

test('Roadmap is the first and default tab, and main tests show as a quiet dot, a failing popover that runs them again, or nothing; never as "Baseline"', async () => {
  const screen = await render();
  const tabs = document.querySelector('[role="radiogroup"][aria-label="Work view"]') as HTMLElement;
  expect(Array.from(tabs.children).map((each) => [each.textContent, each.getAttribute('aria-checked')])).toEqual([['Roadmap', 'true'], ['Board', 'false']]);
  expect(document.querySelector('nav[aria-label="Milestones"]')).not.toBeNull();
  expect(document.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('Main passing · checked 2h ago');

  await screen.show('baseline', { standing: 'failing', checkedAt: Date.now() - 2 * HOUR });
  expect(document.querySelector('[role="status"]')).toBeNull();
  await click(button('Tests failing on main'));
  expect(document.body.textContent).toContain('failed when checked 2h ago');
  // Run again runs the check on main, held while it runs, and says inline why it could not
  expect(button('Run again').className).toContain('cursor-pointer');
  await click(button('Run again'));
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'run' }]);
  expect(button('Running…').disabled).toBe(true);
  await screen.fail('pipeline.tests', 'The project has no check command');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('The project has no check command');
  expect(button('Run again').disabled).toBe(false);

  await screen.show('baseline', { standing: 'unknown', checkedAt: null });
  expect(document.body.textContent).not.toContain('Tests failing on main');
  expect(document.querySelector('[role="status"]')).toBeNull();
  expect(document.body.textContent).not.toMatch(/baseline/i);
});

test('the tab lives in the URL: Board pushes ?tab=board, a reload and Back or Forward land on the same view, and Roadmap returns to the clean link', async () => {
  const selected = () => document.querySelector('[role="radiogroup"][aria-label="Work view"] [aria-checked="true"]')?.textContent;
  await render();
  const entries = window.history.length;
  await click(button('Board'));
  expect(window.location.hash).toBe('#/p/p1/work?tab=board');
  expect(window.history.length).toBe(entries + 1);
  expect(selected()).toBe('Board');

  go('#/p/p1/work'); // Back
  expect(selected()).toBe('Roadmap');
  go('#/p/p1/work?tab=board'); // Forward
  expect(selected()).toBe('Board');

  await click(button('Roadmap'));
  expect(window.location.hash).toBe('#/p/p1/work');
  expect(selected()).toBe('Roadmap');

  // a reload mounts on the linked tab
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  await render('#/p/p1/work?tab=board');
  expect(selected()).toBe('Board');
});

test('the Board lanes slices by status from Needs you through In progress to Done, Held only while something is, each card saying what its lane does not', async () => {
  const screen = await render();
  await click(button('Board'));
  expect(Array.from(document.querySelectorAll('section[aria-label]')).map((each) => each.getAttribute('aria-label'))).toEqual(['Needs you', 'In progress', 'Held', 'Queued', 'Planned', 'Done']);
  expect(titlesIn('Needs you')).toEqual(['Gate card', 'Pick a path']);
  expect(titlesIn('Planned')).toEqual(['Screen', 'Docs', 'Migrate']);
  expect(titlesIn('Queued')).toEqual(['Tests']);
  // a stopped or system-held slice is never Running, though its state is still active
  expect(titlesIn('In progress')).toEqual(['Engine', 'Flaky']);
  expect(titlesIn('Held')).toEqual(['Halted', 'Out of quota']);
  expect(titlesIn('Done')).toEqual(['Contract']);
  // a hold names itself, not the step it stopped on; Retrying is said in the In progress lane; Ready matches what Build ready queues
  expect([GATE, DECIDE, STOPPED, QUOTA, RETRY, RUNNING, READY, BLOCKED, QUEUED, MERGED].map(footOf)).toEqual([
    'FeatureM6 · 06At gate', 'FeatureM6 · 07Needs decision', 'FeatureM6 · 08Stoppedat review', 'FeatureM6 · 09Waiting for quota', 'FeatureM6 · 10Retryingtest',
    'FeatureM6 · 04build', 'FeatureM6 · 02Ready', 'DocsM6 · 03Waits on 04', 'Bug fixM6 · 05#1 in queue', 'FeatureM6 · 012h ago',
  ]);
  expect(card(QUEUED).textContent).toContain('Bug fix');
  expect(card(QUEUED).textContent).toContain('M6 · 05');
  expect(card(QUEUED).className).toContain('cursor-pointer');

  await click(button('Build ready · 1'));
  expect(screen.calls('pipeline.build')).toEqual([{ target: 'ready' }]);

  await click(card(GATE));
  await screen.show('slice', { ...DETAIL, sliceId: GATE, state: 'active', ...hold('waiting_owner') });
  await click(button('Approve', dialog() as HTMLElement));
  expect(screen.calls('pipeline.resolve')).toEqual([{ of: 'gate', sliceId: GATE, approve: true }]);

  // the Queued lane follows the queue's own places, not update times; slices without a place go first (as the coordinator starts them), oldest update first
  const [FIRST, SECOND, OLD, OLDER] = [sid(21), sid(22), sid(23), sid(24)];
  await screen.show('plan', { milestones: [{ ...PLAN.milestones[0], slices: [
    slice(OLD, 'Old', { state: 'queued', updatedAt: 20, queuedSeq: null }),
    slice(SECOND, 'Second', { state: 'queued', updatedAt: 2, queuedSeq: 8 }),
    slice(FIRST, 'First', { state: 'queued', updatedAt: 3, queuedSeq: 7 }),
    slice(OLDER, 'Older', { state: 'queued', updatedAt: 10, queuedSeq: null }),
  ] }] });
  expect(titlesIn('Queued')).toEqual(['Older', 'Old', 'First', 'Second']);
  expect(footOf(OLDER)).toBe('FeatureM6 · 04#1 in queue');

  await screen.show('plan', { milestones: [{ ...PLAN.milestones[1], slices: [] }] });
  expect(lane('Needs you')).toBeNull();
  expect(lane('Held')).toBeNull();
  expect(lane('Queued')?.textContent).toContain('Nothing queued');
});

test('the Roadmap rail picks a milestone whose two-line rows carry both badges, act in place and open slices', async () => {
  const screen = await render();
  const nav = document.querySelector('nav[aria-label="Milestones"]') as HTMLElement;
  expect(nav.querySelector('[aria-current="true"]')?.textContent).toContain('1/10 merged');
  expect(document.querySelector('section h2')?.textContent).toBe('Work screen');
  // plain `#/p/p1/work` highlights nothing and offers nothing to clear
  expect(document.querySelector('[data-highlighted]')).toBeNull();
  expect(document.body.textContent).not.toContain('Clear highlight');

  // first line: badges for work type and state; second: what it waits on, else its outcome, and its counts
  expect(card(READY).textContent).toContain('FeaturePlanned');
  expect(card(READY).textContent).toContain('The screen shows the plan.');
  expect(card(READY).textContent).toContain('1/3 tasks');
  expect(card(RUNNING).textContent).toContain('2/4 checks · 3/3 tasks');
  expect(card(DECIDE).textContent).toContain('FeatureNeeds decision');
  expect(card(STOPPED).textContent).toContain('FeatureStoppedRetryat review');
  // a held slice is retried in place, never stopped: nothing of it is running
  await click(button('Retry', card(QUOTA)));
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: QUOTA }]);
  expect(card(READY).getAttribute('role')).toBe('button');
  expect(card(READY).className).toContain('cursor-pointer');

  // a hover action acts on the row's slice without opening it
  await click(button('Build', card(READY)));
  await click(button('Stop', card(RUNNING)));
  expect(screen.calls('pipeline.build')).toEqual([{ target: 'slice', sliceId: READY }]);
  expect(screen.calls('pipeline.stop')).toEqual([{ target: 'slice', sliceId: RUNNING }]);
  expect(dialog()).toBeNull();

  // a Waits-on pill opens the slice it names
  expect(card(BLOCKED).textContent).toContain('Waits on04');
  await click(button('04', card(BLOCKED)));
  await screen.show('slice', { ...DETAIL, sliceId: RUNNING, state: 'active' });
  expect(dialog()?.querySelector('header span.tabular-nums')?.textContent).toBe('M6 › 04');
  await click(dialog()?.querySelector('button[aria-label="Close"]') as HTMLElement); // the inspector's Close is an icon button

  // a milestone's Build ready queues every planned slice in it, a later wave too (Docs waits on Engine)
  await click(button('Build ready · 2'));
  expect(screen.calls('pipeline.build').at(-1)).toEqual({ target: 'ready', milestoneId: M1 });
  await click(Array.from(nav.querySelectorAll('button')).find((each) => each.textContent?.includes('Cutover')) as HTMLButtonElement);
  expect(document.querySelector('section h2')?.textContent).toBe('Cutover');
  expect(card(LATER).textContent).toContain('Waits onM6 · 02'); // another milestone's slice is named with it
  expect(button('Build ready · 1')).not.toBeNull(); // queued behind the slice it waits on, as the engine does

  await click(button('Graph'));
  expect(document.querySelector('[aria-label="Cutover dependency graph"]')).not.toBeNull();
  await click(button('List'));
  act(() => card(LATER).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(dialog()).not.toBeNull();
});

test('a Lead Chat link opens the Roadmap on its milestone, highlights exactly its slices and milestones, and Clear highlight drops them', async () => {
  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
  await render();
  await click(button('Board'));
  const HIGHLIGHT = 'border-primary/50 bg-primary/8 ring-1 ring-primary/30';
  const highlighted = () => Array.from(document.querySelectorAll('[data-highlighted]')).map((each) => each.getAttribute('data-slice') ?? each.textContent?.slice(0, 2));
  const railItem = (code: string) => Array.from(document.querySelectorAll('nav[aria-label="Milestones"] button')).find((each) => each.textContent?.startsWith(code)) as HTMLElement;

  // two slices of M1 and M1 itself: only those, the other five slices and M2 stay plain
  go(workHref({ sliceIds: [READY, RUNNING], milestoneIds: [M1] }, 'p1'));
  const tabs = document.querySelector('[role="radiogroup"][aria-label="Work view"]') as HTMLElement;
  expect(tabs.querySelector('[aria-checked="true"]')?.textContent).toBe('Roadmap');
  expect(document.querySelector('section h2')?.textContent).toBe('Work screen');
  expect(highlighted()).toEqual(['M6', READY, RUNNING]);
  expect(railItem('M6').className).toContain(HIGHLIGHT);
  expect(railItem('M7').className).not.toContain('ring-primary/30');
  expect(card(READY).className).toContain(HIGHLIGHT);
  expect([MERGED, BLOCKED, QUEUED, GATE, DECIDE].map((each) => card(each).className.includes('ring-primary/30'))).toEqual([false, false, false, false, false]);
  expect(scrolled).toEqual([card(READY)]);

  // a later link moves to its own milestone; M1 is no longer highlighted
  go(workHref({ sliceIds: [LATER], milestoneIds: [M2] }, 'p1'));
  expect(document.querySelector('section h2')?.textContent).toBe('Cutover');
  expect(highlighted()).toEqual(['M7', LATER]);
  expect(railItem('M6').className).not.toContain('ring-primary/30');

  const entries = window.history.length;
  await click(button('Clear highlight'));
  expect(window.location.hash).toBe('#/p/p1/work');
  expect(window.history.length).toBe(entries);
  expect(highlighted()).toEqual([]);
  expect(card(LATER).className).not.toContain('ring-primary/30');
  expect(document.body.textContent).not.toContain('Clear highlight');
  expect(document.querySelector('section h2')?.textContent).toBe('Cutover');
});

test('a milestone archives from its menu: refused with the reason while work is in flight, confirmed while planned work remains, at once otherwise, each with Undo', async () => {
  const screen = await render();
  const busy = archiveItem('M6 · Work screen');
  expect(busy.getAttribute('aria-disabled')).toBe('true');
  expect(busy.textContent).toContain('7 slices are in flight; finish or stop them first');
  press(busy, 'Escape');

  await click(Array.from(document.querySelectorAll<HTMLButtonElement>('nav[aria-label="Milestones"] button')).find((each) => each.textContent?.includes('Cutover')) as HTMLButtonElement);
  await click(archiveItem('M7 · Cutover'));
  expect(dialog()?.textContent).toContain('1 planned slice has not been built');
  expect(screen.calls('roadmap.archiveMilestone')).toEqual([]);
  await click(button('Archive', dialog() as HTMLElement));
  expect(screen.calls('roadmap.archiveMilestone')).toEqual([{ milestoneId: M2, archived: true }]);
  await screen.answer('roadmap.archiveMilestone', { ok: true });
  expect(document.querySelector('[role="status"]:not([aria-label])')?.textContent).toContain('Archived M7 · Cutover');
  await click(button('Undo'));
  expect(button('Undo').disabled).toBe(true);
  await click(button('Undo')); // ignored while in flight
  expect(screen.calls('roadmap.archiveMilestone')).toHaveLength(2);
  expect(screen.calls('roadmap.archiveMilestone').at(-1)).toEqual({ milestoneId: M2, archived: false });
  await screen.fail('roadmap.archiveMilestone', 'A release of it is open');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('A release of it is open');

  // nothing planned nor in flight: archived at once, no confirmation
  await screen.show('plan', { milestones: [PLAN.milestones[0], { ...PLAN.milestones[1], slices: [slice(LATER, 'Migrate', { state: 'completed' })] }] });
  await click(archiveItem('M7 · Cutover'));
  expect(dialog()).toBeNull();
  expect(screen.calls('roadmap.archiveMilestone').at(-1)).toEqual({ milestoneId: M2, archived: true });
});

test('the Archived scope reads archived milestones on demand, each with Unarchive, and reads them again after one comes back', async () => {
  const screen = await render();
  expect(byLabel('2 milestones')).not.toBeNull();
  expect(screen.calls('roadmap.get')).toEqual([]);
  await type(byLabel<HTMLInputElement>('Search slices'), 'eng');
  expect(byLabel('Active filters')).not.toBeNull();
  await click(button('Archived'));
  expect(screen.calls('roadmap.get')).toEqual([{ archived: 'only' }]);
  expect(document.querySelector('[aria-label="Search slices"]')).toBeNull();
  expect(document.querySelector('[aria-label="Active filters"]')).toBeNull();
  expect(document.body.textContent).toContain('Loading archived milestones…');
  await screen.answer('roadmap.get', { milestones: [{ ...PLAN.milestones[1], archivedAt: Date.now() - 2 * HOUR }] });
  const list = byLabel('Archived milestones');
  expect(list.textContent).toContain('Cutover');
  expect(list.textContent).toContain('Archived 2h ago');
  expect(byLabel('1 milestone')).not.toBeNull();
  expect(document.querySelector('nav[aria-label="Milestones"]')).toBeNull();

  await click(button('Unarchive', list));
  expect(button('Unarchive', list).disabled).toBe(true);
  await click(button('Unarchive', list)); // ignored while in flight
  expect(screen.calls('roadmap.archiveMilestone')).toEqual([{ milestoneId: M2, archived: false }]);
  await screen.answer('roadmap.archiveMilestone', { ok: true });
  expect(screen.calls('roadmap.get')).toHaveLength(2);

  await click(button('Active'));
  expect(document.querySelector('nav[aria-label="Milestones"]')).not.toBeNull();
});

test('search and status filters narrow the Roadmap rows and the Board, show as removable chips, and clear from an empty view', async () => {
  await render();
  await type(byLabel<HTMLInputElement>('Search slices'), 'eng');
  expect(rowTitles()).toEqual([RUNNING]);
  expect(byLabel('Active filters').textContent).toContain('“eng”');

  // a status group from the select: Engine is In progress, so Done leaves nothing
  press(byLabel('Status'), 'Enter');
  press(Array.from(document.querySelectorAll('[role="option"]')).find((each) => each.textContent === 'Done') as Element, 'Enter');
  expect(rowTitles()).toEqual([]);
  expect(document.body.textContent).toContain('No slices here match your filters.');
  await click(byLabel('Remove Done'));
  expect(rowTitles()).toEqual([RUNNING]);

  await click(button('Board'));
  expect(titlesIn('In progress')).toEqual(['Engine']);
  expect(lane('Queued')?.textContent).toContain('Nothing queued that matches your filters');
  await click(button('Clear filters', lane('Queued') as HTMLElement));
  expect(titlesIn('Queued')).toEqual(['Tests']);
  expect(document.querySelector('[aria-label="Active filters"]')).toBeNull();
});

test('at 390px the header is the tabs and one Filter button, and the Roadmap is a sticky Milestone Switcher over spacious rows with done slices folded', async () => {
  window.matchMedia = ((query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  try {
    const screen = await render();
    expect(document.querySelector('[role="status"]')).toBeNull(); // main tests are not in the phone header
    expect(document.querySelector('[aria-label="Search slices"]')).toBeNull();
    expect(document.querySelector('nav[aria-label="Milestones"]')).toBeNull();

    // one row per slice not yet done, dot and type icon beside the title and one cue; the merged one behind Done · 1
    expect(rowTitles()).toEqual([READY, BLOCKED, RUNNING, QUEUED, GATE, DECIDE, STOPPED, QUOTA, RETRY]);
    expect(card(READY).querySelector('[role="img"][aria-label="Planned"]')).not.toBeNull();
    expect(card(READY).querySelector('[data-slot="work-type-icon"]')?.getAttribute('aria-label')).toBe('Feature');
    expect(card(READY).textContent).toBe('Screen02 · Ready');
    const done = button('Done · 1');
    expect(done.getAttribute('aria-expanded')).toBe('false');
    await click(done);
    expect(rowTitles()).toContain(MERGED);
    await click(done);
    expect(rowTitles()).not.toContain(MERGED);

    // searching for a completed slice auto-expands Done · 1; switching to Archived hides slice filters and shows Done
    await click(byLabel('Filter'));
    await type(dialog()?.querySelector('input') as HTMLInputElement, 'contract');
    expect(byLabel('Filter, 1 active')).not.toBeNull();
    expect(button('Show 1 slice', dialog() as HTMLElement)).not.toBeNull();
    await click(button('Show 1 slice', dialog() as HTMLElement));
    expect(rowTitles()).toEqual([MERGED]);

    await click(byLabel('Filter, 1 active'));
    await click(button('Archived', dialog() as HTMLElement));
    expect(dialog()?.querySelector('input')).toBeNull();
    expect(button('Done', dialog() as HTMLElement)).not.toBeNull();
    await click(button('Reset', dialog() as HTMLElement));
    expect(byLabel('Filter')).not.toBeNull();
    await click(button('Show 11 slices', dialog() as HTMLElement));
    expect(rowTitles()).not.toContain(MERGED);

    // a Lead Chat link highlighting a completed slice auto-expands Done · 1
    go(workHref({ sliceIds: [MERGED], milestoneIds: [M1] }, 'p1'));
    expect(rowTitles()).toContain(MERGED);

    // the switcher names the milestone and picks another from a bottom sheet, live or archived
    const switcher = byLabel('Switch milestone: M6 · Work screen');
    expect(switcher.closest('.sticky')).not.toBeNull();
    await click(switcher);
    await click(button('M7Cutover0/1 merged', byLabel('Active milestones')));
    expect(dialog()).toBeNull();
    expect(byLabel('Switch milestone: M7 · Cutover')).not.toBeNull();
    expect(rowTitles()).toEqual([LATER]);

    // an empty roadmap renders its empty state inside the Milestones sheet too
    await screen.show('plan', { milestones: [] });
    await click(byLabel('Switch milestone: No milestones yet'));
    expect(dialog()?.textContent).toContain('The roadmap has no milestones yet.');
    expect(dialog()?.querySelector('ul[aria-label="Active milestones"]')).toBeNull();
    press(dialog() as Element, 'Escape');
  } finally {
    delete (window as Partial<Window>).matchMedia;
  }
});

/** The records folder as `/api/file` serves it: one design and one report listed, the report readable in the viewer. */
function stubRecords() {
  const listing = (name: string) => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: () => Promise.resolve({ entries: [{ name, isDir: false, mtimeMs: 1 }] }) });
  const routes: Record<string, () => object> = {
    '/api/file/p1@records/designs/': () => listing('milestone-chips.html'),
    '/api/file/p1@records/reports/': () => listing('architect.md'),
    '/api/file/p1@records/reports/architect.md': () => ({
      ok: true, status: 200, headers: new Headers({ 'content-type': 'text/markdown; charset=utf-8', 'content-length': '16' }), text: () => Promise.resolve('# Architect plan'),
    }),
  };
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(routes[url]?.() ?? { ok: false, status: 404, headers: new Headers() })));
}
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

test.each([['desktop', false], ['mobile at 390px', true]])('the %s milestone header shows its attached records as chips: open one, attach another with a note, detach', async (_where, phone) => {
  stubRecords();
  if (phone) window.matchMedia = ((query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  try {
    const screen = await render();
    expect(document.querySelector('[data-attachment]')).toBeNull();
    await screen.show('plan', { milestones: [{ ...PLAN.milestones[0], attachments: [{ path: 'reports/architect.md', kind: 'report', note: '§2' }] }, PLAN.milestones[1]] });
    const chips = () => Array.from(document.querySelectorAll('[data-attachment]'), (each) => each.textContent);
    expect(chips()).toEqual(['Architect§2']);
    // the chips sit with the milestone, above its slices
    const chip = document.querySelector('[data-attachment]') as HTMLElement;
    expect(chip.compareDocumentPosition(card(READY)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await act(async () => button('Architect§2').click()); // the viewer reads the file as it opens
    await settle();
    expect(dialog()?.querySelector('h1')?.textContent).toBe('Architect plan');
    press(dialog() as Element, 'Escape');
    expect(dialog()).toBeNull();

    await click(button('Attach'));
    await settle();
    await click(dialog()?.querySelector('ul[aria-label="Saved records"] button:not([disabled])') as HTMLElement); // the design; the report is already attached
    await type(byLabel<HTMLInputElement>('Note'), 'Concept 3C');
    await click(button('Attach', dialog() as HTMLElement));
    expect(screen.calls('roadmap.attach')).toEqual([{ target: 'milestone', milestoneId: M1, path: 'designs/milestone-chips.html', note: 'Concept 3C' }]);
    await screen.answer('roadmap.attach', { ok: true });
    expect(dialog()).toBeNull();

    await click(byLabel('Detach Architect'));
    expect(screen.calls('roadmap.detach')).toEqual([{ target: 'milestone', milestoneId: M1, path: 'reports/architect.md' }]);
    await screen.fail('roadmap.detach', 'the milestone changed');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Couldn't detach Architect: the milestone changed");
  } finally {
    delete (window as Partial<Window>).matchMedia;
  }
});
