// @vitest-environment jsdom
import { encodeSurfaceDetails } from '@relay-v3/contract';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import type { MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AppShell } from '../layouts/AppShell';
import type { AppLocation } from '../layouts/nav';
import { Releases } from '../screens/Releases';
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
const RUNNING = (over: Partial<Release> = {}) => release({ releaseId: 'rel-7', milestoneId: M7, milestoneCode: 'M7', milestoneTitle: 'Next', version: '3.7.0', state: 'running', publishPhase: 'push', ...over });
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

function setPhone(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  window.location.hash = '#/p/p1/releases';
  setPhone(false);
});

afterEach(() => {
  unmountPages();
  vi.useRealTimers();
  window.location.hash = '';
  delete (window as { matchMedia?: unknown }).matchMedia;
});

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
const optionFor = (releaseId: string) => document.querySelector(`[data-release="${releaseId}"]`)?.closest('[role="option"]') as HTMLElement;
const selectRelease = (releaseId: string) => click(optionFor(releaseId));
const selectTrain = () => click(document.querySelector('[data-train="next"]')?.closest('[role="option"]') as HTMLElement);
const tab = (name: string) => act(() => void buttons().find((each) => each.getAttribute('role') === 'tab' && each.textContent?.startsWith(name))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
const change = (field: HTMLElement, value: string) => act(() => {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

test('a failed first read offers Try again, which subscribes the releases view afresh', async () => {
  const screen = render();
  await screen.failView('releases', 'engine unavailable');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  await click(button('Try again'));
  expect(document.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
  await screen.show('releases', { releases: [release()] });
  expect(button('Release 3.6.0').disabled).toBe(false);
});

test('the releases view leaves loading for an empty page and keeps loaded releases on a later read failure', async () => {
  const screen = render();
  expect(document.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
  await screen.show('releases', { releases: [] });
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(document.querySelector('[data-empty-state="page"]')).not.toBeNull();
  await screen.show('releases', { releases: [release()] });
  expect(button('Release 3.6.0').disabled).toBe(false);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('[data-kind="release"]')).toBeNull();
  await screen.failView('releases', 'engine unavailable');
  expect(button('Release 3.6.0').disabled).toBe(false);
});

test('open pull requests are asked of the engine whatever the delivery mode', () => {
  const screen = render();
  expect(screen.calls('release.pullRequests')).toHaveLength(1);
});

test('a full list of open pull requests offers more', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release()] });
  const open = Array.from({ length: 50 }, (_, i) => ({ number: i + 1, title: `Change ${i + 1}`, url: `https://github.com/o/r/pull/${i + 1}` }));
  await screen.answer('release.pullRequests', { canOpen: true, reason: null, open });
  await click(button('Show more'));
  expect(screen.calls('release.pullRequests')).toHaveLength(2);
  await screen.answer('release.pullRequests', { canOpen: true, reason: null, open });
  expect(buttons().map((each) => each.textContent)).not.toContain('Show more');
});

test('the gate goes, holds back with a note, or dismisses from the menu, and a failed release retries', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release(), SHIPPED] });
  expect(optionFor('rel-6').getAttribute('aria-selected')).toBe('true');
  await click(button('Release 3.6.0'));
  expect(button('Release 3.6.0').getAttribute('aria-busy')).toBe('true');
  expect(button('Not yet').disabled).toBe(true);
  expect(button('More release actions').disabled).toBe(true);
  await screen.fail('release.decide', 'tag already exists');
  await click(button('Not yet'));
  change(document.querySelector('textarea') as HTMLElement, '  After the demo ');
  await selectRelease('rel-5');
  expect(window.location.hash).toBe('#/p/p1/releases?release=rel-5');
  expect(document.querySelector('textarea')).toBeNull();
  await selectRelease('rel-6');
  expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('  After the demo ');
  change(document.querySelector('textarea') as HTMLElement, '  After the demo today ');
  await click(button('Hold it back'));
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { releases: [release({ notYet: true, notYetNote: 'After the demo today' })] });
  await openMenu();
  await click(menuItem('Dismiss 3.6.0') as Element);
  expect(button('Release 3.6.0').disabled).toBe(true);
  await screen.fail('release.decide', 'already dismissed');
  expect([document.querySelector('[role="alert"]')?.textContent, button('Release 3.6.0').disabled]).toEqual([expect.stringContaining('Something went wrong on Relay’s side.'), false]);
  await click(button('Release 3.6.0'));
  expect(screen.calls('release.decide')).toEqual([
    { milestoneId: M6, decision: 'go' },
    { milestoneId: M6, decision: 'notYet', note: 'After the demo today' },
    { milestoneId: M6, decision: 'dismiss' },
    { milestoneId: M6, decision: 'go' },
  ]);
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { releases: [release({ state: 'held', lastError: 'docker push: denied' })] });
  await click(button('Try again'));
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'milestone', milestoneId: M6 }]);
  await screen.answer('pipeline.retry', { ok: true });
  await screen.show('releases', { releases: [release({ releaseId: 'rel-train', milestoneId: null, state: 'held', steps: [{ name: 'verify', type: 'command', status: 'failed' }], lastError: encodeSurfaceDetails('Check failed', 'Full test output', ['FAIL release.test.ts']) })] });
  expect(document.body.textContent).toContain('Release checks failed');
  expect(document.body.textContent).toContain('FAIL release.test.ts');
  expect(button('Ask Lead to fix').disabled).toBe(false);
  expect(document.body.textContent).not.toContain('Full test output');
  await click(button('Technical details'));
  expect(document.body.textContent).toContain('Full test output');
  await click(button('Try again'));
  expect(screen.calls('release.decide').at(-1)).toEqual({ releaseId: 'rel-train', decision: 'retry' });
});

test('a train ready to cut auto-selects when nothing is prepared, lists its slices inline, and cuts with the chosen version', async () => {
  const screen = render();
  await screen.show('releases', { train: TRAIN, releases: [SHIPPED] });
  expect(document.querySelector('[data-train="next"]')?.closest('[role="option"]')?.getAttribute('aria-selected')).toBe('true');
  expect(document.querySelector('[data-kind="release"]')).toBeNull();
  expect(document.querySelector('[role="list"][aria-label="M6 slices"]')?.textContent).toContain('b4780de');
  expect(document.querySelector('[role="list"][aria-label="M7 slices"]')?.textContent).toContain('Usage card');
  // Rows carry the slice's roadmap code (its rank in the milestone), never their position in the train.
  const boardRow = () => document.querySelector(`[data-slice="${id(1)}"]`)?.textContent;
  expect(boardRow()).toBe('Boardb4780de');
  const done = { state: 'completed', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [] };
  await screen.show('plan', { milestones: [{
    milestoneId: M6, code: 'M6', title: 'Work screen', purpose: '', status: 'active',
    slices: [{ ...done, sliceId: id(50), title: 'Shipped earlier', state: 'released', releaseId: 'rel-5' }, { ...done, sliceId: id(1), title: 'Board' }],
  }] });
  expect(boardRow()).toBe('M6 · 02Boardb4780de');
  await click(button('Cut release'));
  expect(button('Cut release').getAttribute('aria-busy')).toBe('true');
  expect(button('Custom').disabled).toBe(true);
  expect(screen.calls('release.cut')).toEqual([{ title: 'v3.6.0' }]);
  await screen.fail('release.cut', 'a release is already open');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  await click(button('Patch v3.5.1'));
  await click(button('Major v4.0.0'));
  await click(button('Custom'));
  expect(button('Cut release').disabled).toBe(true);
  change(document.querySelector('input[aria-label="Custom tag"]') as HTMLElement, ' v3.6.0-rc.1 ');
  await click(button('Cut release'));
  expect(screen.calls('release.cut').at(-1)).toEqual({ title: 'v3.6.0-rc.1' });
});

test('once a release is open it auto-selects with Abort release while verifying, and Next train disables Cut release', async () => {
  const screen = render();
  await screen.show('releases', { train: TRAIN, releases: [RUNNING({ publishPhase: null })] });
  expect(Array.from(document.querySelectorAll('[role="tab"]'), (each) => each.textContent?.trim())).toEqual(['Overview', 'Slices', 'Changes']);
  expect(buttons().some((each) => each.textContent?.trim() === 'Edit')).toBe(false);
  expect(button('Abort release').disabled).toBe(false);
  await click(button('Abort release'));
  expect(screen.calls('release.decide')).toEqual([{ milestoneId: M7, decision: 'abort' }]);
  expect(button('Abort release').disabled).toBe(true);
  await screen.answer('release.decide', { ok: true });
  await selectTrain();
  expect(window.location.hash).toBe('#/p/p1/releases?release=next');
  expect(button('Cut release').disabled).toBe(true);
  await screen.show('releases', { train: { ...TRAIN, slices: [], milestones: [] }, releases: [SHIPPED] });
  expect(document.querySelector('[data-train="next"]')).toBeNull();
  // The link to the gone train is rewritten to the release now shown.
  expect(window.location.hash).toBe('#/p/p1/releases?release=rel-5');
});

test('Overview hosts the notes editor, contributing milestones and icon-only SHA copy, keeping failures visible across tabs', async () => {
  const screen = render();
  const milestones = [
    { milestoneId: M6, code: 'M6', title: 'Work screen', sliceCount: 2, released: true },
    { milestoneId: M7, code: 'M7', title: 'Next', sliceCount: 1, released: false },
  ];
  await screen.show('releases', { releases: [release({ milestoneId: null, milestones, notesSource: 'agent', notesModel: 'claude-sonnet-5-5' }), SHIPPED] });
  await screen.show('releases', { releases: [release({ milestoneId: null, milestones, notes: '## Updated externally', notesSource: 'agent', notesModel: 'claude-sonnet-5-5' }), SHIPPED] });
  expect(Array.from(document.querySelectorAll('[role="tab"]'), (each) => each.textContent?.trim())).toEqual(['Overview', 'Slices', 'Changes']);
  expect(button('Copy commit SHA').textContent?.trim()).toBe('');
  expect(Array.from(document.querySelectorAll('ul[aria-label="Contributing milestones"] li'), (row) => row.textContent)).toEqual([
    'M6 · Work screen · 2 slices · milestone complete',
    'M7 · Next · 1 slice',
  ]);
  await click(button('Edit'));
  expect((document.querySelector('textarea[aria-label="Release notes markdown"]') as HTMLTextAreaElement).value).toBe('## Updated externally');
  expect(button('Save notes').disabled).toBe(true);
  change(document.querySelector('textarea[aria-label="Release notes markdown"]') as HTMLElement, '## Mine');
  await selectRelease('rel-5');
  await selectRelease('rel-6');
  await click(button('Save notes'));
  expect(screen.calls('release.editNotes')).toEqual([{ releaseId: 'rel-6', notes: '## Mine' }]);
  expect(button('Save notes').getAttribute('aria-busy')).toBe('true');
  await tab('Slices');
  expect(button('Release 3.6.0').disabled).toBe(true);
  await screen.fail('release.editNotes', 'release already published');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  expect(button('Release 3.6.0').disabled).toBe(false);
  await tab('Overview');
  expect(button('Save notes').disabled).toBe(false);
  await click(button('Not yet'));
  await click(button('Hold it back'));
  expect(button('Hold it back').getAttribute('aria-busy')).toBe('true');
  expect(button('Save notes').disabled).toBe(true);
  expect(button('Save notes').hasAttribute('aria-busy')).toBe(false);
  await screen.answer('release.decide', { ok: true });
  expect(button('Save notes').disabled).toBe(false);
  await screen.show('releases', { releases: [release({ milestoneId: null, milestones, notes: '## Mine', notesSource: 'owner' }), SHIPPED] });
  await click(button('Release 3.6.0'));
  expect(screen.calls('release.decide')).toEqual([{ releaseId: 'rel-6', decision: 'notYet' }, { releaseId: 'rel-6', decision: 'go' }]);
});

test('the version is bumped from the latest, or typed, with a bad or refused one shown beside it', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release({ milestoneId: null, version: 'v3.5.1', baseVersion: 'v3.5.0' }), SHIPPED] });
  await click(button('Minor'));
  expect(screen.calls('release.setVersion')).toEqual([{ releaseId: 'rel-6', version: 'v3.6.0' }]);
  await screen.fail('release.setVersion', 'Version v3.6.0 is already taken');
  expect(Array.from(document.querySelectorAll('[role="alert"]'), (each) => each.textContent)).toEqual([expect.stringContaining('Something went wrong on Relay’s side.')]);
  await click(button('Custom'));
  const field = () => document.querySelector('input[aria-label="Custom version"]') as HTMLInputElement;
  change(field(), '4');
  await click(button('Set version'));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Use a version like 1.0.0 or v1.0.0.');
  change(field(), '4.0.0');
  await click(button('Set version'));
  expect(screen.calls('release.setVersion').at(-1)).toEqual({ releaseId: 'rel-6', version: 'v4.0.0' });

  // Notes drafted for the earlier version are pointed out, unless they are the owner's own.
  const drafted = { milestoneId: null, version: 'v4.0.0', notesVersion: 'v3.5.1' };
  await screen.show('releases', { releases: [release(drafted), SHIPPED] });
  expect(document.body.textContent).toContain('The notes were drafted for v3.5.1.');
  await screen.show('releases', { releases: [release({ ...drafted, notesSource: 'owner' }), SHIPPED] });
  expect(document.body.textContent).not.toContain('The notes were drafted for');

  // Published by a command (no phase recorded), then held on a later step: the version is out.
  await screen.show('releases', { releases: [release({ ...drafted, state: 'held', steps: [{ name: 'publish', type: 'command', status: 'succeeded' }, { name: 'post_release_verify', type: 'command', status: 'failed' }] }), SHIPPED] });
  expect(document.querySelector('[aria-label="Release version"]')).toBeNull();
});

test('Slices distinguishes a pending or failed plan from a successful lookup', async () => {
  const screen = render();
  await screen.show('releases', { releases: [RUNNING({ sliceCount: 1 })] });
  await tab('Slices');
  expect(document.querySelector('[role="status"][aria-label="Loading slices"][aria-busy="true"]')).not.toBeNull();
  await screen.failView('plan', 'Plan unavailable');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
});

test('an unpinned milestone release counts and lists only completed slices still available to publish', async () => {
  const screen = render();
  const train = RUNNING({ milestoneId: null, milestoneCode: null, sliceCount: 3 });
  await screen.show('releases', { releases: [release({ sliceCount: 0 }), train, { ...SHIPPED, milestoneId: M6, milestoneCode: 'M6', sliceCount: 0 }] });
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
  expect(optionFor('rel-6').textContent).toContain(slicesWord(available.length));
  expect(optionFor(train.releaseId).textContent).toContain(slicesWord(3));
  expect(optionFor('rel-5').textContent).toContain(slicesWord(0));
  expect(optionFor('rel-5').textContent).not.toContain('Released');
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
  await tab('Slices');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const rows = Array.from(document.querySelectorAll('[role="list"][aria-label="Included slices"] [role="listitem"]'));
  expect(rows).toHaveLength(10);
  expect(rows[0]?.textContent).toBe('M6 · 01Slice 1Feature');
  expect(rows[7]?.textContent).toBe('M6 · 08Slice 8Bug fix');
  expect(rows[8]?.textContent).toBe('01Side fix oneBug fix');
  expect(rows[9]?.textContent).toBe('02Side fix twoBug fix');
  await click(rows[0]?.querySelector('[role="button"]') as Element);
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(screen.calls('roadmap.item')).toEqual([{ target: 'slice', sliceId: id(10) }]);
});

test('Changes loads on demand and stays open through shipping', async () => {
  const screen = render();
  await screen.show('releases', { releases: [RUNNING(), SHIPPED] });
  expect(screen.calls('git.diff')).toEqual([]);
  await tab('Changes');
  await screen.show('releases', { releases: [SHIPPED, RUNNING({ state: 'released' })] });
  expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Changes');
  expect(screen.calls('git.diff')).toEqual([{ target: 'release', releaseId: 'rel-7' }]);
});

test('active rail rows omit duplicate heading statuses, keep phase/held/failed cues, and selecting updates ?release=', async () => {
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
  const rowText = (releaseId: string) => document.querySelector(`[data-release="${releaseId}"]`)?.textContent ?? '';
  expect(rowText('rel-gate')).not.toContain('Awaiting you');
  expect(rowText('rel-push')).toContain('Pushing image…');
  expect(rowText('rel-bare')).not.toContain('Releasing');
  expect(rowText('rel-notyet')).toContain('Held');
  expect(rowText('rel-fail')).toContain('Failed');
  expect(rowText('rel-shipped')).toContain('0e5a111');
  expect(rowText('rel-shipped')).not.toContain('Released');
  await selectRelease('rel-shipped');
  expect(window.location.hash).toBe('#/p/p1/releases?release=rel-shipped');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test('a running release says which image it is on and ticks the current step\'s elapsed time', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const screen = render();
  const steps: Release['steps'] = [{ name: 'publish', type: 'publish', status: 'running', startedAt: Date.now() - 83_000 }];
  await screen.show('releases', { releases: [RUNNING({ publishDetail: 'Pushing Worker (2 of 2)…', steps })] });
  const line = () => Array.from(document.querySelectorAll('p'), (each) => each.textContent).find((text) => text?.startsWith('Pushing Worker'));
  expect(line()).toBe('Pushing Worker (2 of 2)… · 1m 23s');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(line()).toBe('Pushing Worker (2 of 2)… · 1m 24s');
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
  const switches = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
  expect(switches.map((each) => each.disabled)).toEqual([true, false]);
  expect(document.body.textContent).toContain('Couldn’t verify container images');
  await click(switches[1] as Element);
  expect(button('Check images again').disabled).toBe(true);
  expect(button('Check images again').hasAttribute('aria-busy')).toBe(false);
  await tab('Slices');
  expect(button('Release 3.6.0').disabled).toBe(true);
  await screen.fail('release.decide', 'Image selection refused');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  await tab('Overview');
  expect(document.body.textContent).toContain('Something went wrong on Relay’s side.');
  await click(button('Not yet'));
  const reason = () => document.querySelector<HTMLTextAreaElement>('textarea')!;
  change(reason(), 'Check registry');
  await click(button('Check images again'));
  expect(button('Check images again').disabled).toBe(true);
  expect(button('Hold it back').disabled).toBe(true);
  expect(button('Hold it back').hasAttribute('aria-busy')).toBe(false);
  expect(screen.calls('release.decide')).toEqual([
    { releaseId: 'rel-6', decision: 'set_images', imageOverrides: { worker: true } },
    { releaseId: 'rel-6', decision: 'reprobe' },
  ]);
  await screen.answer('release.decide', { ok: true });
  expect(button('Hold it back').disabled).toBe(false);
  expect(reason().value).toBe('Check registry');
  await screen.show('releases', { releases: [release({ state: 'held', lastError: 'no plan', imagesUnchecked: true })] });
  await click(button('Check images'));
  expect(button('Check images').disabled).toBe(true);
  expect(screen.calls('release.decide').at(-1)).toEqual({ releaseId: 'rel-6', decision: 'reprobe' });
});

test('on 390px mobile Releases renders pure flat grouped rows, pushes DrillPages with sticky footers, and returns with Back', async () => {
  setPhone(true);
  const loc: AppLocation = { kind: 'project', projectId: 'p1', screen: 'releases', params: new URLSearchParams(), settings: null };
  const screen = renderOnWire(
    <AppShell
      location={loc}
      projectTitle="Relay v3"
      projectChoices={{
        projects: [{ projectId: 'p1', engine: 'cold', summary: { title: 'Relay v3', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } }],
        error: null,
      }}
      onOpenQuickSwitcher={() => undefined}
      version="3.40.0"
      updateTo={null}
    >
      <Releases projectId="p1" />
    </AppShell>,
  );
  await screen.show('releases', { train: TRAIN, releases: [release(), SHIPPED] });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('[data-kind="release"]')).toBeNull();
  expect(buttons().some((each) => each.textContent?.trim() === 'Release 3.6.0')).toBe(false);
  expect(buttons().some((each) => each.textContent?.trim() === 'Cut release')).toBe(false);

  const row = document.querySelector('[data-release="rel-6"] [role="button"]') as HTMLElement;
  await click(row);
  expect(window.location.hash).toBe('#/p/p1/releases?release=rel-6');
  const topBar = document.querySelector('header') as HTMLElement;
  expect(topBar.textContent).toContain('Release 3.6.0');
  expect(topBar.textContent).not.toContain('M6 · Work screen');
  expect(document.querySelectorAll('[data-slot="detail-header"] h2')).toHaveLength(1);
  expect(document.querySelector('[data-slot="detail-header"] h2')?.textContent).toBe('M6 · Work screen');
  expect(document.querySelector('[data-slot="detail-header"]')?.textContent).not.toContain('Release 3.6.0');
  expect(button('Release 3.6.0').disabled).toBe(false);
  expect(button('Not yet').disabled).toBe(false);

  await screen.show('releases', { train: TRAIN, releases: [release({ state: 'held', publishPhase: 'push', lastError: 'Push denied' }), SHIPPED] });
  expect(button('Try again').disabled).toBe(false);
  expect(button('Ask Lead to fix').disabled).toBe(false);
  expect(document.body.textContent).not.toContain('Push denied');
  await screen.show('releases', { train: TRAIN, releases: [release(), SHIPPED] });

  // Back to the list is an earlier trail entry, so it unwinds history and the hash settles on the popstate.
  const popToList = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
  await click(button('Back to Releases'));
  await act(() => popToList);
  expect(window.location.hash).toBe('#/p/p1/releases');
  expect(document.querySelector('[data-release="rel-6"] [role="button"]')).not.toBeNull();

  await click(document.querySelector('[data-train="next"] [role="button"]') as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/releases?release=next');
  expect(document.querySelector('header')?.textContent).toContain('Next train');
  expect(document.querySelector('h2')?.textContent).toBe('Ready to release · 2 more slices');
  expect(button('Cut release').disabled).toBe(true);

  // Once the train is gone the phone falls back to the list and drops the stale ?release=.
  await screen.show('releases', { train: { ...TRAIN, slices: [], milestones: [] }, releases: [SHIPPED] });
  expect(window.location.hash).toBe('#/p/p1/releases');
  expect(document.querySelector('[data-release="rel-5"] [role="button"]')).not.toBeNull();
});
