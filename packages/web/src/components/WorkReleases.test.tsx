// @vitest-environment jsdom
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import type { MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { WorkReleases } from './WorkReleases';
import { slicesWord } from './release-train';
type Release = RpcOutput<'release.list'>['releases'][number];
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [M6, M5, M7] = [id(100), id(101), id(102)] as [MilestoneId, MilestoneId, MilestoneId];
const release = (over: Partial<Release> = {}): Release => ({
  releaseId: 'rel-6', milestoneId: M6, milestoneCode: 'M6', milestoneTitle: 'Work screen', version: '3.6.0', state: 'awaiting_gate',
  notes: '## Highlights\n- Calm releases', notYet: false, notYetNote: null, commitId: 'abcdef1234567890', releasedAt: null, updatedAt: Date.now() - 7_200_000,
  steps: [{ name: 'notes', type: 'notes', status: 'succeeded' }, { name: 'gate', type: 'gate', status: 'waiting' }, { name: 'publish', type: 'publish', status: 'pending' }],
  ...over,
});
const SHIPPED = release({ releaseId: 'rel-5', milestoneId: M5, milestoneCode: 'M5', milestoneTitle: 'Settings', version: '3.5.0', state: 'released', commitId: null, releasedAt: Date.now() - 3_600_000 });
afterEach(() => { unmountPages(); vi.useRealTimers(); delete (window as { matchMedia?: unknown }).matchMedia; });

function render() {
  return renderOnWire(<WorkReleases projectId="p1" />);
}
const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('button'));
const button = (text: string) => {
  const found = buttons().find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (element: Element) => act(() => (element as HTMLElement).click());
/** Opens a `⋯` menu the way a keyboard does (Radix opens on pointer down or Enter, never on a bare click). */
const openMenu = () => act(() => void button('More release actions').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const menuItem = (text: string) => Array.from(document.querySelectorAll('[role="menuitem"]')).find((each) => each.textContent?.startsWith(text));
const openCard = () => click(document.querySelector('[data-release] [role="button"]') as Element);
const tab = (name: string) => act(() => void buttons().find((each) => each.getAttribute('role') === 'tab' && each.textContent?.startsWith(name))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
const drawerButton = (name: string) => buttons().find((each) => each.closest('[role="dialog"]') && each.textContent?.trim() === name) as HTMLButtonElement;
const sections = () => Array.from(document.querySelectorAll('section'));
const RUNNING = (over: Partial<Release> = {}) => release({ releaseId: 'rel-7', milestoneId: M7, milestoneCode: 'M7', milestoneTitle: 'Next', version: '3.7.0', state: 'running', publishPhase: 'push', ...over });
test('the releases view leaves loading for an empty page and replaces stale data on a read failure', async () => {
  const screen = render();
  expect(document.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
  await screen.show('releases', { releases: [] });
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(document.querySelector('[data-empty-state="page"]')).not.toBeNull();
  await screen.show('releases', { releases: [release()] });
  expect(button('Release 3.6.0').disabled).toBe(false);
  await screen.failView('releases', 'engine unavailable');
  expect(document.querySelector('[data-empty-state="page"][role="alert"]')?.textContent).toContain('engine unavailable');
  expect(document.querySelector('[data-release]')).toBeNull();
});

test('the gate goes, holds back with a note, or dismisses from the menu, and a failed release retries', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release()] });
  await click(button('Release 3.6.0'));
  expect(button('Release 3.6.0').getAttribute('aria-busy')).toBe('true');
  expect(button('Not yet').disabled).toBe(true);
  expect(button('More release actions').disabled).toBe(true);
  await screen.fail('release.decide', 'tag already exists');
  await click(button('Not yet'));
  change(document.querySelector('textarea') as HTMLElement, '  After the demo ');
  await openCard();
  expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe('  After the demo ');
  change(document.querySelector('[role="dialog"] textarea') as HTMLElement, '  After the demo today ');
  await click(button('Close'));
  await click(button('Hold it back'));
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { releases: [release({ notYet: true, notYetNote: 'After the demo today' })] });
  await openMenu();
  await click(menuItem('Dismiss 3.6.0') as Element);
  expect(button('Release 3.6.0').disabled).toBe(true);
  await screen.fail('release.decide', 'already dismissed');
  expect([document.querySelector('[role="alert"]')?.textContent, button('Release 3.6.0').disabled]).toEqual(['already dismissed', false]);
  await click(button('Release 3.6.0'));
  expect(screen.calls('release.decide')).toEqual([
    { milestoneId: M6, decision: 'go' },
    { milestoneId: M6, decision: 'notYet', note: 'After the demo today' },
    { milestoneId: M6, decision: 'dismiss' },
    { milestoneId: M6, decision: 'go' },
  ]);
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { releases: [release({ state: 'held', lastError: 'docker push: denied' })] });
  await openCard();
  await click(drawerButton('Retry'));
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'milestone', milestoneId: M6 }]);
  await screen.answer('pipeline.retry', { ok: true });
  await screen.show('releases', { releases: [release({ releaseId: 'rel-train', milestoneId: null, state: 'held', lastError: 'check failed' })] });
  await openCard();
  await click(drawerButton('Retry'));
  expect(screen.calls('release.decide').at(-1)).toEqual({ releaseId: 'rel-train', decision: 'retry' });
});
const change = (field: HTMLElement, value: string) => act(() => {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});
const TRAIN = {
  targetBranch: 'main',
  slices: [
    { sliceId: id(1) as SliceId, milestoneId: M6, milestoneCode: 'M6', milestoneTitle: 'Work screen', title: 'Board', commitId: 'b4780de1111' },
    { sliceId: id(2) as SliceId, milestoneId: M7, milestoneCode: 'M7', milestoneTitle: 'Next', title: 'Usage card', commitId: null },
  ],
  milestones: [
    { milestoneId: M6, code: 'M6', title: 'Work screen', readyCount: 1, totalCount: 1, complete: true },
    { milestoneId: M7, code: 'M7', title: 'Next', readyCount: 1, totalCount: 3, complete: false },
  ],
};
test('a train ready to cut lists its slices by milestone and cuts with the chosen version; a refusal shows', async () => {
  const screen = render();
  await screen.show('releases', { train: TRAIN, releases: [SHIPPED] });
  const card = sections()[0] as HTMLElement;
  expect(card.textContent).toContain('2 slices acrossM6 · 1M7 · 1');
  await click(button('Show 2 slices'));
  expect(card.querySelector('code')?.textContent).toBe('b4780de');
  await click(button('Cut release'));
  expect(button('Cut release').getAttribute('aria-busy')).toBe('true');
  expect(button('Custom').disabled).toBe(true);
  expect(screen.calls('release.cut')).toEqual([{ title: 'v3.6.0' }]);
  await screen.fail('release.cut', 'a release is already open');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('a release is already open');
  await click(button('Patch v3.5.1'));
  await click(button('Major v4.0.0'));
  await click(button('Custom'));
  expect(button('Cut release').disabled).toBe(true); // a custom tag must be written
  change(document.querySelector('input[aria-label="Custom tag"]') as HTMLElement, ' v3.6.0-rc.1 ');
  await click(button('Cut release'));
  expect(screen.calls('release.cut').at(-1)).toEqual({ title: 'v3.6.0-rc.1' });
});
test('once a release is open the next train is a strip with Cut release disabled, and an empty train shows no card', async () => {
  const screen = render();
  await screen.show('releases', { train: TRAIN, releases: [RUNNING({ publishPhase: null })] });
  await openCard();
  expect(Array.from(document.querySelectorAll('[role="tab"]'), (each) => each.textContent?.trim())).toEqual(['Overview', 'Slices', 'Changes']);
  expect(buttons().some((each) => each.textContent?.trim() === 'Edit')).toBe(false); // notes stay locked while running
  expect(button('Cut release').disabled).toBe(true);
  expect(button('Abort release').disabled).toBe(false); // still verifying: nothing pushed yet
  await click(button('Abort release'));
  expect(screen.calls('release.decide')).toEqual([{ milestoneId: M7, decision: 'abort' }]);
  expect(button('Abort release').disabled).toBe(true);
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { train: { ...TRAIN, slices: [], milestones: [] }, releases: [SHIPPED] });
});
test('Overview hosts the notes editor, contributing milestones and icon-only SHA copy, keeping failures visible across tabs', async () => {
  const screen = render();
  const milestones = [
    { milestoneId: M6, code: 'M6', title: 'Work screen', sliceCount: 2, released: true },
    { milestoneId: M7, code: 'M7', title: 'Next', sliceCount: 1, released: false },
  ];
  await screen.show('releases', { releases: [release({ milestoneId: null, milestones, notesSource: 'agent', notesModel: 'claude-sonnet-5-5' })] });
  await screen.show('releases', { releases: [release({ milestoneId: null, milestones, notes: '## Updated externally', notesSource: 'agent', notesModel: 'claude-sonnet-5-5' })] });
  await openCard();
  expect(Array.from(document.querySelectorAll('[role="tab"]'), (each) => each.textContent?.trim())).toEqual(['Overview', 'Slices', 'Changes']);
  expect(button('Copy commit SHA').textContent?.trim()).toBe('');
  expect(Array.from(document.querySelectorAll('ul[aria-label="Contributing milestones"] li'), (row) => row.textContent)).toEqual([
    'M6 · Work screen · 2 slices · milestone complete',
    'M7 · Next · 1 slice',
  ]);
  await click(button('Edit'));
  expect((document.querySelector('textarea[aria-label="Release notes markdown"]') as HTMLTextAreaElement).value).toBe('## Updated externally');
  expect(button('Save notes').disabled).toBe(true); // nothing changed yet
  change(document.querySelector('textarea[aria-label="Release notes markdown"]') as HTMLElement, '## Mine');
  await click(button('Close'));
  await openCard();
  await click(button('Save notes'));
  expect(screen.calls('release.editNotes')).toEqual([{ releaseId: 'rel-6', notes: '## Mine' }]);
  expect(button('Save notes').getAttribute('aria-busy')).toBe('true');
  await tab('Slices');
  const releaseButtons = buttons().filter((each) => each.textContent?.trim() === 'Release 3.6.0');
  expect(releaseButtons.map((each) => each.disabled)).toEqual([true, true]);
  await screen.fail('release.editNotes', 'release already published');
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe('release already published');
  expect(drawerButton('Release 3.6.0').disabled).toBe(false);
  await tab('Overview');
  expect(button('Save notes').disabled).toBe(false);
  await click(drawerButton('Not yet'));
  await click(button('Hold it back'));
  expect(button('Hold it back').getAttribute('aria-busy')).toBe('true');
  expect(button('Save notes').disabled).toBe(true);
  expect(button('Save notes').hasAttribute('aria-busy')).toBe(false);
  await screen.answer('release.decide', { ok: true });
  expect(button('Save notes').disabled).toBe(false);
  await screen.show('releases', { releases: [release({ milestoneId: null, milestones, notes: '## Mine', notesSource: 'owner' })] });
  await click(drawerButton('Release 3.6.0'));
  expect(screen.calls('release.decide')).toEqual([{ releaseId: 'rel-6', decision: 'notYet' }, { releaseId: 'rel-6', decision: 'go' }]);
});
test('Slices distinguishes a pending or failed plan from a successful lookup', async () => {
  const screen = render();
  await screen.show('releases', { releases: [RUNNING({ sliceCount: 1 })] });
  await openCard();
  await tab('Slices');
  expect(document.querySelector('[role="dialog"] [aria-busy="true"]')).not.toBeNull();
  await screen.failView('plan', 'Plan unavailable');
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('Plan unavailable');
});
test('an unpinned milestone release counts and lists only completed slices still available to publish', async () => {
  const screen = render();
  const train = RUNNING({ milestoneId: null, milestoneCode: null, sliceCount: 3 });
  await screen.show('releases', { releases: [release({ sliceCount: 0 }), train, { ...SHIPPED, milestoneId: M6, milestoneCode: 'M6', sliceCount: 0 }] });
  await openCard();
  const completed = { state: 'completed', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [] };
  const available = ['Board', 'Roadmap'];
  await screen.show('plan', { milestones: [{
    milestoneId: M6, code: 'M6', title: 'Work screen', purpose: '', status: 'active',
    slices: [
      ...available.map((title, i) => ({ ...completed, sliceId: id(i), title })),
      { ...completed, sliceId: id(3), title: 'Pending', state: 'planned' },
      { ...completed, sliceId: id(4), title: 'Pinned', releaseId: train.releaseId },
    ],
  }] });
  await tab('Slices');
  const [open, inFlight, shipped] = Array.from(document.querySelectorAll('[data-release] [role="button"]'));
  expect(open?.textContent).toContain(slicesWord(available.length));
  expect(inFlight?.textContent).toContain(slicesWord(3));
  expect(shipped?.textContent).toContain(slicesWord(0));
  expect(shipped?.textContent).not.toContain('Released');
  expect(shipped?.getAttribute('data-kind')).toBeNull();
  expect(Array.from(document.querySelectorAll('[role="list"][aria-label="Included slices"] [role="listitem"]'), (row) => row.textContent)).toEqual([
    'M6 · 01BoardFeature',
    'M6 · 02RoadmapFeature',
  ]);
});
test('Slices renders every slice beyond 8 with its roadmap code and opens SliceSlideOver on click', async () => {
  const screen = render();
  const base = { state: 'released', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'bugfix', releaseId: 'rel-6', deps: [] };
  const m6Slices = Array.from({ length: 8 }, (_, i) => ({ ...base, sliceId: id(10 + i) as SliceId, title: `Slice ${i + 1}`, workflowSlug: i === 0 ? 'feature' : 'bugfix' }));
  const sideSlices = [
    { ...base, sliceId: id(20) as SliceId, title: 'Side fix one' },
    { ...base, sliceId: id(21) as SliceId, title: 'Side fix two' },
  ];
  await screen.show('releases', { releases: [release({ sliceCount: 10 })] });
  await screen.show('plan', {
    milestones: [
      { milestoneId: M6, code: 'M6', title: 'Work screen', purpose: '', status: 'active', slices: m6Slices },
      { milestoneId: M7, code: 'side-requests', title: 'Side requests', purpose: '', status: 'active', slices: sideSlices },
    ],
  });
  await openCard();
  await tab('Slices');
  const rows = Array.from(document.querySelectorAll('[role="list"][aria-label="Included slices"] [role="listitem"]'));
  expect(rows).toHaveLength(10);
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('more');
  expect(rows[0]?.textContent).toBe('M6 · 01Slice 1Feature');
  expect(rows[7]?.textContent).toBe('M6 · 08Slice 8Bug fix');
  expect(rows[8]?.textContent).toBe('01Side fix oneBug fix');
  expect(rows[9]?.textContent).toBe('02Side fix twoBug fix');
  await click(rows[0]?.querySelector('[role="button"]') as Element);
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2);
  expect(screen.calls('roadmap.item')).toEqual([{ target: 'slice', sliceId: id(10) }]);
});
test('Changes loads on demand, stays open through shipping and Esc focuses the moved card', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const screen = render();
  await screen.show('releases', { releases: [RUNNING(), SHIPPED] });
  document.querySelector<HTMLElement>('[data-release] [role="button"]')?.focus();
  await openCard();
  expect(screen.calls('git.diff')).toEqual([]);
  await tab('Changes');
  await screen.show('releases', { releases: [SHIPPED, RUNNING({ state: 'released' })] });
  expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Changes');
  expect(screen.calls('git.diff')).toEqual([{ target: 'release', releaseId: 'rel-7' }]);
  act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  act(() => vi.runOnlyPendingTimers());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(document.querySelectorAll('[data-release] [role="button"]')[1]);
});
test('active cards omit duplicate heading statuses, keep phase/held/failed cues and use rounded-md action buttons', async () => {
  const screen = render();
  await screen.show('releases', {
    releases: [
      release({ releaseId: 'rel-gate' }),
      RUNNING({ releaseId: 'rel-push', publishPhase: 'push' }),
      RUNNING({ releaseId: 'rel-bare', publishPhase: null }),
      release({ releaseId: 'rel-notyet', notYet: true }),
      release({ releaseId: 'rel-fail', state: 'held', lastError: 'push failed' }),
      { ...SHIPPED, releaseId: 'rel-shipped', commitId: '0e5a111abcdef' },
    ],
  });
  const card = (releaseId: string) => document.querySelector(`[data-release="${releaseId}"]`)?.textContent ?? '';
  expect(card('rel-gate')).not.toContain('Awaiting you');
  expect(card('rel-push')).toContain('Pushing image…');
  expect(card('rel-bare')).not.toContain('Releasing');
  expect(card('rel-notyet')).toContain('Held');
  expect(card('rel-fail')).toContain('Failed');
  expect(card('rel-shipped')).toContain('0e5a111');
  expect(card('rel-shipped')).not.toContain('Released');
  for (const label of ['Release 3.6.0', 'Not yet', 'Retry']) {
    expect(button(label).className).not.toContain('rounded-full');
  }
  const shippedRow = document.querySelector<HTMLElement>('[data-release="rel-shipped"] [role="button"]');
  click(shippedRow as Element);
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
});
const planItem = (over: Partial<NonNullable<Release['publishPlan']>['items'][number]> = {}): NonNullable<Release['publishPlan']>['items'][number] => ({
  id: 'primary', label: 'App', image: 'acme/app', tags: ['3.6.0'], included: true, defaultIncluded: true, reason: 'primary', defaultReason: 'primary',
  locked: true, hasVerify: false, probeStatus: 'exists', probeError: null, ...over,
});
test('the primary image is locked, companions can be toggled and failed probes retried', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release()] });
  const worker = planItem({ id: 'worker', label: 'Worker', image: 'acme/worker', reason: 'unchanged', defaultReason: 'unchanged', locked: false, included: false, defaultIncluded: false, probeStatus: 'error', probeError: 'registry timed out' });
  await screen.show('releases', { releases: [release({ publishPlan: { computedAt: 1, baseCommitId: null, headCommitId: 'abcdef1', items: [planItem(), worker] } })] });
  await openCard();
  const switches = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
  expect(switches.map((each) => each.disabled)).toEqual([true, false]);
  expect(document.body.textContent).toContain('could not be checked for Worker: registry timed out');
  await click(switches[1] as Element);
  expect(button('Retry probe').disabled).toBe(true);
  expect(button('Retry probe').hasAttribute('aria-busy')).toBe(false);
  await tab('Slices');
  expect(drawerButton('Release 3.6.0').disabled).toBe(true);
  await screen.fail('release.decide', 'Image selection refused');
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('Image selection refused');
  await tab('Overview');
  expect(document.body.textContent).toContain('Image selection refused');
  await click(drawerButton('Not yet'));
  const reason = () => document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
  change(reason(), 'Check registry');
  await click(button('Retry probe'));
  expect(button('Retry probe').getAttribute('aria-busy')).toBe('true');
  expect(button('Hold it back').disabled).toBe(true);
  expect(button('Hold it back').hasAttribute('aria-busy')).toBe(false);
  expect(screen.calls('release.decide')).toEqual([ { releaseId: 'rel-6', decision: 'set_images', imageOverrides: { worker: true } }, { releaseId: 'rel-6', decision: 'reprobe' }]);
  await screen.answer('release.decide', { ok: true });
  expect(button('Hold it back').disabled).toBe(false);
  expect(reason().value).toBe('Check registry');
  await screen.show('releases', { releases: [release({ state: 'held', lastError: 'no plan', imagesUnchecked: true })] });
  await click(button('Reprobe'));
  expect(button('Reprobe').getAttribute('aria-busy')).toBe('true');
  expect(screen.calls('release.decide').at(-1)).toEqual({ releaseId: 'rel-6', decision: 'reprobe' });
});
