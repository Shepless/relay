// @vitest-environment jsdom
import type { HoldCode, MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test } from 'vitest';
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
  sliceId, title, state: 'planned', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', deps: [], ...over,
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
});

/** Follows a link the way the browser does: the hash changes, then `hashchange` fires. */
const go = (hash: string) => act(() => void ((window.location.hash = hash), window.dispatchEvent(new HashChangeEvent('hashchange'))));

/** Work for project p1 on a fake wire: `show` pushes a view, `fail` refuses the latest call of a name. */
async function render() {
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
    show: (name: string, value: object) =>
      say({ type: 'view.patch', subId: sent.filter((message) => message.view?.name === name).at(-1)?.subId, rev: (rev += 1), view: { name, value } }),
  };
  await screen.show('plan', PLAN);
  await screen.show('baseline', { standing: 'passing', checkedAt: Date.now() - 2 * HOUR });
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
const DETAIL = { hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: null, steps: [], checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false };

test('Roadmap is the first and default tab, and main tests show as a quiet dot, a failing popover that runs them again, or nothing; never as "Baseline"', async () => {
  const screen = await render();
  const tabs = document.querySelector('[role="radiogroup"][aria-label="Work view"]') as HTMLElement;
  expect(Array.from(tabs.children).map((each) => [each.textContent, each.getAttribute('aria-checked')])).toEqual([['Roadmap', 'true'], ['Board', 'false'], ['Releases', 'false']]);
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

  await click(button('Releases'));
  expect(lane('In progress')).toBeNull();
  await screen.show('releases', { releases: [{
    releaseId: 'r1', milestoneId: M1, milestoneCode: 'M6', milestoneTitle: 'Work screen', version: '3.6.0', state: 'awaiting_gate',
    notes: '- Board', notYet: false, notYetNote: null, steps: [], releasedAt: null,
  }] });
  await click(button('Release it'));
  expect(screen.calls('release.decide')).toEqual([{ milestoneId: M1, decision: 'go' }]);

  // a held release is at no gate: it says why it failed and offers only the retry
  await screen.show('releases', { releases: [{
    releaseId: 'r1', milestoneId: M1, milestoneCode: 'M6', milestoneTitle: 'Work screen', version: '3.6.0', state: 'held',
    notes: '- Board', notYet: false, notYetNote: null, steps: [], lastError: 'docker push: denied', releasedAt: null,
  }] });
  expect(document.body.textContent).toContain('Release failed: docker push: denied');
  expect(document.body.textContent).not.toContain('Release it');
  await click(button('Retry release'));
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'milestone', milestoneId: M1 }]);
});

test('Releases offers Dismiss only at the gate or once held, and a running release shows its publish phase', async () => {
  const screen = await render();
  await click(button('Releases'));
  const release = (state: string, publishPhase?: 'build' | 'git' | 'push' | null) => ({
    releaseId: 'r1', milestoneId: M1, milestoneCode: 'M6', milestoneTitle: 'Work screen', version: '3.6.0', state,
    notes: '', notYet: false, notYetNote: null, steps: [], releasedAt: state === 'released' ? 5 : null, ...(publishPhase === undefined ? {} : { publishPhase }),
  });
  const status = () => document.querySelector('[aria-label="M6 · Work screen"] [role="status"]')?.textContent ?? null;
  const hasDismiss = () => Array.from(document.querySelectorAll('button')).some((each) => each.textContent?.trim() === 'Dismiss');

  await screen.show('releases', { releases: [release('awaiting_gate')] });
  expect([hasDismiss(), status()]).toEqual([true, null]);
  await click(button('Dismiss'));
  expect([button('Release it').disabled, button('Dismiss').disabled]).toEqual([true, true]);
  expect(screen.calls('release.decide')).toEqual([{ milestoneId: M1, decision: 'dismiss' }]);
  await screen.fail('release.decide', 'already dismissed');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('already dismissed');
  expect([button('Release it').disabled, button('Dismiss').disabled]).toEqual([false, false]);

  await screen.show('releases', { releases: [{ ...release('held', 'push'), lastError: 'docker push: denied' }] });
  expect([hasDismiss(), status()]).toEqual([true, null]);
  await click(button('Dismiss'));
  expect([button('Retry release').disabled, button('Dismiss').disabled]).toEqual([true, true]);
  expect(screen.calls('release.decide')).toEqual([{ milestoneId: M1, decision: 'dismiss' }, { milestoneId: M1, decision: 'dismiss' }]);

  const phases: [('build' | 'git' | 'push' | null), string | null][] = [['build', 'Building image…'], ['git', 'Tagging & pushing git…'], ['push', 'Pushing image…'], [null, null]];
  for (const [phase, label] of phases) {
    await screen.show('releases', { releases: [release('running', phase)] });
    expect([hasDismiss(), status()]).toEqual([false, label]);
  }
  await screen.show('releases', { releases: [release('pending')] });
  expect([hasDismiss(), status()]).toEqual([false, null]);
  await screen.show('releases', { releases: [release('released')] });
  expect(hasDismiss()).toBe(false);
});

test('the Roadmap rail picks a milestone whose two-line rows carry both badges, act in place and open slices', async () => {
  const screen = await render();
  const nav = document.querySelector('nav[aria-label="Milestones"]') as HTMLElement;
  expect(nav.querySelector('[aria-current="true"]')?.textContent).toContain('1/10 merged');
  expect(document.querySelector('section h2')?.textContent).toBe('Work screen');
  expect(document.querySelector('[aria-label="Milestone"]')).not.toBeNull();
  // plain `#/work` highlights nothing and offers nothing to clear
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
  expect(dialog()?.querySelector('nav[aria-label="Breadcrumb"]')?.textContent).toBe('M604');
  await click(button('Close', dialog() as HTMLElement));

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
  go('#/work');
  await render();
  await click(button('Board'));
  const HIGHLIGHT = 'border-primary/50 bg-primary/8 ring-1 ring-primary/30';
  const highlighted = () => Array.from(document.querySelectorAll('[data-highlighted]')).map((each) => each.getAttribute('data-slice') ?? each.textContent?.slice(0, 2));
  const railItem = (code: string) => Array.from(document.querySelectorAll('nav[aria-label="Milestones"] button')).find((each) => each.textContent?.startsWith(code)) as HTMLElement;

  // two slices of M1 and M1 itself: only those, the other five slices and M2 stay plain
  go(workHref({ sliceIds: [READY, RUNNING], milestoneIds: [M1] }));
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
  go(workHref({ sliceIds: [LATER], milestoneIds: [M2] }));
  expect(document.querySelector('section h2')?.textContent).toBe('Cutover');
  expect(highlighted()).toEqual(['M7', LATER]);
  expect(railItem('M6').className).not.toContain('ring-primary/30');

  await click(button('Clear highlight'));
  expect(window.location.hash).toBe('#/work');
  act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
  expect(highlighted()).toEqual([]);
  expect(card(LATER).className).not.toContain('ring-primary/30');
  expect(document.body.textContent).not.toContain('Clear highlight');
  expect(document.querySelector('section h2')?.textContent).toBe('Cutover');
});
