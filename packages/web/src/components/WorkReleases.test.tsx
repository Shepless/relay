// @vitest-environment jsdom
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import type { MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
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
afterEach(() => { unmountPages(); delete (window as { matchMedia?: unknown }).matchMedia; });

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
const openCard = () => click(document.querySelector('[data-kind="release"]') as Element);
const sections = () => Array.from(document.querySelectorAll('section'));
const RUNNING = (over: Partial<Release> = {}) => release({ releaseId: 'rel-7', milestoneId: M7, milestoneCode: 'M7', milestoneTitle: 'Next', version: '3.7.0', state: 'running', publishPhase: 'push', ...over });
test('the gate goes, holds back with a note, or dismisses from the menu, and a failed release retries', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release()] });
  await click(button('Not yet'));
  expect(document.querySelector('[data-kind="release"]')?.getAttribute('aria-expanded')).toBe('false');
  act(() => {
    const note = document.querySelector('textarea') as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, '  After the demo ');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(button('Hold it back'));
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { releases: [release({ notYet: true, notYetNote: 'After the demo' })] });
  await openMenu();
  await click(menuItem('Dismiss 3.6.0') as Element);
  expect(button('Release 3.6.0').disabled).toBe(true);
  await screen.fail('release.decide', 'already dismissed');
  expect([document.querySelector('[role="alert"]')?.textContent, button('Release 3.6.0').disabled]).toEqual(['already dismissed', false]);
  await click(button('Release 3.6.0'));
  expect(screen.calls('release.decide')).toEqual([
    { milestoneId: M6, decision: 'notYet', note: 'After the demo' },
    { milestoneId: M6, decision: 'dismiss' },
    { milestoneId: M6, decision: 'go' },
  ]);
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { releases: [release({ state: 'held', lastError: 'docker push: denied' })] });
  await click(button('Retry'));
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'milestone', milestoneId: M6 }]);
  await screen.answer('pipeline.retry', { ok: true });
  await screen.show('releases', { releases: [release({ releaseId: 'rel-train', milestoneId: null, state: 'held', lastError: 'check failed' })] });
  await click(button('Retry'));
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
  expect(buttons().some((each) => each.textContent?.trim() === 'Edit')).toBe(false); // notes stay locked while running
  expect(button('Cut release').disabled).toBe(true);
  expect(button('Abort release').disabled).toBe(false); // still verifying: nothing pushed yet
  await click(button('Abort release'));
  expect(screen.calls('release.decide')).toEqual([{ milestoneId: M7, decision: 'abort' }]);
  expect(button('Abort release').disabled).toBe(true);
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { train: { ...TRAIN, slices: [], milestones: [] }, releases: [SHIPPED] });
});
test('the notes editor previews, saves an edit for a train release and says who wrote the notes', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release({ milestoneId: null, notesSource: 'agent', notesModel: 'claude-sonnet-5-5' })] });
  await screen.show('releases', { releases: [release({ milestoneId: null, notes: '## Updated externally', notesSource: 'agent', notesModel: 'claude-sonnet-5-5' })] });
  await openCard();
  const disclosure = document.querySelector('details') as HTMLDetailsElement;
  expect(disclosure.open).toBe(false);
  await click(disclosure.querySelector('summary') as Element);
  await click(button('Edit'));
  expect((document.querySelector('textarea[aria-label="Release notes markdown"]') as HTMLTextAreaElement).value).toBe('## Updated externally');
  expect(button('Save notes').disabled).toBe(true); // nothing changed yet
  change(document.querySelector('textarea[aria-label="Release notes markdown"]') as HTMLElement, '## Mine');
  const summary = disclosure.querySelector('summary') as Element;
  await click(summary);
  await click(summary);
  expect(disclosure.open).toBe(true);
  await click(button('Save notes'));
  expect(screen.calls('release.editNotes')).toEqual([{ releaseId: 'rel-6', notes: '## Mine' }]);
  await click(summary);
  await screen.fail('release.editNotes', 'release already published');
  const alert = document.querySelector('[role="alert"]');
  expect(disclosure.open).toBe(false);
  expect(alert?.textContent).toBe('release already published');
  expect(alert?.closest('details:not([open])')).toBeNull();
  await screen.show('releases', { releases: [release({ milestoneId: null, notes: '## Mine', notesSource: 'owner' })] });
  await click(button('Not yet'));
  await click(button('Hold it back'));
  await screen.answer('release.decide', { ok: true });
  await click(button('Release 3.6.0'));
  expect(screen.calls('release.decide')).toEqual([{ releaseId: 'rel-6', decision: 'notYet' }, { releaseId: 'rel-6', decision: 'go' }]);
});
test('a release held back at the gate shows a save failure while its notes are folded', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release({ notYet: true })] });
  await openCard();
  const disclosure = document.querySelector('details') as HTMLDetailsElement;
  const summary = disclosure.querySelector('summary') as Element;
  await click(summary);
  await click(button('Edit'));
  change(document.querySelector('textarea[aria-label="Release notes markdown"]') as HTMLElement, '## Mine');
  await click(button('Save notes'));
  await click(summary);
  await screen.fail('release.editNotes', 'Could not save notes');
  const alert = document.querySelector('[role="alert"]');
  expect(disclosure.open).toBe(false);
  expect(alert?.textContent).toBe('Could not save notes');
  expect(alert?.closest('details:not([open])')).toBeNull();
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
  const [open, inFlight, shipped] = Array.from(document.querySelectorAll('[data-kind="release"]'));
  expect(open?.textContent).toContain(slicesWord(available.length));
  expect(inFlight?.textContent).toContain(slicesWord(3));
  expect(shipped?.textContent).toContain(slicesWord(0));
  expect(Array.from(document.querySelectorAll('ul[aria-label="Included slices"] li'), (row) => row.firstElementChild?.textContent)).toEqual(available);
});
test('Changes on a release reads its combined diff once opened, and closes again', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release()] });
  await openCard();
  expect(screen.calls('git.diff')).toEqual([]);
  click(button('Changes'));
  expect(screen.calls('git.diff')).toEqual([{ target: 'release', releaseId: 'rel-6' }]);
  click(button('Changes'));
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
  await screen.answer('release.decide', { ok: true });
  await click(button('Retry probe'));
  expect(screen.calls('release.decide')).toEqual([ { releaseId: 'rel-6', decision: 'set_images', imageOverrides: { worker: true } }, { releaseId: 'rel-6', decision: 'reprobe' }]);
  await screen.show('releases', { releases: [release({ state: 'held', lastError: 'no plan', imagesUnchecked: true })] });
  await click(button('Reprobe'));
  expect(screen.calls('release.decide').at(-1)).toEqual({ releaseId: 'rel-6', decision: 'reprobe' });
});
