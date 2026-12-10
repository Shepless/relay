// @vitest-environment jsdom
import type { MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { WorkReleases } from './WorkReleases';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly callId?: number; readonly subId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
type Release = RpcOutput<'release.list'>['releases'][number];
type Slice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [M6, M5] = [id(100), id(101)] as [MilestoneId, MilestoneId];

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
});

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
/** Opens the card's `⋯` menu the way a keyboard does (Radix opens on pointer down or Enter, never on a bare click). */
const openMenu = () => act(() => void button('More release actions').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const menuItem = (text: string) => Array.from(document.querySelectorAll('[role="menuitem"]')).find((each) => each.textContent?.startsWith(text));
const card = () => document.querySelector('[aria-label="M6 · Work screen"]') as HTMLElement;
const regions = () => Array.from(document.querySelectorAll('[role="region"]')).map((each) => each.getAttribute('aria-label'));

test('releases are calm by default: an in-flight summary card and single-line shipped rows, every detail collapsed', async () => {
  const screen = render();
  expect(document.body.textContent).toBe('Loading releases…');
  await screen.show('releases', { releases: [] });
  expect(document.body.textContent).toContain('No releases yet');

  await screen.show('releases', { releases: [release(), SHIPPED] });
  await screen.show('plan', PLAN);
  expect(card().textContent).toBe('3.6.0Awaiting you2h agoM6 · Work screen2 slices · ready to shipRelease 3.6.0View details');
  expect(button('View details').getAttribute('aria-expanded')).toBe('false');
  expect(regions()).toEqual([]); // no step bar, slices or notes until asked for
  const row = document.querySelector('section[aria-label="Shipped"] button') as HTMLElement;
  expect([row.getAttribute('aria-expanded'), row.textContent]).toEqual(['false', '3.5.0ReleasedM5 · Settings1 slice1h ago']);
  // at 390px the row drops its badge and slice count, so the title keeps its room
  expect(Array.from(row.querySelectorAll('.max-sm\\:hidden')).map((each) => each.textContent)).toEqual(['Released', '1 slice']);

  // a failed release says why and offers the retry; one being published has no actions at all
  await screen.show('releases', { releases: [release({ state: 'held', lastError: 'docker push: denied' })] });
  expect(card().textContent).toContain('Failed2h agoM6 · Work screen2 slices · publish failedRelease failed: docker push: deniedRetry release');
  await screen.show('releases', { releases: [release({ state: 'running', publishPhase: 'push' })] });
  expect([card().querySelector('[role="status"]')?.textContent, buttons().map((each) => each.textContent?.trim())]).toEqual(['Pushing image…', ['View details']]);
});

test('details open inline one release at a time: step bar, included slices by type, formatted notes and open pull requests', async () => {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const screen = render();
  await screen.show('releases', { releases: [release(), SHIPPED] });
  await screen.show('plan', PLAN);
  await screen.answer('release.settings', { settings: { pullRequests: true } });
  await screen.answer('release.pullRequests', { canOpen: true, reason: null, open: [{ number: 42, title: 'Work screen', url: 'https://example.test/pr/42' }] });

  await click(button('View details'));
  expect(regions()).toEqual(['M6 · Work screen details']);
  const details = card().querySelector('[role="region"]') as HTMLElement;
  expect(Array.from(details.querySelectorAll('ol[aria-label="Steps"] > li > span:first-child')).map((each) => each.className)).toEqual([
    expect.stringContaining('bg-status-completed'), expect.stringContaining('bg-status-needs-user'), expect.stringContaining('bg-border'),
  ]);
  const included = Array.from(details.querySelectorAll('ul[aria-label="Included slices"] > li'));
  expect(included.map((each) => [each.querySelector('[data-slot="work-type-icon"]')?.getAttribute('aria-label'), each.textContent])).toEqual([
    ['Feature', 'BoardFeature'], ['Bug fix', 'ClippingBug fix'],
  ]);
  expect(included[0]?.querySelector('[data-slot="badge"]')?.className).toContain('max-sm:hidden'); // at 390px the icon alone carries the type
  expect(details.querySelector('code')?.textContent).toBe('abcdef1'); // the SHA is shortened; Copy takes the whole of it
  await act(async () => {
    button('Copy commit SHA').click();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith('abcdef1234567890');
  expect(details.querySelector('h2')?.textContent).toBe('Highlights'); // the notes render as Markdown
  expect(details.querySelector('a[href="https://example.test/pr/42"]')?.textContent).toBe('#42');

  // opening the shipped row closes the card's details, and it folds again on a second click
  const row = document.querySelector('section[aria-label="Shipped"] button') as HTMLElement;
  await click(row);
  expect([regions(), row.getAttribute('aria-expanded'), button('View details').getAttribute('aria-expanded')]).toEqual([['M5 · Settings details'], 'true', 'false']);
  await click(row);
  expect(regions()).toEqual([]);
});

test('the gate goes, holds back with a note from the menu, or dismisses, and a failed release retries', async () => {
  const screen = render();
  await screen.show('releases', { releases: [release()] });

  await openMenu();
  await click(menuItem('Not yet') as Element);
  act(() => {
    const note = document.querySelector('textarea') as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, '  After the demo ');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(button('Hold it back'));
  await screen.answer('release.decide', { ok: true });
  await screen.show('releases', { releases: [release({ notYet: true, notYetNote: 'After the demo' })] });
  expect(card().textContent).toContain('Held back: After the demo');
  await openMenu();
  expect(menuItem('Not yet')).toBeUndefined(); // already held back: go and dismiss remain
  await click(menuItem('Dismiss') as Element);
  expect([button('Release 3.6.0').disabled, button('More release actions').disabled]).toEqual([true, true]);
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
  await click(button('Retry release'));
  expect(screen.calls('pipeline.retry')).toEqual([{ target: 'milestone', milestoneId: M6 }]);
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

  const rows = Array.from(document.querySelectorAll('section[aria-label="Shipped"] li > button'));
  // rel-5 spans both milestones; rel-4 reuses M6 yet does not repeat rel-5's slice
  expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining('2 slices'), expect.stringContaining('1 slice')]);
  expect(card().textContent).toContain('3 slices'); // the unshipped release falls back to its whole milestone
});
