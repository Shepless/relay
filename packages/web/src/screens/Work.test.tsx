// @vitest-environment jsdom
import { openWire, pageRoot, renderOnWire, unmountPages } from '../transport/fake-wire';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import type { HoldCode, MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { workHref } from '../layouts/nav';
import { Work } from './Work';
beforeAll(() => {
  // jsdom has no layout: React Flow and Radix only need these to exist.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} } as unknown as typeof DOMMatrixReadOnly;
});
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
afterEach(() => {
  unmountPages();
  document.body.innerHTML = '';
  window.location.hash = '';
  delete (Element.prototype as Partial<Element>).scrollIntoView;
  vi.unstubAllGlobals();
});

/** Follows a link the way the browser does: the hash changes, then `hashchange` fires. */
const go = (hash: string) => act(() => void ((window.location.hash = hash), window.dispatchEvent(new HashChangeEvent('hashchange'))));

async function render(hash = '#/p/p1/work', pending = false) {
  window.history.replaceState(null, '', hash);
  const screen = renderOnWire(<Work projectId="p1" />);
  if (pending) return screen;
  await screen.show('plan', PLAN);
  if (screen.views().includes('baseline')) await screen.show('baseline', { standing: 'passing', checkedAt: Date.now() - 2 * HOUR });
  return screen;
}
/** A Filter sheet row: its label followed by its count. */
const pick = (label: string) => {
  const found = Array.from(dialog()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((each) => each.textContent?.trim().replace(/\d+$/, '') === label);
  if (found === undefined) throw new Error(`no row ${label}`);
  return found;
};
const button = (text: string, within: ParentNode = document) => {
  const found = Array.from(within.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (element: HTMLElement) => act(() => element.click());
/** A Radix tab selects on mouse down, not on click. */
const tab = (label: string) => act(() => void Array.from(document.querySelectorAll('[role="tab"]')).find((each) => each.textContent === label)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
const selectedTab = () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
/** A segment of a SegmentedControl, by its label (a count may follow it). */
const seg = (label: string, within: ParentNode = document) => Array.from(within.querySelectorAll<HTMLElement>('[role="radio"]')).find((each) => each.textContent?.startsWith(label)) as HTMLElement;
const lane = (label: string) => document.querySelector(`section[aria-label="${label}"]`);
const card = (sliceId: SliceId) => document.querySelector<HTMLElement>(`[data-slice="${sliceId}"]`) as HTMLElement;
/** The pressable row or card inside a slice's wrapper. */
const pressable = (sliceId: SliceId) => card(sliceId).querySelector<HTMLElement>('[role="button"]') as HTMLElement;
const slicesIn = (label: string) => Array.from(lane(label)?.querySelectorAll('[data-slice]') ?? [], (each) => each.getAttribute('data-slice'));
const dialog = () => document.querySelector('[role="dialog"]');
const openSliceHeader = () => dialog()?.querySelector('header')?.textContent;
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
const railItem = (text: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"][aria-label="Milestones"] [role="option"]')).find((each) => each.textContent?.includes(text)) as HTMLElement;
const rowTitles = () => Array.from(document.querySelectorAll('[data-slice]')).map((each) => each.getAttribute('data-slice'));
const DETAIL = { hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: null, steps: [], checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false };
const PHONE = ((query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
test('work-states: the pending plan follows the selected tab and a failed read replaces the busy state with an inline alert', async () => {
  const screen = await render(undefined, true);
  expect(byLabel('Loading roadmap').getAttribute('aria-busy')).toBe('true');
  expect(seg('Archived').matches(':disabled')).toBe(true);
  await tab('Board');
  expect(byLabel('Loading board').getAttribute('aria-busy')).toBe('true');
  await screen.failView('plan', 'Plan unavailable');
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Plan unavailable');
});

test('an empty Board disables filters until the first milestone arrives, even before it has slices', async () => {
  const screen = await render('#/p/p1/work?tab=board', true);
  await screen.show('plan', { milestones: [] });
  const filters = () => [byLabel<HTMLInputElement>('Search slices'), button('All0', byLabel('Status')), byLabel<HTMLButtonElement>('Work type')].map((control) => control.disabled);
  expect(document.querySelector('[data-empty-state="page"]')).not.toBeNull();
  expect(filters()).toEqual([true, true, true]);
  await screen.show('plan', { milestones: [{ ...PLAN.milestones[0], slices: [] }] });
  expect(lane('Planned')).not.toBeNull();
  expect(filters()).toEqual([false, false, false]);
});

test('an empty Board closes the phone filter sheet and clears a search when the last milestone leaves', async () => {
  vi.stubGlobal('matchMedia', PHONE);
  const screen = await render('#/p/p1/work?tab=board', true);
  await screen.show('plan', PLAN);
  await click(byLabel('Search slices'));
  await type(byLabel<HTMLInputElement>('Search slices'), 'unmatched');
  await click(byLabel('Filter'));
  await screen.show('plan', { milestones: [] });
  expect(dialog()).toBeNull();
  expect(byLabel<HTMLButtonElement>('Filter').disabled).toBe(true);
  await screen.show('plan', PLAN);
  expect(dialog()).toBeNull();
  expect(card(GATE)).not.toBeNull();
});

test.each(['desktop Roadmap', 'phone Board'])('the %s keeps its selection across a plan error and resubscription', async (layout) => {
  const phone = layout === 'phone Board';
  if (phone) vi.stubGlobal('matchMedia', PHONE);
  window.history.replaceState(null, '', phone ? '#/p/p1/work?tab=board' : '#/p/p1/work');
  const { sent, events, socket } = openWire<{ view?: { name: string }; subId: string }>();
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Work projectId="p1" /></TooltipProvider></TransportProvider>));
  const subId = sent.find((frame) => frame.view?.name === 'plan')!.subId;
  const showPlan = () => act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: 1, view: { name: 'plan', value: PLAN } })));
  showPlan();
  await click(phone ? seg('Queued') : railItem('Cutover'));
  const selectedSlice = phone ? QUEUED : LATER;
  act(() => events?.message(JSON.stringify({ type: 'sub.error', subId, error: { code: 'failed', message: 'Plan disconnected' } })));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Plan disconnected');
  expect(card(selectedSlice).closest('[hidden]')).not.toBeNull();
  await click(button('Try again'));
  showPlan();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(card(selectedSlice).closest('[hidden]')).toBeNull();
});

test('Roadmap is the first and default tab, and main tests show as `main passing`, a failing popover that runs them again, or nothing; never as "Baseline"', async () => {
  const screen = await render();
  expect(Array.from(document.querySelectorAll('[role="tab"]'), (each) => [each.textContent, each.getAttribute('aria-selected')])).toEqual([['Roadmap', 'true'], ['Board', 'false']]);
  expect(document.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('Main passing · checked 2h ago');
  await screen.show('baseline', { standing: 'failing', checkedAt: Date.now() - 2 * HOUR });
  expect(document.querySelector('[role="status"]')).toBeNull();
  await click(button('Tests failing on main'));
  expect(document.body.textContent).toContain('failed when checked 2h ago');
  // Run again runs the check on main, held while it runs, and says inline why it could not
  await click(button('Run again'));
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'run' }]);
  expect(button('Running…').disabled).toBe(true);
  await screen.fail('pipeline.tests', 'The project has no check command');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('The project has no check command');
  expect(button('Run again').disabled).toBe(false);
  await screen.show('baseline', { standing: 'unknown', checkedAt: null });
  expect(document.body.textContent).not.toContain('Tests failing on main');
  expect(document.querySelector('[role="status"]')).toBeNull();
});
test('the tab lives in the URL: Board pushes ?tab=board, a reload and Back or Forward land on the same view, and Roadmap returns to the clean link', async () => {
  await render();
  const entries = window.history.length;
  await tab('Board');
  expect(window.location.hash).toBe('#/p/p1/work?tab=board');
  expect(window.history.length).toBe(entries + 1);
  expect(selectedTab()).toBe('Board');
  go('#/p/p1/work'); // Back
  expect(selectedTab()).toBe('Roadmap');
  go('#/p/p1/work?tab=board'); // Forward
  expect(selectedTab()).toBe('Board');
  await tab('Roadmap');
  expect(window.location.hash).toBe('#/p/p1/work');
  expect(selectedTab()).toBe('Roadmap');
  unmountPages();
  document.body.innerHTML = '';
  await render('#/p/p1/work?tab=board');
  expect(selectedTab()).toBe('Board');
});
test('the Roadmap rail picks a milestone whose slices are rows with their badge, act in place and open slices', async () => {
  const screen = await render();
  expect(railItem('Work screen').getAttribute('aria-selected')).toBe('true');
  // plain `#/p/p1/work` highlights nothing and offers nothing to clear
  expect(document.querySelector('[data-highlighted]')).toBeNull();
  await click(button('Retry', card(QUOTA)));
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: QUOTA }]);
  await click(button('Build', card(READY)));
  await click(button('Stop', card(RUNNING)));
  expect(screen.calls('pipeline.build')).toEqual([{ target: 'slice', sliceId: READY }]);
  expect(screen.calls('pipeline.stop')).toEqual([{ target: 'slice', sliceId: RUNNING }]);
  expect(dialog()).toBeNull();
  await click(pressable(BLOCKED));
  await screen.show('slice', { ...DETAIL, sliceId: BLOCKED, state: 'planned' });
  expect(openSliceHeader()).toContain('M6 › 03');
  await click(dialog()?.querySelector('button[aria-label="Close"]') as HTMLElement); // the inspector's Close is an icon button
  await click(button('Build ready · 2'));
  expect(screen.calls('pipeline.build').at(-1)).toEqual({ target: 'ready', milestoneId: M1 });
  await click(railItem('Cutover'));
  expect(button('Build ready · 1')).not.toBeNull(); // queued behind the slice it waits on, as the engine does
  await click(seg('Graph'));
  expect(document.querySelector('[aria-label="Cutover dependency graph"]')).not.toBeNull();
  await click(seg('List'));
  act(() => pressable(LATER).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(dialog()).not.toBeNull();
});
test('a Lead Chat link opens the Roadmap on its milestone, highlights exactly its slices and milestones, and Clear highlight drops them', async () => {
  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
  await render();
  await tab('Board');
  const highlighted = () => Array.from(document.querySelectorAll('[data-highlighted]')).map((each) => each.getAttribute('data-slice') ?? each.textContent?.slice(0, 2));
  const railLit = (text: string) => railItem(text).querySelector('[data-highlighted]') !== null;
  // two slices of M1 and M1 itself: only those, the other five slices and M2 stay plain
  go(workHref({ sliceIds: [READY, RUNNING], milestoneIds: [M1] }, 'p1'));
  expect(selectedTab()).toBe('Roadmap');
  expect(highlighted()).toEqual(['M6', READY, RUNNING]);
  expect([railLit('Work screen'), railLit('Cutover')]).toEqual([true, false]);
  expect(scrolled).toEqual([card(READY)]);
  go(workHref({ sliceIds: [LATER], milestoneIds: [M2] }, 'p1'));
  expect(highlighted()).toEqual(['M7', LATER]);
  expect(railLit('Work screen')).toBe(false);
  const entries = window.history.length;
  await click(button('Clear highlight'));
  expect(window.location.hash).toBe('#/p/p1/work');
  expect(window.history.length).toBe(entries);
  expect(highlighted()).toEqual([]);
});
test('a milestone archives from its menu: refused with the reason while work is in flight, confirmed while planned work remains, at once otherwise, each with Undo', async () => {
  const screen = await render();
  const busy = archiveItem('M6 · Work screen');
  expect(busy.getAttribute('aria-disabled')).toBe('true');
  expect(busy.textContent).toContain('7 in flight');
  press(busy, 'Escape');
  await click(railItem('Cutover'));
  await click(archiveItem('M7 · Cutover'));
  expect(dialog()?.textContent).toContain('1 planned slice has not been built');
  expect(screen.calls('roadmap.archiveMilestone')).toEqual([]);
  await click(button('Archive', dialog() as HTMLElement));
  expect(screen.calls('roadmap.archiveMilestone')).toEqual([{ milestoneId: M2, archived: true }]);
  await screen.answer('roadmap.archiveMilestone', { ok: true });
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
  expect(screen.calls('roadmap.get')).toEqual([]);
  await click(seg('Archived'));
  expect(screen.calls('roadmap.get')).toEqual([{ archived: 'only' }]);
  expect(document.querySelector('[aria-label="Search slices"]')).toBeNull();
  await screen.answer('roadmap.get', { milestones: [{ ...PLAN.milestones[1], archivedAt: Date.now() - 2 * HOUR }] });
  const list = byLabel('Archived milestones');
  // the archived milestone's attachment line is read-only: no Attach
  expect(byLabel('Attached records')).not.toBeNull();
  expect(() => button('Attach')).toThrow();
  await click(button('Unarchive', list));
  expect(button('Unarchive', list).disabled).toBe(true);
  await click(button('Unarchive', list)); // ignored while in flight
  expect(screen.calls('roadmap.archiveMilestone')).toEqual([{ milestoneId: M2, archived: false }]);
  await screen.answer('roadmap.archiveMilestone', { ok: true });
  expect(screen.calls('roadmap.get')).toHaveLength(2);
  await screen.answer('roadmap.get', { milestones: [] });
  expect(document.querySelector('[data-empty-state="page"]')).not.toBeNull();
  await click(seg('Active'));
});
test('Board switches to archived lanes on demand and returns to the live plan without another archive read', async () => {
  const screen = await render('#/p/p1/work?tab=board');
  await click(seg('Archived'));
  await screen.answer('roadmap.get', { milestones: [PLAN.milestones[1]] });
  expect(slicesIn('Planned')).toEqual([LATER]);
  expect(slicesIn('Queued')).toEqual([]);
  await click(seg('Active'));
  expect(slicesIn('Queued')).toEqual([QUEUED]);
  expect(screen.calls('roadmap.get')).toEqual([{ archived: 'only' }]);
});

const shortcuts = () => Array.from(byLabel('Status').querySelectorAll('button'), (item) => item.textContent);
const summary = () => Array.from(document.querySelectorAll('[role="status"]')).find((line) => line.textContent?.startsWith('Showing'));

test('status-counts: the selected milestone, type and search constrain counts independently of status', async () => {
  await render();
  expect(byLabel('Status').getAttribute('role')).toBe('group');
  await type(byLabel<HTMLInputElement>('Search milestones'), 'M7');
  expect(rowTitles()).toEqual([LATER]);
  expect(shortcuts()).toEqual(['All1', 'Planned1']);
  await type(byLabel<HTMLInputElement>('Search milestones'), '');
  expect(shortcuts()).toEqual(['All10', 'Needs you2', 'In progress2', 'Held2', 'Queued1', 'Planned2', 'Done1']);
  await click(button('Planned2', byLabel('Status')));
  expect(button('Planned2', byLabel('Status')).getAttribute('aria-pressed')).toBe('true');
  expect(button('All10', byLabel('Status')).getAttribute('aria-pressed')).toBe('false');
  press(byLabel('Work type'), 'Enter');
  press(Array.from(document.querySelectorAll('[role="option"]')).find((each) => each.textContent === 'Feature') as Element, 'Enter');
  expect(shortcuts()).toContain('All8');
  expect(rowTitles()).toEqual([READY]);
  await type(byLabel<HTMLInputElement>('Search slices'), 'eng');
  expect(shortcuts()).toEqual(['All1', 'In progress1']);
  expect(summary()?.textContent).toContain('Showing 0 of 10 slices');
  expect(summary()?.querySelectorAll('button')).toHaveLength(4);
  await click(byLabel('Remove status filter Planned'));
  expect(rowTitles()).toEqual([RUNNING]);
  await click(byLabel('Remove search filter eng'));
  expect(summary()?.textContent).toContain('Showing 8 of 10 slices');
  await click(byLabel('Remove type filter feature'));
  expect(summary()).toBeUndefined();
});

test('active-line, chip-remove-label, board-ok: shared filters carry over and Clear all restores the board', async () => {
  await render();
  expect(summary()).toBeUndefined();
  await click(button('In progress2', byLabel('Status')));
  await type(byLabel<HTMLInputElement>('Search slices'), 'eng');
  expect(summary()?.textContent).toContain('Showing 1 of 10 slices');
  await tab('Board');
  expect(summary()?.textContent).toContain('Showing 1 of 11 slices');
  expect(slicesIn('In progress')).toEqual([RUNNING]);
  await click(byLabel('Remove search filter eng'));
  expect(slicesIn('In progress')).toEqual([RUNNING, RETRY]);
  expect(slicesIn('Queued')).toEqual([]);
  await click(button('Clear all'));
  expect(slicesIn('Queued')).toEqual([QUEUED]);
  expect(summary()).toBeUndefined();
});
test('filter-sheet: at 390px the Roadmap lists its milestones, a milestone drills into its own page with Build ready as the footer, and the header Filter icon opens a form sheet', async () => {
  window.matchMedia = PHONE;
  try {
    const screen = await render();
    expect(document.querySelector('[role="status"]')).toBeNull(); // main tests are not in the phone header
    expect(document.querySelector('[aria-label="Search slices"]')).toBeNull();
    expect(rowTitles()).toEqual([]);
    const milestoneRow = (text: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find((each) => each.textContent?.includes(text)) as HTMLElement;

    await click(milestoneRow('Work screen'));
    expect(window.location.hash).toBe(`#/p/p1/work?milestone=${M1}`);
    expect(rowTitles()).toEqual([MERGED, READY, BLOCKED, RUNNING, QUEUED, GATE, DECIDE, STOPPED, QUOTA, RETRY]);
    // stacked rows open the slice and take no in-place action
    expect(card(READY).querySelector('button')).toBeNull();
    await click(button('Build ready · 2'));
    expect(screen.calls('pipeline.build')).toEqual([{ target: 'ready', milestoneId: M1 }]);

    await click(byLabel('Search slices'));
    await type(byLabel<HTMLInputElement>('Search slices'), 'contract');
    expect(rowTitles()).toEqual([MERGED]);
    await click(byLabel('Close search'));
    await click(byLabel('Filter'));
    expect(pick('All statuses').textContent).toBe('All statuses10');
    expect(pick('Planned').textContent).toMatch(/\d+$/);
    await click(pick('Planned'));
    await click(button('Feature', dialog() as HTMLElement));
    expect(byLabel('Filter, 2 on')).not.toBeNull();
    expect(rowTitles()).toEqual([READY]);
    await click(button('Show 1 slice', dialog() as HTMLElement));
    expect(dialog()).toBeNull();
    await click(byLabel('Remove status filter Planned'));
    expect(byLabel('Filter, 1 on')).not.toBeNull();
    expect(rowTitles()).toContain(MERGED);
    expect(rowTitles()).not.toContain(BLOCKED);
    await click(byLabel('Remove type filter feature'));
    expect(byLabel('Filter')).not.toBeNull();
    expect(rowTitles()).toContain(BLOCKED);

    // Back returns to the list
    await click(byLabel('Back to Roadmap'));
    expect(window.location.hash).toBe('#/p/p1/work');
    expect(rowTitles()).toEqual([]);

    // a Lead Chat link highlighting a completed slice opens its milestone page with that row lit
    go(workHref({ sliceIds: [MERGED], milestoneIds: [M1] }, 'p1'));
    expect(card(MERGED).hasAttribute('data-highlighted')).toBe(true);

    await screen.show('plan', { milestones: [] });
  } finally {
    delete (window as Partial<Window>).matchMedia;
  }
});
test('at 390px the Board has lane pills, a card that opens its slice, and a sticky Build ready footer', async () => {
  window.matchMedia = PHONE;
  try {
    const screen = await render('#/p/p1/work?tab=board');
    await click(seg('Planned'));
    await click(pressable(READY));
    await screen.show('slice', { ...DETAIL, sliceId: READY, state: 'planned' });
    expect(openSliceHeader()).toContain('M6 › 02');
    await click(dialog()?.querySelector('button[aria-label="Close"]') as HTMLElement);
    await click(button('Build ready · 1'));
    expect(screen.calls('pipeline.build')).toEqual([{ target: 'ready' }]);
  } finally {
    delete (window as Partial<Window>).matchMedia;
  }
});

/** `/api/file` serving the one report the viewer opens. */
function stubRecords() {
  const routes: Record<string, () => object> = {
    '/api/file/p1@records/reports/architect.md': () => ({
      ok: true, status: 200, headers: new Headers({ 'content-type': 'text/markdown; charset=utf-8', 'content-length': '16' }), text: () => Promise.resolve('# Architect plan'),
    }),
  };
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(routes[url]?.() ?? { ok: false, status: 404, headers: new Headers() })));
}
/** `files.list` as the attach picker reads it: one design and one report. */
const FILES = {
  retentionDays: null,
  files: [
    { path: 'designs/milestone-chips.html', kind: 'design', name: 'milestone-chips.html', title: 'Milestone chips', summary: null, alwaysInclude: false, bytes: 1, mtimeMs: 2, attachments: [], origin: null },
    { path: 'reports/architect.md', kind: 'report', name: 'architect.md', title: 'Architect', summary: null, alwaysInclude: false, bytes: 1, mtimeMs: 1, attachments: [], origin: null },
  ],
};
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

test.each([['desktop', false], ['mobile at 390px', true]])('the %s milestone header shows its attached records as chips: open one, attach another with a note, detach', async (_where, phone) => {
  stubRecords();
  if (phone) window.matchMedia = PHONE;
  try {
    // a phone shows the milestone on its own page
    const screen = await render(phone ? `#/p/p1/work?milestone=${M1}` : '#/p/p1/work');
    expect(document.querySelector('[data-attachment]')).toBeNull();
    await screen.show('plan', { milestones: [{ ...PLAN.milestones[0], attachments: [{ path: 'reports/architect.md', kind: 'report', note: '§2' }] }, PLAN.milestones[1]] });
    await screen.answer('files.list', FILES);
    const chips = () => Array.from(document.querySelectorAll('[data-attachment]'), (each) => each.textContent);
    expect(chips()).toEqual(['Architect']);
    // the chips sit with the milestone, above its slices on a desktop and a phone alike
    const chip = document.querySelector('[data-attachment]') as HTMLElement;
    expect(chip.compareDocumentPosition(card(READY)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await act(async () => button('Architect').click()); // the viewer reads the file as it opens
    await settle();
    press(dialog() as Element, 'Escape');
    expect(dialog()).toBeNull();

    await click(button('Attach'));
    await screen.answer('files.list', FILES);
    await click(dialog()?.querySelector('ul[aria-label="Project files"] button:not([disabled])') as HTMLElement); // the design; the report is already attached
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
test('a ?slice= deep link opens that slice and closing it clears only ?slice', async () => {
  const screen = await render(`#/p/p1/work?tab=board&slice=${BLOCKED}`);
  await screen.show('slice', { ...DETAIL, sliceId: BLOCKED, state: 'planned' });
  expect(openSliceHeader()).toContain('M6 › 03');
  await click(dialog()?.querySelector('button[aria-label="Close"]') as HTMLElement);
  expect(dialog()).toBeNull();
  expect(window.location.hash).toBe('#/p/p1/work?tab=board');
});
test('a ?slice= that is no slice id opens nothing', async () => { await render('#/p/p1/work?tab=board&slice=not-a-slice'); expect(dialog()).toBeNull(); });
test('Board approval targets the selected gate', async () => {
  const screen = await render();
  await tab('Board');
  await click(pressable(GATE));
  await screen.show('slice', { ...DETAIL, sliceId: GATE, state: 'active', ...hold('waiting_owner') });
  await click(button('Approve', dialog() as HTMLElement));
  expect(screen.calls('pipeline.resolve')).toEqual([{ of: 'gate', sliceId: GATE, approve: true }]);
});
