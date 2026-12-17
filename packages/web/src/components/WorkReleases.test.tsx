// @vitest-environment jsdom
import type { MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { BELOW_MD } from '../ui/use-media-query';
import { WorkReleases } from './WorkReleases';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly callId?: number; readonly subId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
type Release = RpcOutput<'release.list'>['releases'][number];
type Slice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [M6, M5, M7] = [id(100), id(101), id(102)] as [MilestoneId, MilestoneId, MilestoneId];

const release = (over: Partial<Release> = {}): Release => ({
  releaseId: 'rel-6', milestoneId: M6, milestoneCode: 'M6', milestoneTitle: 'Work screen', version: '3.6.0', state: 'awaiting_gate',
  notes: '## Highlights\n- Calm releases', notYet: false, notYetNote: null, commitId: 'abcdef1234567890', releasedAt: null, updatedAt: Date.now() - 7_200_000,
  steps: [{ name: 'notes', type: 'notes', status: 'succeeded' }, { name: 'gate', type: 'gate', status: 'waiting' }, { name: 'publish', type: 'publish', status: 'pending' }],
  ...over,
});
const SHIPPED = release({ releaseId: 'rel-5', milestoneId: M5, milestoneCode: 'M5', milestoneTitle: 'Settings', version: '3.5.0', state: 'released', commitId: null, releasedAt: Date.now() - 3_600_000 });
const slice = (n: number, title: string, workflowSlug: string): Slice => ({
  sliceId: id(n) as SliceId, title, state: 'completed', hold: null, nextRetryAt: null, currentStep: null, workflowSlug, releaseId: null, deps: [],
});
const PLAN = { milestones: [
  { milestoneId: M6, code: 'M6', title: 'Work screen', purpose: '', status: 'active', slices: [slice(1, 'Board', 'feature'), slice(2, 'Clipping', 'bugfix')] },
  { milestoneId: M5, code: 'M5', title: 'Settings', purpose: '', status: 'shipped', slices: [slice(3, 'Docs pass', 'docs')] },
] };

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  delete (window as { matchMedia?: unknown }).matchMedia;
});

const stubPhone = () => void ((window as { matchMedia?: unknown }).matchMedia = (query: string) => ({ matches: query === BELOW_MD, addEventListener() {}, removeEventListener() {} }));

/** Releases on a fake wire: `calls` reads a call's inputs, `answer`/`fail` settle its latest call, `show` pushes a view. */
function render() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><WorkReleases projectId="p1" /></TransportProvider>));
  let rev = 0;
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  return {
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    show: (name: string, value: object) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === name)?.subId, rev: (rev += 1), view: { name, value } }),
  };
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
const regions = () => Array.from(document.querySelectorAll('[role="region"]')).map((each) => each.getAttribute('aria-label'));
const groups = () => Array.from(document.querySelectorAll('.relay-overline')).map((each) => each.textContent);
/** The cards of the screen in order: the gate Callout, each in-flight Panel, then the shipped Panel. */
const sections = () => Array.from(document.querySelectorAll('section'));
const badges = () => Array.from(document.querySelectorAll('span[data-tone]')).filter((each) => each.textContent !== '').map((each) => `${each.textContent}:${each.getAttribute('data-tone')}`);
/** The shipped rows, which are the screen's only role=button rows. */
const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[role="button"]'));
const RUNNING = (over: Partial<Release> = {}) => release({ releaseId: 'rel-7', milestoneId: M7, milestoneCode: 'M7', milestoneTitle: 'Next', version: '3.7.0', state: 'running', publishPhase: 'push', ...over });

test('releases fall into three groups: the gate first as an attention card, then in flight with its step track, then shipped rows in one panel', async () => {
  const screen = render();
  await screen.show('releases', { releases: [] });
  expect(document.body.textContent).toContain('Nothing unreleased');

  await screen.show('releases', { releases: [release(), RUNNING(), SHIPPED] });
  await screen.show('plan', PLAN);
  expect(groups()).toEqual(['Awaiting you · 1', 'In flight · 1', 'Shipped · 1']);
  const [gate, flight, shipped] = sections();
  expect(gate?.className).toContain('border-warning/35');
  expect(gate?.textContent).toContain('M6 · Work screen2 slices · ready to ship');
  expect(Array.from(gate?.querySelectorAll('button') ?? []).map((each) => each.textContent?.trim()).filter((text) => text !== 'Preview' && text !== 'Edit')).toEqual(['Release 3.6.0', 'Not yet', '', 'View details', 'Changes']);
  expect(flight?.textContent).toContain('3.7.0M7 · Nextpublishing2h agoReleasingNotesGatePublishPushing image…');
  expect(flight?.querySelector('[data-tone="needs_user"]')).not.toBeNull(); // the waiting gate step keeps its own glyph in the track
  expect(shipped?.textContent).toContain('3.5.0M5 · SettingsM51 slice · 1h ago');
  expect(regions()).toEqual([]); // no commit, slices or notes until asked for
});

test('a failed publish reads as failed and a release held back at the gate as held, each in the in-flight group', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release({ state: 'held', lastError: 'docker push: denied' })] });
  expect([groups(), badges().filter((each) => each.endsWith(':failed') && !each.startsWith(':'))]).toEqual([['In flight · 1'], ['Failed:failed']]);
  const failed = sections()[0] as HTMLElement;
  expect(failed.className).toContain('border-destructive/35');
  expect(failed.textContent).toContain('Verify failed in the clean worktreedocker push: denied. Nothing was published.');
  expect(buttons().map((each) => each.textContent?.trim())).toEqual(['Preview', 'Edit', 'Retry', '', 'Changes', 'View details']);

  await screen.show('releases', { releases: [release({ notYet: true, notYetNote: 'After the demo' })] });
  expect([groups(), badges().find((each) => each.startsWith('Held'))]).toEqual([['In flight · 1'], 'Held:held']);
  expect((sections()[0] as HTMLElement).className).not.toContain('border-destructive');
  expect(document.body.textContent).toContain('Held back: After the demo');
  expect(buttons().map((each) => each.textContent?.trim())).toEqual(['Preview', 'Edit', 'Release 3.6.0', '', 'Changes', 'View details']);

  // one being published has no decision to make: notes are locked, verifying line is hidden, abort is disabled while git or push run
  await screen.show('releases', { releases: [RUNNING()] });
  expect(document.body.textContent).not.toContain('Verifying in a clean worktree');
  expect(buttons().map((each) => each.textContent?.trim())).toEqual(['Abort release', 'Changes', 'View details']);
  expect(button('Abort release').disabled).toBe(true);

  // a publish failure at build still allows notes edits and dismiss; once at git/push both are locked and the copy never claims nothing was published
  await screen.show('releases', { releases: [release({ state: 'held', publishPhase: 'build', lastError: 'docker build: failed' })] });
  expect(document.body.textContent).toContain('Publish faileddocker build: failed. Nothing was pushed.');
  expect(buttons().map((each) => each.textContent?.trim())).toEqual(['Preview', 'Edit', 'Retry', '', 'Changes', 'View details']);

  await screen.show('releases', { releases: [release({ state: 'held', publishPhase: 'push', lastError: 'registry timeout' })] });
  expect(document.body.textContent).toContain('Publish failedregistry timeout. Fix it and retry to finish publishing.');
  expect(document.body.textContent).not.toContain('Verify failed');
  expect(document.body.textContent).not.toContain('Nothing was published');
  expect(buttons().map((each) => each.textContent?.trim())).toEqual(['Retry', 'Changes', 'View details']);
});

test('details open inline one release at a time: commit, step track, included slices by type, formatted notes and open pull requests', async () => {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const screen = render();
  await screen.show('releases', { releases: [release(), SHIPPED] });
  await screen.show('plan', PLAN);
  await screen.answer('release.settings', { settings: { pullRequests: true } });
  await screen.answer('release.pullRequests', { canOpen: true, reason: null, open: [{ number: 42, title: 'Work screen', url: 'https://example.test/pr/42' }] });

  expect(button('View details').getAttribute('aria-expanded')).toBe('false');
  await click(button('View details'));
  expect([regions(), button('View details').getAttribute('aria-expanded')]).toEqual([['M6 · Work screen details'], 'true']);
  const details = document.querySelector('[role="region"]') as HTMLElement;
  const included = Array.from(details.querySelectorAll('ul[aria-label="Included slices"] > li'));
  expect(included.map((each) => [each.querySelector('[data-work-type]')?.getAttribute('data-work-type'), each.textContent])).toEqual([
    ['feature', 'BoardFeature'], ['bugfix', 'ClippingBug fix'],
  ]);
  expect(included[0]?.querySelector('.max-sm\\:hidden')).not.toBeNull(); // on a phone the title keeps its room
  expect(details.querySelector('code')?.textContent).toBe('abcdef1'); // the SHA is shortened; Copy takes the whole of it
  await act(async () => {
    button('Copy commit SHA').click();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith('abcdef1234567890');
  expect(document.querySelector('h2')?.textContent).toBe('Highlights'); // the notes render as Markdown, in the card's own editor
  expect(details.querySelector('a[href="https://example.test/pr/42"]')?.textContent).toBe('#42');

  // opening the shipped row closes the gate's details, and it folds again on a second click
  const row = rows()[0] as HTMLElement;
  await click(row);
  expect([regions(), button('View details').getAttribute('aria-expanded')]).toEqual([['M5 · Settings details'], 'false']);
  await click(row);
  expect(regions()).toEqual([]);
});

test('the gate goes, holds back with a note, or dismisses from the menu, and a failed release retries', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release()] });

  await click(button('Not yet'));
  act(() => {
    const note = document.querySelector('textarea') as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, '  After the demo ');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(button('Hold it back'));
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { releases: [release({ notYet: true, notYetNote: 'After the demo' })] });
  expect(document.body.textContent).toContain('Held back: After the demo'); // already held back: no second Not yet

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

test('a release with nothing recorded says so quietly instead of opening an empty panel', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release({ commitId: null, notes: ' ', steps: [] })] });
  await click(button('View details'));
  expect((document.querySelector('[role="region"]') as HTMLElement).textContent).toBe('No details recorded.');
});

test('a shipped release lists the slices that carry its release id across milestones, and only an unshipped one falls back to its milestone', async () => {
  const screen = render();
  const shipped = (n: number, title: string, releaseId: string): Slice => ({ ...slice(n, title, 'feature'), releaseId });
  await screen.show('releases', { releases: [release(), SHIPPED, release({ releaseId: 'rel-4', milestoneId: M6, version: '3.4.0', state: 'released', releasedAt: Date.now() })] });
  await screen.show('plan', { milestones: [
    { milestoneId: M6, code: 'M6', title: 'Work screen', purpose: '', status: 'active', slices: [shipped(1, 'Combined A', 'rel-5'), shipped(2, 'Older', 'rel-4'), slice(4, 'In flight', 'feature')] },
    { milestoneId: M5, code: 'M5', title: 'Settings', purpose: '', status: 'shipped', slices: [shipped(3, 'Combined B', 'rel-5')] },
  ] });

  // rel-5 spans both milestones; rel-4 reuses M6 yet does not repeat rel-5's slice
  expect(rows().map((row) => row.textContent)).toEqual([expect.stringContaining('2 slices'), expect.stringContaining('1 slice')]);
  expect(sections()[0]?.textContent).toContain('3 slices'); // the unshipped release falls back to its whole milestone
});

test('on a phone the gate stacks with 44px buttons and its details toggle under it, and shipped rows stack with their Released badge', async () => {
  stubPhone();
  const screen = render();
  await screen.show('releases', { releases: [release(), SHIPPED] });
  const [gate] = sections();
  expect(button('Release 3.6.0').className).toContain('h-11');
  expect(gate?.contains(button('View details'))).toBe(false); // a stacked Callout leaves its aside out: the toggle sits under it
  expect(gate?.querySelector('button[aria-label="More release actions"]')?.className).toContain('flex-none!');
  expect(rows()[0]?.textContent).toContain('Released');
  await click(button('Not yet'));
  expect(button('Hold it back').className).toContain('h-11');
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
  expect(card.textContent).toContain('Ready to release');
  expect(card.textContent).toContain('2 slices acrossM6 · 1M7 · 1');
  expect(card.textContent).toContain('Minor v3.6.0'); // counted up from the newest shipped 3.5.0
  await click(button('Show 2 slices'));
  expect(card.textContent).toContain('M7 · Next — 1 of 3 slices');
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
  expect(document.body.textContent).toContain('Ready to release · 2 more slices');
  expect(document.body.textContent).toContain('Verifying in a clean worktree');
  expect(buttons().some((each) => each.textContent?.trim() === 'Edit')).toBe(false); // notes stay locked while running
  expect(button('Cut release').disabled).toBe(true);
  expect(button('Abort release').disabled).toBe(false); // still verifying: nothing pushed yet

  await click(button('Abort release'));
  expect(screen.calls('release.decide')).toEqual([{ milestoneId: M7, decision: 'abort' }]);
  expect(button('Abort release').disabled).toBe(true);
  await screen.answer('release.decide', { ok: true });

  await screen.show('releases', { train: { ...TRAIN, slices: [], milestones: [] }, releases: [SHIPPED] });
  expect(document.body.textContent).not.toContain('Ready to release');
});

test('the notes editor previews, saves an edit for a train release and says who wrote the notes', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release({ milestoneId: null, notesSource: 'agent', notesModel: 'claude-sonnet-5-5' })] });
  expect(document.body.textContent).toContain('drafted by claude-sonnet-5-5 · editable until you publish');
  await screen.show('releases', { releases: [release({ milestoneId: null, notes: '## Updated externally', notesSource: 'agent', notesModel: 'claude-sonnet-5-5' })] });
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
  expect(document.body.textContent).toContain('edited by you');
  await click(button('Not yet'));
  await click(button('Hold it back'));
  await screen.answer('release.decide', { ok: true });
  await click(button('Release 3.6.0'));
  expect(screen.calls('release.decide')).toEqual([{ releaseId: 'rel-6', decision: 'notYet' }, { releaseId: 'rel-6', decision: 'go' }]);
});

test('a release held back at the gate shows a save failure while its notes are folded', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release({ notYet: true })] });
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

test('a shipped train shows its SHA, slice count and only the milestones it finished', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release({
    releaseId: 'rel-9', milestoneId: null, milestoneCode: null, milestoneTitle: 'Train', version: '3.9.0', state: 'released', releasedAt: Date.now(), sliceCount: 9,
    milestones: [
      { milestoneId: M6, code: 'M6', title: 'Work screen', sliceCount: 5, released: true },
      { milestoneId: M5, code: null, title: 'Settings', sliceCount: 2, released: true },
      { milestoneId: M7, code: 'M7', title: 'Next', sliceCount: 2, released: false },
    ],
  })] });
  expect(rows()[0]?.textContent).toContain('abcdef1M6Settings');
  expect(rows()[0]?.textContent).not.toContain('M7');
  expect(rows()[0]?.textContent).toContain('9 slices');
});

test('Changes on a release reads its combined diff once opened, and closes again', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release()] });
  expect(screen.calls('git.diff')).toEqual([]);
  click(button('Changes'));
  expect(screen.calls('git.diff')).toEqual([{ target: 'release', releaseId: 'rel-6' }]);
  expect(document.body.textContent).toContain('Reading the diff');
  click(button('Changes'));
  expect(document.body.textContent).not.toContain('Reading the diff');
});

const planItem = (over: Partial<NonNullable<Release['publishPlan']>['items'][number]> = {}): NonNullable<Release['publishPlan']>['items'][number] => ({
  id: 'primary', label: 'App', image: 'acme/app', tags: ['3.6.0'], included: true, defaultIncluded: true, reason: 'primary', defaultReason: 'primary',
  locked: true, hasVerify: false, probeStatus: 'exists', probeError: null, ...over,
});

test('a gate with companion images lists the plan, toggles a companion and retries a failed registry probe; a shipped release lists digests and skipped reasons; a single-image one shows neither', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release()] });
  expect(document.body.textContent).not.toContain('Images to publish');

  const worker = planItem({ id: 'worker', label: 'Worker', image: 'acme/worker', reason: 'unchanged', defaultReason: 'unchanged', locked: false, included: false, defaultIncluded: false, probeStatus: 'error', probeError: 'registry timed out' });
  await screen.show('releases', { releases: [release({ publishPlan: { computedAt: 1, baseCommitId: null, headCommitId: 'abcdef1', items: [planItem(), worker] } })] });
  const switches = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
  expect(switches.map((each) => each.disabled)).toEqual([true, false]);
  expect(document.body.textContent).toContain('could not be checked for Worker: registry timed out');
  await click(switches[1] as Element);
  await screen.answer('release.decide', { ok: true });
  await click(button('Retry probe'));
  expect(screen.calls('release.decide')).toEqual([
    { releaseId: 'rel-6', decision: 'set_images', imageOverrides: { worker: true } },
    { releaseId: 'rel-6', decision: 'reprobe' },
  ]);

  // a plan dropped by a deployment edit or reset leaves a Reprobe, on a held release as well as one at its gate
  await screen.show('releases', { releases: [release({ imagesUnchecked: true })] });
  expect(document.body.textContent).toContain('have not been checked');
  await screen.show('releases', { releases: [release({ state: 'held', lastError: 'no plan', imagesUnchecked: true })] });
  await click(button('Reprobe'));
  expect(screen.calls('release.decide').at(-1)).toEqual({ releaseId: 'rel-6', decision: 'reprobe' });

  // a publish part-way through shows the images already pushed, with their digests
  await screen.show('releases', { releases: [release({
    state: 'held', publishPhase: 'push', lastError: 'registry timeout', publishPlan: { computedAt: 1, baseCommitId: null, headCommitId: 'abcdef1', items: [planItem()] },
    publishedImages: [{ id: 'primary', label: 'App', image: 'acme/app', tags: ['3.6.0'], status: 'pushed', reason: 'primary', digest: `localhost:5000/acme/app@sha256:${'d4'.repeat(32)}`, verified: false }],
  })] });
  expect(document.body.textContent).toContain('sha256:d4d4d4d4d4d4');

  const shipped = release({
    releaseId: 'rel-5', state: 'released', releasedAt: Date.now(), commitId: null,
    publishedImages: [
      { id: 'primary', label: 'App', image: 'acme/app', tags: ['3.5.0'], status: 'pushed', reason: 'primary', digest: `localhost:5000/acme/app@sha256:${'b2'.repeat(32)}`, verified: true },
      { id: 'worker', label: 'Worker', image: 'acme/worker', tags: ['3.5.0'], status: 'skipped', reason: 'unchanged', digest: null, verified: false },
    ],
  });
  await screen.show('releases', { releases: [shipped] });
  await click(rows()[0] as Element);
  expect(document.body.textContent).toContain('acme/app:3.5.0');
  expect(document.body.textContent).toContain('sha256:b2b2b2b2b2b2');
  expect(document.body.textContent).toContain('Skipped · Unchanged');
  expect(button('Copy digest')).toBeDefined();
});
