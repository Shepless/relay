// @vitest-environment jsdom
import { openWire, pageRoot, renderOnWire, unmountPages } from '../transport/fake-wire';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { validatePlan, type HoldCode, type MilestoneId, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { HeaderSlotOutlet, HeaderSlotProvider } from '../layouts/header-slot';
import { inboxHref } from '../components/inbox-model';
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

const itemRow$ = (within: ParentNode) => within.querySelector<HTMLElement>('[data-item="LOCAL-12"] [role="button"]') as HTMLElement;
type Listing = Extract<RpcOutput<'work.get'>, { op: 'list' }>;
const EMPTY_BACKLOG: Listing = { op: 'list', canEdit: false, rows: [], next: null };
const ITEM = { source: 'local', namespace: '', remoteId: 'LOCAL-12' };
const itemRow = (over: Partial<Listing['rows'][number]> = {}): Listing['rows'][number] => ({ key: ITEM, title: 'Save a card', open: true, progress: 'not_started', updatedAt: null, ...over });

async function render(hash = '#/p/p1/work', pending = false, backlog: RpcOutput<'work.get'> = EMPTY_BACKLOG) {
  window.history.replaceState(null, '', hash);
  const screen = renderOnWire(<Work projectId="p1" />);
  if (screen.calls('work.get').length > 0) await screen.answer('work.get', backlog);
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
/** A segment of a SegmentedControl, by its label (a count may follow it). */
const seg = (label: string, within: ParentNode = document) => Array.from(within.querySelectorAll<HTMLElement>('[role="radio"]')).find((each) => each.textContent?.startsWith(label)) as HTMLElement;
const card = (sliceId: SliceId) => document.querySelector<HTMLElement>(`[data-slice="${sliceId}"]`) as HTMLElement;
/** The pressable row or card inside a slice's wrapper. */
const pressable = (sliceId: SliceId) => card(sliceId).querySelector<HTMLElement>('[role="button"]') as HTMLElement;
const dialog = () => document.querySelector('[role="dialog"]');
const detailHeader = () => document.querySelector('[data-slot="detail-header"]');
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
const pullRow = (number: number) => ({
  number, title: `Change ${number}`, url: `https://github.com/o/r/pull/${number}`, branch: 'topic', baseBranch: 'main', draft: false,
  author: { login: 'sam', kind: 'team', mine: false }, updatedAt: 1, checks: 'pending', review: 'none', conflict: null,
  ownership: 'none', ownedBy: null, local: false, blocked: null, blockedReason: null,
} as const);

test('rename-to-prototypes: the desktop Prototypes rail item tracks open prototypes and opens the list', async () => {
  const screen = await render();
  const workspace = { sessionId: id(201), title: 'Update sign-in', state: 'working', branch: 'pair/sign-in', milestoneId: null, sliceId: null, createdAt: 1, handedOffAt: null, lockedForLeadAt: null, discardedAt: null };
  await screen.show('worktrees', { workspaces: [workspace] });
  expect(railItem('Prototypes').textContent).toContain('1 open');
  await screen.show('worktrees', { workspaces: [{ ...workspace, state: 'discarded', discardedAt: 2 }] });
  expect(railItem('Prototypes').textContent).toContain('None open');
  await click(railItem('Prototypes'));
  expect(window.location.hash).toBe('#/p/p1/work?view=worktrees');
});

test('work-pulls-navigation: page through teammates, own once and return from linked work on a phone', async () => {
  vi.stubGlobal('matchMedia', PHONE);
  const hash = '#/p/p1/work?view=pulls';
  const screen = await render(hash, true);
  const page = { op: 'pulls', next: 'second', total: 4, alertsOn: true, rows: [pullRow(12)] };
  await screen.answer('external.items', page);
  const plan = { milestones: [{ ...PLAN.milestones[0], prUrl: pullRow(12).url, slices: [
    slice(READY, 'Screen', { relatedPrNumber: 11 }),
    slice(BLOCKED, 'Docs', { prUrl: pullRow(10).url }),
    slice(LATER, 'Follow-up', { relatedPrNumber: 10 }),
    slice(MERGED, 'Contract', { prUrl: pullRow(9).url }),
  ] }] };
  await screen.show('plan', plan);
  await screen.show('pullSummary', { repo: 'o/r', partial: false, pulls: [] });
  const pointer = (id: string) => document.querySelector<HTMLAnchorElement>(`a[href*="${id}"]`);
  expect(pointer(M1)?.textContent).toContain('#12');
  await click(byLabel('Own #12'));
  expect(screen.calls('external.items')).toEqual([{ op: 'pulls' }, { op: 'own', prNumber: 12 }]);
  await screen.answer('external.items', { op: 'owned', prNumber: 12, ownership: 'adopted' });
  expect(byLabel('Own #12')).toBeNull();
  expect(document.body.textContent).toContain('Owned');
  expect(document.body.textContent).not.toContain('Stop owning');
  await click(button('Next page'));
  expect(screen.calls('external.items').at(-1)).toEqual({ op: 'pulls', cursor: 'second' });
  const row = { ...pullRow(11), local: true, ownership: 'relay' };
  await screen.answer('external.items', { ...page, alertsOn: false, next: null, rows: [row, pullRow(10), { ...pullRow(9), blocked: 'fork' }] });
  expect(pointer(BLOCKED)?.textContent).toContain('#10');
  expect(pointer(LATER)).toBeNull();
  expect(byLabel<HTMLButtonElement>('Own #10').disabled).toBe(true);
  expect(pointer(MERGED)?.textContent).toContain('#9');
  expect(document.body.textContent).toContain('From a fork');
  expect(document.body.textContent).not.toContain('Change 12');
  await click(pointer(READY)!);
  expect(window.location.hash).toContain(`slice=${READY}`);
  expect(window.location.hash).not.toContain('view=pulls');
  const backToPulls = async () => {
    const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
    await click(byLabel('Back to Pull requests'));
    await act(() => popped);
    expect(window.location.hash).toBe(hash);
  };
  await backToPulls();
  await screen.answer('external.items', page);
  await click(pointer(M1)!);
  expect(window.location.hash).not.toContain('view=pulls');
  expect(screen.calls('external.items').at(-1)).toEqual({ op: 'pull_status', prNumber: 12 });
  expect(byLabel('Pull request #12')).not.toBeNull();
  await backToPulls();
});

test('work-pulls-navigation: a late page cannot cross project boundaries', async () => {
  window.history.replaceState(null, '', '#/p/p1/work?view=pulls');
  const { sent, events, socket } = openWire<{ call?: { name: string; input: unknown }; callId: number }>();
  const root = pageRoot();
  const select = (projectId: string) => act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Work projectId={projectId} /></TooltipProvider></TransportProvider>));
  const calls = () => sent.filter(frame => frame.call?.name === 'external.items');
  const answer = (index: number, number: number) => act(async () => events?.message(JSON.stringify({
    type: 'rpc.answer', callId: calls()[index]?.callId, answer: { name: 'external.items', output: { op: 'pulls', next: 'more', total: 3, alertsOn: true, rows: [pullRow(number)] } },
  })));
  select('p1');
  await answer(0, 10);
  await click(button('Next page'));
  select('p2');
  expect(byLabel('Own #10')).toBeNull();
  expect(calls()[2]?.call?.input).toEqual({ op: 'pulls' });
  await answer(2, 20);
  await answer(1, 11);
  expect(byLabel('Own #20')).not.toBeNull();
  expect(byLabel('Own #11')).toBeNull();
});

test('work-detail-pr-section: an overflow read follows selection and only refreshes on new evidence', async () => {
  const screen = await render(`#/p/p1/work?slice=${READY}`, true);
  await screen.show('plan', { milestones: [
    { ...PLAN.milestones[0], prNumber: 14, slices: [slice(READY, 'Screen', { prNumber: 12 }), slice(BLOCKED, 'Docs', { prNumber: 13 })] },
    { ...PLAN.milestones[1], prNumber: 15 },
  ] });
  const summary = { repo: 'o/r', partial: true, pulls: [] };
  const first = screen.calls('external.items').length;
  await screen.show('pullSummary', summary);
  await go(`#/p/p1/work?slice=${BLOCKED}`);
  expect(screen.calls('external.items').slice(first)).toEqual([{ op: 'pull_status', prNumber: 12 }, { op: 'pull_status', prNumber: 13 }]);
  const status = { repo: 'o/r', stale: false, headSha: null, state: 'OPEN', checks: 'FAILURE', review: 'CHANGES_REQUESTED', conflicting: true };
  const detail = {
    title: 'Review docs', failedChecks: [{ name: 'Build docs', annotations: [{ level: 'error', message: 'Missing page' }] }],
    groups: [{ kind: 'thread', path: 'index.md', line: 42 }],
    items: ['Fix this link', 'Done'].map((body, index) => ({ id: String(index), g: 0, body, author: { login: 'sam' }, at: '2026-01-01' })),
  };
  await screen.answer('external.items', { op: 'pull_status', prNumber: 13, status: { ...status, conflictCertain: true, detail } });
  await screen.answer('external.items', { op: 'pull_status', prNumber: 12, status: null }, first);
  const section = () => byLabel('Pull request #13').textContent;
  for (const word of ['Checks failed', 'Missing page', 'Changes requested', 'Conflict', 'index.md:42', 'Fix this link', 'Done']) expect(section()).toContain(word);
  const update = (evidenceRevision: string) => screen.show('pullSummary', { ...summary, pulls: [{
    ...status, prNumber: 13, localId: BLOCKED, prKind: 'slice', openThreads: 1, threadsPartial: false,
    checksPartial: false, activityPartial: false, ciFailed: true, reviewActivity: true, evidenceRevision,
  }] });
  await update('first');
  await update('first');
  await update('second');
  expect(screen.calls('external.items').slice(first)).toHaveLength(4);
  await screen.fail('external.items', 'Unavailable');
  await click(button('Try again', byLabel('Pull request #13')));
  expect(screen.calls('external.items').at(-1)).toEqual({ op: 'pull_status', prNumber: 13 });
  await screen.answer('external.items', { op: 'pull_status', prNumber: 13, status: null });
  await screen.answer('external.items', { op: 'pull_status', prNumber: 13, status: { ...status, conflictCertain: true, detail } }, first + 2);
  expect(section()).not.toContain('Missing page');

  await go(`#/p/p1/work?milestone=${M1}`);
  await click(railItem('Cutover'));
  expect(screen.calls('external.items').slice(first + 5)).toEqual([{ op: 'pull_status', prNumber: 14 }, { op: 'pull_status', prNumber: 15 }]);
  await screen.answer('external.items', { op: 'pull_status', prNumber: 15, status: { ...status, conflictCertain: true, detail } });
  await screen.answer('external.items', { op: 'pull_status', prNumber: 14, status: null }, first + 5);
  expect(byLabel('Pull request #14')).toBeNull();
  const milestone = byLabel('Pull request #15').textContent;
  for (const word of ['Checks failed', 'Changes requested', 'Conflict', 'Fix this link']) expect(milestone).toContain(word);
});

test('work-states: the pending roadmap and a failed read replaces the busy state with an inline alert', async () => {
  const screen = await render(undefined, true);
  expect(byLabel('Loading roadmap').getAttribute('aria-busy')).toBe('true');
  expect(seg('Archived').matches(':disabled')).toBe(true);
  await screen.failView('plan', 'Plan unavailable');
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
});

test('the Roadmap keeps its selection across a plan error and resubscription', async () => {
  window.history.replaceState(null, '', '#/p/p1/work');
  const { sent, events, socket } = openWire<{ view?: { name: string }; subId: string }>();
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Work projectId="p1" /></TooltipProvider></TransportProvider>));
  const subId = sent.find((frame) => frame.view?.name === 'plan')!.subId;
  const showPlan = () => act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: 1, view: { name: 'plan', value: PLAN } })));
  showPlan();
  await click(railItem('Cutover'));
  act(() => events?.message(JSON.stringify({ type: 'sub.error', subId, error: { code: 'failed', message: 'Plan disconnected' } })));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  expect(card(LATER).closest('[hidden]')).not.toBeNull();
  await click(button('Try again'));
  showPlan();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(card(LATER).closest('[hidden]')).toBeNull();
});

test.each([['desktop', false], ['phone at 390px', true]])('baseline-inbox-destination: main checks open directly and rerun on %s', async (_where, phone) => {
  if (phone) vi.stubGlobal('matchMedia', PHONE);
  const screen = await render(inboxHref('p1', { kind: 'baseline' }), true);
  expect(dialog()).not.toBeNull();
  await screen.show('plan', PLAN);
  await screen.show('baseline', { standing: 'failing', checkedAt: Date.now() - 2 * HOUR,
    checkLabel: 'Unit tests', highlights: ['FAIL totals.test.ts'], detail: 'Full test output' });
  for (const word of ['Last checked 2h ago', 'Unit tests', 'FAIL totals.test.ts', 'Ask Lead to fix']) expect(dialog()?.textContent).toContain(word);
  expect(dialog()?.textContent).not.toContain('Full test output');
  await click(button('Technical details'));
  expect(dialog()?.textContent).toContain('Full test output');
  await click(button('Run checks again'));
  // the composer's one read for a missing check, then the run
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }, { op: 'run' }]);
  expect(button('Run checks again').disabled).toBe(true);
  if (!phone) {
    await press(button('Run checks again'), 'Escape');
    expect(dialog()).toBeNull();
    expect(window.location.hash).toBe('#/p/p1/work');
    await click(button('Tests failing on main'));
    expect(button('Run checks again').disabled).toBe(true);
  }
  await screen.fail('pipeline.tests', 'The project has no check command');
  expect(dialog()?.textContent).toContain('Something went wrong on Relay’s side.');
  expect(button('Run checks again').disabled).toBe(false);
  if (phone) {
    const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
    await act(async () => { window.history.back(); await popped; });
    expect(dialog()).toBeNull();
    expect(window.location.hash).toBe('#/p/p1/work');
    return;
  }
  expect(document.querySelector('[role="tab"]')).toBeNull();
  expect(document.querySelector('[role="status"]')).toBeNull();
  await screen.show('baseline', { standing: 'passing', checkedAt: Date.now() - 2 * HOUR });
  expect(dialog()?.textContent).toContain('Main passing');
  await press(dialog()!, 'Escape');
  expect(document.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('Main passing · checked 2h ago');
  await screen.show('baseline', { standing: 'unknown', checkedAt: null });
  expect(document.body.textContent).not.toContain('Tests failing on main');
  expect(document.querySelector('[role="status"]')).toBeNull();
});
test('an old ?tab=board link opens the Roadmap', async () => {
  await render('#/p/p1/work?tab=board');
  expect(document.querySelector('[role="tab"]')).toBeNull();
  expect(railItem('Work screen').getAttribute('aria-selected')).toBe('true');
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
  // drilling in and back keeps the very same rail mounted (its scroll stays put), and open and close each push one entry
  const rail = document.querySelector('aside[aria-label="Milestones"]');
  const entries = window.history.length;
  await click(pressable(BLOCKED));
  await screen.show('slice', { ...DETAIL, sliceId: BLOCKED, state: 'planned' });
  expect(document.querySelector('aside[aria-label="Milestones"]')).toBe(rail);
  expect(window.location.hash).toBe(`#/p/p1/work?milestone=${M1}&slice=${BLOCKED}`);
  expect(dialog()).toBeNull();
  expect(railItem('Work screen').getAttribute('aria-selected')).toBe('true');
  expect(detailHeader()?.textContent).toContain('M6 › 03');
  expect(byLabel('Slice details').textContent).toContain('Overview');
  expect(byLabel('Slice details').textContent).toContain('Timeline');
  await click(byLabel('Back to M6 · Work screen'));
  expect(window.location.hash).toBe(`#/p/p1/work?milestone=${M1}`);
  expect(window.history.length).toBe(entries + 1);
  expect(document.querySelector('aside[aria-label="Milestones"]')).toBe(rail);
  expect(detailHeader()).toBeNull();
  expect(railItem('Work screen').getAttribute('aria-selected')).toBe('true');
  await click(button('Build ready · 2'));
  expect(screen.calls('pipeline.build').at(-1)).toEqual({ target: 'ready', milestoneId: M1 });
  await click(railItem('Cutover'));
  expect(button('Build ready · 1')).not.toBeNull(); // queued behind the slice it waits on, as the engine does
  await click(seg('Graph'));
  expect(document.querySelector('[aria-label="Cutover dependency graph"]')).not.toBeNull();
  await click(seg('List'));
  act(() => pressable(LATER).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(window.location.hash).toBe(`#/p/p1/work?milestone=${M2}&slice=${LATER}`);
  expect(dialog()).toBeNull();
  expect(detailHeader()?.textContent).toContain('M7 › 01');
  await click(railItem('Work screen'));
  expect(window.location.hash).toBe(`#/p/p1/work?milestone=${M2}`);
  expect(detailHeader()).toBeNull();
});
test('a Lead Chat link opens the Roadmap on its milestone, highlights exactly its slices and milestones, and Clear highlight drops them', async () => {
  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
  await render();
  const highlighted = () => Array.from(document.querySelectorAll('[data-highlighted]')).map((each) => each.getAttribute('data-slice') ?? each.textContent?.slice(0, 2));
  const railLit = (text: string) => railItem(text).querySelector('[data-highlighted]') !== null;
  // two slices of M1 and M1 itself: only those, the other five slices and M2 stay plain
  go(workHref({ sliceIds: [READY, RUNNING], milestoneIds: [M1] }, 'p1'));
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
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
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

test('active-line, chip-remove-label: Clear all restores the list', async () => {
  await render();
  expect(summary()).toBeUndefined();
  await click(button('In progress2', byLabel('Status')));
  await type(byLabel<HTMLInputElement>('Search slices'), 'eng');
  expect(summary()?.textContent).toContain('Showing 1 of 10 slices');
  await click(byLabel('Remove search filter eng'));
  expect(rowTitles()).toEqual([RUNNING, RETRY]);
  await click(button('Clear all'));
  expect(summary()).toBeUndefined();
});
test('filter-sheet: at 390px the Roadmap lists its milestones, a milestone drills into its own page with Build ready as the footer, and the header Filter icon opens a form sheet', async () => {
  window.matchMedia = PHONE;
  try {
    const screen = await render();
    expect(document.querySelector('[role="status"]')).toBeNull(); // main tests are not in the phone header
    expect(document.querySelector('[aria-label="Search slices"]')).toBeNull();
    expect(rowTitles()).toEqual([]);
    // phone-work-header / phone-rows: no full-width switcher, no dot grid, thin bar with its count, quiet Build ready
    expect(document.querySelector('[aria-label="Milestones shown"]')).toBeNull();
    expect(byLabel('Filter')).not.toBeNull();
    expect(document.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(document.body.textContent).toMatch(/\d+\/\d+ complete/);
    expect(document.body.textContent).toMatch(/Build ready · \d+/);
    await click(byLabel('Search milestones'));
    await type(byLabel<HTMLInputElement>('Search milestones'), 'zzz-none');
    expect(document.body.textContent).toContain('No milestones match');
    await click(byLabel('Close search'));
    expect(byLabel('Search milestones')).not.toBeNull();
    // archived-in-sheet: Archived switches from the Filter sheet; the dot and quiet line show while it is on
    await click(byLabel('Filter'));
    await click(pick('Archived'));
    await click(button('Done', dialog() as HTMLElement));
    expect(byLabel('Filter, 1 on')).not.toBeNull();
    expect(document.body.textContent).toContain('Showing archived milestones');
    await click(byLabel('Filter, 1 on'));
    await click(pick('Active'));
    await click(button('Done', dialog() as HTMLElement));
    expect(document.body.textContent).not.toContain('Showing archived milestones');
    const milestoneRow = (text: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find((each) => each.textContent?.includes(text)) as HTMLElement;

    await click(milestoneRow('Work screen'));
    // Held until the closed Filter sheet's own history step lands.
    await act(() => vi.waitFor(() => expect(window.location.hash).toBe(`#/p/p1/work?milestone=${M1}`)));
    expect(document.querySelector('h1')?.textContent).toBe('M6');
    expect(Array.from(document.querySelectorAll('h2')).map((each) => each.textContent)).toEqual(['Work screen']);
    expect(document.querySelector('[data-slot="flat-list"]')?.parentElement?.className).not.toMatch(/(?:^|\s)p-4(?:\s|$)/);
    expect(rowTitles()).toEqual([MERGED, READY, BLOCKED, RUNNING, QUEUED, GATE, DECIDE, STOPPED, QUOTA, RETRY]);
    // stacked rows open the slice and take no in-place action
    expect(card(READY).querySelector('button')).toBeNull();
    await click(button('Build ready · 2'));
    expect(screen.calls('pipeline.build')).toEqual([{ target: 'ready', milestoneId: M1 }]);

    // tapping a slice pushes a full-screen DrillPage with short place in TopBar and gate Approve inline (no dialog sheet)
    await click(pressable(GATE));
    expect(window.location.hash).toBe(`#/p/p1/work?milestone=${M1}&slice=${GATE}`);
    expect(dialog()).toBeNull();
    expect(document.querySelector('h1')?.textContent).toBe('M6 · 06');
    expect(document.querySelectorAll('[data-slot="detail-header"] h2')).toHaveLength(1);
    await screen.answer('roadmap.item', { title: 'Gate card', plan: '' });
    await screen.show('slice', { ...DETAIL, sliceId: GATE, state: 'active', ...hold('waiting_owner') });
    expect(detailHeader()?.textContent).toBe('Gate cardFeature·Ready for review');
    await click(button('Approve & continue'));
    expect(screen.calls('pipeline.resolve')).toEqual([{ of: 'gate', sliceId: GATE, approve: true }]);
    const popToM1 = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
    await click(byLabel('Back to M6'));
    expect(rowTitles()).toHaveLength(10);
    await act(() => popToM1);
    expect(window.location.hash).toBe(`#/p/p1/work?milestone=${M1}`);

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
    const popToWork = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
    await click(byLabel('Back to Roadmap'));
    expect(rowTitles()).toEqual([]);
    await act(() => popToWork);
    expect(window.location.hash).toBe('#/p/p1/work');

    // a Lead Chat link highlighting a completed slice opens its milestone page with that row lit
    go(workHref({ sliceIds: [MERGED], milestoneIds: [M1] }, 'p1'));
    expect(card(MERGED).hasAttribute('data-highlighted')).toBe(true);

    await screen.show('plan', { milestones: [] });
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
    expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/Couldn't detach Architect.*Something went wrong on Relay’s side\./);
  } finally {
    delete (window as Partial<Window>).matchMedia;
  }
});
const TICKET = { source: 'relay-local', namespace: '', remoteId: 'LOCAL-12' };
const ITEM_HASH = '#/p/p1/work?item=LOCAL-12&itemSource=relay-local';
const ticketBadge = (within: ParentNode | null = document) => within?.querySelector<HTMLAnchorElement>('a[aria-label="Backlog item LOCAL-12"]') ?? null;

/** Follows a ticket badge to its backlog item's preview, which reads the item from its source. */
async function openTicket(screen: Awaited<ReturnType<typeof render>>, badge: HTMLAnchorElement | null) {
  await click(badge as HTMLAnchorElement);
  expect(window.location.hash).toBe(ITEM_HASH);
  await go(window.location.hash);
  expect(screen.calls('work.get').at(-1)).toEqual({ op: 'read', key: TICKET }); // after the backlog listing every Work screen loads
  await screen.answer('work.get', { op: 'read', detail: { row: { key: TICKET, title: 'Let shoppers save a card', open: true, progress: 'in_progress', updatedAt: null }, body: 'Why it matters', rev: '1' } });
  expect(byLabel('Backlog item LOCAL-12')?.textContent).toContain('Let shoppers save a card');
  expect(document.body.textContent).toContain('In progress');
}

test('desktop: inside the app shell a backlog item keeps its Back to Work control in the top bar', async () => {
  window.history.replaceState(null, '', ITEM_HASH);
  const screen = renderOnWire(<HeaderSlotProvider><HeaderSlotOutlet /><Work projectId="p1" /></HeaderSlotProvider>);
  await screen.answer('work.get', { op: 'fault', fault: { code: 'offline', message: 'Relay Local is offline.' } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Relay Local is offline.');
  await click(byLabel('Back to Work'));
  expect(window.location.hash).toBe('#/p/p1/work');
});

test('a ?slice= deep link opens that slice inline, auto-selects its milestone, and closing it clears only ?slice; a linked plan\'s ticket badge leads to its backlog item', async () => {
  const screen = await render(`#/p/p1/work?slice=${LATER}`);
  const [first, second] = PLAN.milestones as [Plan['milestones'][number], Plan['milestones'][number]];
  await screen.show('plan', { milestones: [first, { ...second, ticket: TICKET }] });
  await screen.show('slice', { ...DETAIL, sliceId: LATER, state: 'planned' });
  expect(dialog()).toBeNull();
  expect(railItem('Cutover').getAttribute('aria-selected')).toBe('true');
  expect(detailHeader()?.textContent).toContain('M7 › 01');
  expect(ticketBadge(detailHeader())?.getAttribute('href')).toBe(ITEM_HASH);
  await click(byLabel('Back to M7 · Cutover'));
  expect(detailHeader()).toBeNull();
  expect(railItem('Cutover').getAttribute('aria-selected')).toBe('true');
  expect(window.location.hash).toBe('#/p/p1/work');
  // only the linked plan carries a badge
  await click(railItem('Work screen'));
  expect(ticketBadge()).toBeNull();
  await click(railItem('Cutover'));
  await openTicket(screen, ticketBadge());
});
test('a GitHub-linked plan\'s badge reads its issue number and opens the issue read from GitHub', async () => {
  const screen = await render();
  const [first] = PLAN.milestones as [Plan['milestones'][number]];
  const issue = { source: 'github', namespace: 'acme/app', remoteId: 'I_kwDOAbc123' };
  const links = () => screen.calls('external.items').findIndex((input) => (input as { op: string }).op === 'links');
  await screen.answer('external.items', { op: 'links', links: [{ linkId: 'l1', remoteId: issue.remoteId, number: 412, title: 'Crash', url: '', sliceId: null, sessionId: null, milestoneId: first.milestoneId }] }, links());
  await screen.show('plan', { milestones: [{ ...first, ticket: issue }] });
  const badge = document.querySelector<HTMLAnchorElement>('a[aria-label="Backlog item #412"]');
  expect(badge?.getAttribute('href')).toBe('#/p/p1/work?item=I_kwDOAbc123&itemSource=github&itemNs=acme%2Fapp');
  await click(badge!);
  await go(window.location.hash);
  // the issue opens over the work, read from GitHub rather than from the project's own backlog
  expect(screen.calls('external.items').at(-1)).toEqual({ op: 'inspect', remoteId: issue.remoteId });
  expect(screen.calls('work.get').some((input) => (input as { op: string }).op === 'read')).toBe(false);
});
test('a ?slice= that is no slice id opens nothing', async () => { await render('#/p/p1/work?slice=not-a-slice'); expect(dialog()).toBeNull(); expect(detailHeader()).toBeNull(); });
test('Roadmap approval targets the selected gate', async () => {
  const screen = await render();
  await click(pressable(GATE));
  await screen.show('slice', { ...DETAIL, sliceId: GATE, state: 'active', ...hold('waiting_owner') });
  expect(dialog()).toBeNull();
  await click(button('Approve & continue'));
  expect(screen.calls('pipeline.resolve')).toEqual([{ of: 'gate', sliceId: GATE, approve: true }]);
});

test('done slices omit checks and tasks counters while planned and in-flight slices keep them', async () => {
  const RELEASED = sid(12);
  const screen = await render();
  await screen.show('plan', {
    milestones: [{
      ...PLAN.milestones[0]!,
      slices: [
        slice(MERGED, 'Contract', { state: 'completed', checks: { met: 2, total: 2 }, tasks: { done: 2, total: 2 }, updatedAt: Date.now() - 2 * HOUR }),
        slice(RELEASED, 'Shipped', { state: 'released', checks: { met: 3, total: 3 }, tasks: { done: 4, total: 4 }, updatedAt: Date.now() - HOUR }),
        slice(READY, 'Screen', { tasks: { done: 1, total: 3 } }),
        slice(RUNNING, 'Engine', { state: 'active', currentStep: 'build', checks: { met: 2, total: 4 }, tasks: { done: 3, total: 3 } }),
      ],
    }],
  });
  expect(card(MERGED).textContent).not.toMatch(/\d+\/\d+ (?:checks|tasks)/);
  expect(card(RELEASED).textContent).not.toMatch(/\d+\/\d+ (?:checks|tasks)/);
  expect(card(READY).textContent).toContain('1/3 tasks');
  expect(card(RUNNING).textContent).toContain('2/4 checks');
  expect(card(RUNNING).textContent).toContain('3/3 tasks');
});

test.each([['desktop', false], ['phone', true]])('zero-slice milestones show calm copy with no progress bar and deduplicate slug codes on %s', async (_where, phone) => {
  const EMPTY = id(103) as MilestoneId;
  if (phone) window.matchMedia = PHONE;
  try {
    const screen = await render();
    await screen.show('plan', {
      milestones: [
        PLAN.milestones[0]!,
        { milestoneId: EMPTY, code: 'side-requests', title: 'Side Requests', purpose: '', status: 'scoped', slices: [] },
      ],
    });
    const row = phone
      ? Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find((each) => each.textContent?.includes('Side Requests'))!
      : railItem('Side Requests');
    expect(row.textContent).toContain('No slices planned');
    expect(row.textContent).not.toContain('0/0 complete');
    expect(row.textContent).not.toContain('side-requests');
    expect(row.querySelector('[role="progressbar"]')).toBeNull();
    expect(document.body.textContent).toContain('M6');
    if (!phone) {
      await click(row);
      const header = document.querySelector('h2')?.parentElement?.parentElement;
      expect(header?.textContent).toContain('No slices planned');
      expect(header?.textContent).not.toContain('side-requests');
      expect(header?.querySelector('[role="progressbar"]')).toBeNull();
    }
  } finally {
    delete (window as Partial<Window>).matchMedia;
  }
});

test('at 390px the milestone list places Build ready in the footer outside the scroll body', async () => {
  window.matchMedia = PHONE;
  try {
    const screen = await render();
    const row = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find((each) => each.textContent?.includes('Work screen'))!;
    const buildAll = button('Build ready · 3');
    const body = row.closest('[data-slot="flat-list"]')?.parentElement;
    expect(body?.className).not.toMatch(/(?:^|\s)p-4(?:\s|$)/);
    expect(body?.contains(buildAll)).toBe(false);
    expect(body?.nextElementSibling?.contains(buildAll)).toBe(true);
    await click(buildAll);
    expect(screen.calls('pipeline.build')).toEqual([{ target: 'ready' }]);
  } finally {
    delete (window as Partial<Window>).matchMedia;
  }
});

const QUICK = sid(50);
const quickTask = { sliceId: QUICK, title: 'Fix a typo', intent: 'Fix a typo', state: 'active', hold: null, nextRetryAt: null, currentStep: 'build', workflowSlug: 'quick', queuedSeq: null, updatedAt: 1, revision: 3, deliveryBranch: null, prNumber: null, prUrl: null, prState: null, landedBranch: null, releaseId: null };
/** The one input of a quick task launcher. */
const launcher = () => byLabel<HTMLInputElement>('What should change?');

test('quick-composer-start: the line builds a standalone task, and a retry sends the same key', async () => {
  const screen = await render();
  await screen.answer('pipeline.tests', { checks: [], command: null, standing: 'unknown', parallel: { enabled: true, collisions: 0 } });
  expect(document.body.textContent).toContain('No project checks are set up. Guardrails still apply');
  type(launcher(), 'Fix a typo');
  await click(button('Build'));
  await screen.fail('pipeline.build', 'Lost');
  await click(button('Build'));
  const [first, second] = screen.calls('pipeline.build') as { target: string; intent: string; requestKey: string }[];
  expect(first).toMatchObject({ target: 'quick', intent: 'Fix a typo' });
  expect(second).toEqual(first);
  expect(launcher().readOnly).toBe(true);
  await screen.answer('pipeline.build', { queued: [QUICK] });
  expect(launcher().value).toBe('');
  expect(window.location.hash).toContain('view=quick');
});

test('quick-list-and-detail / promote-ui-warning: desktop lists it beside the milestones, opens it, and warns before stopping its build', async () => {
  const screen = await render('#/p/p1/work?view=quick');
  await screen.show('quickTasks', { tasks: [quickTask] });
  expect(railItem('Quick tasks').textContent).toContain('1 building');
  expect(ticketBadge(card(QUICK))).toBeNull();
  await click(pressable(QUICK));
  await go(window.location.hash);
  expect(detailHeader()?.textContent).toContain('Quick task');
  await click(byLabel('Back to Quick tasks'));
  await go(window.location.hash);
  await click(button('Promote to milestone', card(QUICK)));
  expect(dialog()?.textContent).toContain('This stops the build and discards unfinished changes.');
  expect(screen.calls('roadmap.promote')).toEqual([]);
  await click(button('Stop and promote'));
  expect(screen.calls('roadmap.promote')).toEqual([{ sliceId: QUICK, revision: 3, stopIfActive: true }]);
  // a task started from a backlog item carries its ticket; the badge leads there without opening the task
  await screen.show('quickTasks', { tasks: [{ ...quickTask, ticket: TICKET }] });
  await openTicket(screen, ticketBadge(card(QUICK)));
});

test('work-rows-live-phase / work-rows-states-mobile: slice rows and quick tasks say the live merge phase, a slot wait first, the sign-off pause, failing checks and "Project checks off"', async () => {
  const railSlice = (sliceId: SliceId, over: object) => ({
    sliceId, milestoneId: M1, milestoneCode: 'M6', milestoneTitle: 'Work screen', title: 'Merging', state: 'active', hold: null, nextRetryAt: null,
    currentStep: 'merge', stepNames: ['build', 'merge'], stepTypes: { build: 'agent', merge: 'merge' }, workflowSlug: 'feature', queuedSeq: null, updatedAt: 0, ...over,
  });
  const merging = { state: 'active', currentStep: 'merge' } as const;
  const screen = await render();
  await screen.show('plan', { milestones: [{ ...PLAN.milestones[0]!, slices: [
    slice(RUNNING, 'Engine', merging),
    slice(QUEUED, 'Tests', merging),
    slice(GATE, 'Gate card', { ...merging, hold: { code: 'owner_requested', reason: 'Confirm these checks before merging: Empty state copy', since: 1 } }),
    slice(STOPPED, 'Halted', { ...merging, hold: { code: 'merge_failed', reason: 'The build still fails its tests after 2 repairs.', since: 1 } }),
  ] }] });
  await screen.show('workRail', { active: [
    railSlice(RUNNING, { mergeActivity: { phase: 'queued', count: 2 }, checksOff: true }),
    railSlice(QUEUED, { mergeActivity: { phase: 'checking' }, waitingFor: 'test_slot' }),
    railSlice(QUICK, { mergeActivity: { phase: 'rebasing' }, checksOff: true }),
  ], queued: [], playbooks: [], gates: [] });
  expect(card(RUNNING).textContent).toContain('Queued behind 2 slices');
  expect(card(RUNNING).textContent).toContain('Project checks off');
  expect(card(QUEUED).textContent).toContain('Waiting for test slot');
  expect(card(QUEUED).textContent).not.toContain('Project checks off');
  expect(card(GATE).textContent).toContain('Needs your sign-off');
  expect(card(GATE).textContent).not.toMatch(/Checks passed|Approve checks|Confirm and merge/);
  expect(card(STOPPED).textContent).toContain('Checks still failing');

  await go('#/p/p1/work?view=quick');
  await screen.show('quickTasks', { tasks: [{ ...quickTask, currentStep: 'merge' }] });
  expect(card(QUICK).textContent).toContain('Rebasing');
  expect(card(QUICK).textContent).not.toContain('Running');
  expect(card(QUICK).textContent).toContain('Project checks off');
});

test('quick-list-and-detail: a phone opens the list as its own page, then the task', async () => {
  vi.stubGlobal('matchMedia', PHONE);
  const screen = await render('#/p/p1/work?view=quick');
  await screen.show('quickTasks', { tasks: [quickTask] });
  await click(pressable(QUICK));
  await go(window.location.hash);
  expect(window.location.hash).toBe(`#/p/p1/work?view=quick&slice=${QUICK}`);
  expect(byLabel('Back to Quick tasks')).not.toBeNull();
});

test.each([['desktop', false], ['phone', true]])('quick-list-and-detail: on %s a notification link to a quick task goes back to the quick task list', async (_where, phone) => {
  if (phone) vi.stubGlobal('matchMedia', PHONE);
  const screen = await render(`#/p/p1/work?slice=${QUICK}`);
  await screen.show('quickTasks', { tasks: [{ ...quickTask, prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', prState: 'open', ticket: TICKET }] });
  await screen.show('slice', { ...DETAIL, sliceId: QUICK, state: 'active' });
  expect(document.body.textContent).toContain('#12');
  expect(ticketBadge(detailHeader())?.getAttribute('href')).toBe(ITEM_HASH);
  await click(byLabel('Back to Quick tasks'));
  await go(window.location.hash);
  expect(window.location.hash).toBe('#/p/p1/work?view=quick');
  expect(card(QUICK)).not.toBeNull();
});

test('a linked slice in neither the plan nor the quick tasks, such as an archived milestone\'s, is not shown as a quick task', async () => {
  const screen = await render(`#/p/p1/work?slice=${sid(60)}`);
  await screen.show('quickTasks', { tasks: [quickTask] });
  expect(railItem('Quick tasks').getAttribute('aria-selected')).toBe('false');
  expect(byLabel('Back to Quick tasks')).toBeNull();
  expect(detailHeader()).not.toBeNull();
});

test('quick-composer-start: a task started from the Archived scope shows in the quick task list', async () => {
  const screen = await render();
  await screen.show('quickTasks', { tasks: [quickTask] });
  await click(seg('Archived'));
  type(launcher(), 'Fix a typo');
  await click(button('Build'));
  await screen.answer('pipeline.build', { queued: [QUICK] });
  await go(window.location.hash);
  expect(railItem('Quick tasks').getAttribute('aria-selected')).toBe('true');
  expect(card(QUICK)).not.toBeNull();
});

test('work-ui-archive-slice: a quick task archives at once, a stopped one only after the workspace warning, with stopIfActive', async () => {
  const screen = await render();
  const stopped = { ...quickTask, sliceId: sid(61), title: 'Halted task', state: 'active' as const, hold: { code: 'stopped' as const, reason: 'stopped', since: 1 } };
  await screen.show('quickTasks', { tasks: [{ ...quickTask, state: 'planned' as const, currentStep: null }, stopped] });
  await click(railItem('Quick tasks'));
  await click(button('Archive', card(QUICK)));
  expect(screen.calls('roadmap.archiveSlice')).toEqual([{ sliceId: QUICK, archived: true }]);
  await screen.answer('roadmap.archiveSlice', { ok: true });
  await click(button('Archive', card(stopped.sliceId)));
  expect(screen.calls('roadmap.archiveSlice')).toHaveLength(1);
  expect(dialog()?.textContent).toContain('discards its unfinished workspace');
  await click(button('Stop and archive', dialog() as HTMLElement));
  expect(screen.calls('roadmap.archiveSlice').at(-1)).toEqual({ sliceId: stopped.sliceId, archived: true, stopIfActive: true });
});

test('work-ui-restore-slice: the Archived scope lists archived slices and quick tasks, and Restore brings one back and reads again', async () => {
  const screen = await render();
  await click(seg('Archived'));
  await screen.answer('roadmap.get', { milestones: [], archivedSlices: [{ ...slice(LATER, 'Migrate', { archivedAt: Date.now() - HOUR }), milestoneId: M2 }], archivedQuickTasks: [slice(QUICK, 'Fix a typo', { archivedAt: Date.now() - HOUR })] });
  expect(byLabel('Archived slices').textContent).toContain('Migrate');
  await click(button('Restore', byLabel('Archived quick tasks')));
  expect(screen.calls('roadmap.archiveSlice')).toEqual([{ sliceId: QUICK, archived: false }]);
  await screen.answer('roadmap.archiveSlice', { ok: true });
  expect(screen.calls('roadmap.get')).toHaveLength(2);
});

test('m205-backlog-ui-flows: Backlog sits above In progress, creates inline only when the source can edit, and a double-click starts once', async () => {
  const screen = await render('#/p/p1/work', false, { ...EMPTY_BACKLOG, canEdit: true, rows: [itemRow()] });
  const backlog = byLabel('Backlog');
  expect(backlog.compareDocumentPosition(railItem('Quick tasks')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await click(button('New item', backlog));
  type(byLabel<HTMLInputElement>('Item title'), 'Email on price drop');
  await click(button('Add', backlog));
  expect(screen.calls('work.act')).toEqual([{ op: 'create', title: 'Email on price drop' }]);
  await screen.answer('work.act', { op: 'saved', detail: { row: itemRow({ title: 'Email on price drop' }), body: '', rev: '1' } });
  expect(screen.calls('work.get')).toHaveLength(2);

  await click(itemRow$(backlog));
  await screen.answer('work.get', { op: 'read', detail: { row: itemRow(), body: 'Tick save at checkout.', rev: '7' } });
  const quick = Array.from((dialog() as HTMLElement).querySelectorAll<HTMLElement>('[role="button"]')).find((each) => each.textContent?.startsWith('Quick task')) as HTMLElement;
  await click(quick);
  await click(quick);
  const [started] = screen.calls('work.act').slice(1) as { op: string; requestId: string }[];
  expect(screen.calls('work.act')).toHaveLength(2);
  expect(started).toEqual({ op: 'quick', key: ITEM, requestId: started?.requestId, intent: 'Save a card\n\nTick save at checkout.', title: 'Save a card' });
  await screen.answer('work.act', { op: 'started', started: { linkId: 'l1', kind: 'quick', sliceId: QUICK, sessionId: null, milestoneId: null, repeated: false } });
  const linked = byLabel('Started as');
  expect(linked.textContent).toContain('In progress');
  expect(dialog()?.textContent).not.toContain('Break into a Plan');
  await click(button('Open', linked));
  expect(dialog()).toBeNull();
  expect(window.location.hash).toContain(`slice=${QUICK}`);
});

/** Opens the item's preview and answers its read. */
async function openItem(screen: Awaited<ReturnType<typeof render>>, body: string) {
  await click(itemRow$(byLabel('Backlog')));
  await screen.answer('work.get', { op: 'read', detail: { row: itemRow(), body, rev: '7' } });
}
const startChoice = (label: string) => Array.from((dialog() as HTMLElement).querySelectorAll<HTMLElement>('[role="button"]')).find((each) => each.textContent?.startsWith(label)) as HTMLElement;

test('m205-backlog-ui-flows: Break into a Plan sends a plan the engine accepts, and Prototype opens a chat, pairs it, then tells it the item', async () => {
  const screen = await render('#/p/p1/work', false, { ...EMPTY_BACKLOG, rows: [itemRow()] });
  await openItem(screen, '## Steps\nTick save at checkout.');
  await click(startChoice('Break into a Plan'));
  const [plan] = screen.calls('work.act') as { op: string; milestoneTitle: string; slices: { title: string; plan: string }[] }[];
  expect(plan).toMatchObject({ op: 'plan', key: ITEM, milestoneTitle: 'Save a card', slices: [{ title: 'Save a card' }] });
  expect(validatePlan(plan?.slices[0]?.plan ?? '')).toMatchObject({ ok: true, checks: 1 });
  expect(plan?.slices[0]?.plan).toContain('### Steps');
  await screen.answer('work.act', { op: 'fault', fault: { code: 'unsupported', message: 'Plans are off.' } });
  expect(dialog()?.textContent).toContain('Plans are off.');

  await click(startChoice('Prototype'));
  expect(screen.calls('work.act')).toHaveLength(1);
  const session = id(300);
  await screen.answer('chat.open', { sessionId: session });
  const [, pair] = screen.calls('work.act') as { requestId: string }[];
  expect(pair).toEqual({ op: 'pair', key: ITEM, requestId: pair?.requestId, sessionId: session });
  await screen.answer('work.act', { op: 'started', started: { linkId: 'l2', kind: 'pair', sliceId: null, sessionId: session, milestoneId: null, repeated: false } });
  expect(screen.calls('chat.send')).toEqual([{ kind: 'message', sessionId: session, text: 'Save a card\n\n## Steps\nTick save at checkout.' }]);
  expect(screen.calls('git.workspace')).toEqual([]);
});

test('m205-backlog-ui-flows: Edit saves against the read revision and explains a conflict', async () => {
  const screen = await render('#/p/p1/work', false, { ...EMPTY_BACKLOG, canEdit: true, rows: [itemRow()] });
  await openItem(screen, 'Tick save at checkout.');
  await click(button('Edit', dialog() as HTMLElement));
  type(byLabel<HTMLInputElement>('Item title'), 'Save a card for later');
  await click(button('Save', dialog() as HTMLElement));
  expect(screen.calls('work.act')).toEqual([{ op: 'edit', key: ITEM, title: 'Save a card for later', body: 'Tick save at checkout.', rev: '7' }]);
  await screen.answer('work.act', { op: 'fault', fault: { code: 'conflict', message: 'stale' } });
  expect(dialog()?.textContent).toContain('This item changed since you opened it.');
});

test('m205-backlog-ui-flows: Open, Started and All filter by the source\'s open state and linked work; a source that cannot edit offers no New item or Edit', async () => {
  const screen = await render('#/p/p1/work', false, { ...EMPTY_BACKLOG, rows: [
    itemRow(),
    itemRow({ key: { ...ITEM, remoteId: 'LOCAL-13' }, title: 'Refunds', progress: 'in_progress' }),
    itemRow({ key: { ...ITEM, remoteId: 'LOCAL-14' }, title: 'Old bug', open: false, progress: 'done' }),
  ] });
  const backlog = byLabel('Backlog');
  const titles = () => Array.from(backlog.querySelectorAll('[data-item]'), (each) => each.getAttribute('data-item'));
  expect(backlog.textContent).toContain('2 open');
  expect(titles()).toEqual(['LOCAL-12', 'LOCAL-13']);
  await click(seg('Started', backlog));
  expect(titles()).toEqual(['LOCAL-13', 'LOCAL-14']);
  await click(seg('All', backlog));
  expect(titles()).toEqual(['LOCAL-12', 'LOCAL-13', 'LOCAL-14']);
  expect(() => button('New item', backlog)).toThrow('no button');
  await openItem(screen, '');
  expect(() => button('Edit', dialog() as HTMLElement)).toThrow('no button');
});

test.each([['desktop', false], ['phone', true]])('m205-backlog-ui-states: on %s an offline source shows a retry while In progress stays usable, and an empty one says so', async (_where, phone) => {
  if (phone) vi.stubGlobal('matchMedia', PHONE);
  const screen = await render('#/p/p1/work', false, { op: 'fault', fault: { code: 'offline', message: 'No connection.' } });
  expect(byLabel('Backlog').textContent).toContain('offline');
  expect(phone ? byLabel('Filter') : card(READY)).not.toBeNull();
  await click(button('Try again', byLabel('Backlog')));
  expect(screen.calls('work.get')).toHaveLength(2);
  await screen.answer('work.get', EMPTY_BACKLOG);
  expect(byLabel('Backlog').textContent).toContain('Nothing in the backlog yet.');
});

test('m205-backlog-ui-states: on a phone the preview opens as a bottom sheet with Edit and the Start choices in reach', async () => {
  vi.stubGlobal('matchMedia', PHONE);
  const screen = await render('#/p/p1/work', false, { ...EMPTY_BACKLOG, canEdit: true, rows: [itemRow()] });
  await openItem(screen, 'Tick save at checkout.');
  const sheet = document.querySelector('[data-slot="sheet-content"]') as HTMLElement;
  expect(sheet.getAttribute('data-side')).toBe('bottom');
  expect(button('Edit', sheet.querySelector('footer') as HTMLElement)).toBeTruthy();
  expect(startChoice('Quick task')).toBeTruthy();
});
