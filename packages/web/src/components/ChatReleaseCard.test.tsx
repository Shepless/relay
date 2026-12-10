// @vitest-environment jsdom
import type { MilestoneId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket, type ViewValue } from '../transport/ws';
import { ChatReleaseCard, type ReleaseActions } from './ChatReleaseCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Release = ViewValue<'releases'>['releases'][number];
type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string } };

const MILESTONE = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b' as MilestoneId;
const OTHER = '11111111-0000-4000-8000-000000000001' as MilestoneId;
const CARD_AT = 5_000;

const release = (over: Partial<Release> = {}): Release => ({
  releaseId: 'rel-1', milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Web shell', version: 'v1.2.0', state: 'awaiting_gate',
  notes: '', notYet: false, notYetNote: null, steps: [], lastError: null, publishPhase: null, commitId: null, releasedAt: null, updatedAt: CARD_AT, ...over,
});

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

/** The card mounted on a fake wire: `show` pushes the `releases` view it subscribed to. */
function mount(props: { readonly cardAt?: number; readonly settledAnswer?: string | null } = {}) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const actions = { projectId: 'p1', decide: vi.fn(() => Promise.resolve()), retry: vi.fn(() => Promise.resolve()), openReleases: vi.fn() } satisfies ReleaseActions;
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <ChatReleaseCard milestoneId={MILESTONE} title="M6 · Web shell" stats={[{ label: 'Slices', value: '7' }]} releases={actions} {...props} />
    </TransportProvider>,
  ));
  let rev = 0;
  const sub = sent.find((message) => message.type === 'view.sub');
  const show = (releases: readonly Release[]) =>
    act(async () => events?.message(JSON.stringify({ type: 'view.patch', subId: sub?.subId, rev: (rev += 1), view: { name: 'releases', value: { releases } } })));
  return { actions, sub, show };
}

const text = () => document.body.textContent ?? '';
const badges = () => Array.from(document.querySelectorAll('[data-slot="badge"]')).map((badge) => badge.textContent);
const buttons = () => Array.from(document.querySelectorAll('button')).map((each) => each.textContent?.trim());
const button = (label: string) => {
  const found = Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === label);
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: string) => act(async () => button(label).click());

test('the card follows the releases view live: Awaiting you, Releasing build → git → push, Failed with Retry, then Released, acting through release.decide and pipeline.retry', async () => {
  const { actions, sub, show } = mount({ cardAt: CARD_AT });
  expect(sub?.view?.name).toBe('releases');
  expect(badges()).toContain('Loading…'); // calm until the view arrives: no buttons flicker in
  expect(buttons()).toEqual([]);

  // at the gate: its three choices, with release notes folded
  await show([release({ notes: '## Changes\n\n- Cards update live' }), release({ releaseId: 'rel-0', milestoneId: OTHER, state: 'held' })]);
  expect(badges()).toEqual(['Awaiting you', 'Release', 'v1.2.0']);
  expect(text()).toContain('M6 · Web shell');
  expect(buttons()).toEqual(['Release notes', 'Release v1.2.0', 'Not yet', 'Dismiss']);
  expect(text()).not.toContain('Cards update live');
  await click('Release notes');
  expect(text()).toContain('Cards update live');
  await click('Release v1.2.0');
  expect(actions.decide).toHaveBeenLastCalledWith(MILESTONE, 'go', undefined);
  await click('Not yet');
  const note = document.querySelector('textarea') as HTMLTextAreaElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, '  after the demo ');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Hold it back');
  expect(actions.decide).toHaveBeenLastCalledWith(MILESTONE, 'notYet', 'after the demo');
  await show([release({ notYet: true, notYetNote: 'after the demo' })]);
  expect(text()).toContain('Held back: after the demo');
  expect(buttons()).toEqual(['Release v1.2.0', 'Dismiss']); // already held back: no second Not yet

  // publishing: the step bar and the publish phases, and nothing to click
  const steps = [{ name: 'build', type: 'build', status: 'succeeded' }, { name: 'publish', type: 'publish', status: 'running' }] as const;
  await show([release({ state: 'running', publishPhase: 'git', steps: [...steps] })]);
  expect(badges()).toEqual(['Releasing', 'Release', 'v1.2.0']);
  expect(document.querySelector('svg[aria-label="Releasing"]')).not.toBeNull();
  expect(text()).toContain('1/2 steps');
  expect(Array.from(document.querySelectorAll('[data-phase]')).map((phase) => `${phase.textContent}:${phase.getAttribute('data-tone')}`)).toEqual(['Build:completed', 'Git:building', 'Push:planned']);
  expect(text()).toContain('Tagging & pushing git…');
  expect(buttons()).toEqual([]);

  // held: why, and Retry release or Dismiss
  await show([release({ state: 'held', lastError: 'docker push refused', publishPhase: 'push' })]);
  expect(badges()[0]).toBe('Failed');
  expect(text()).toContain('Release failed: docker push refused');
  await click('Retry release');
  expect(actions.retry).toHaveBeenCalledExactlyOnceWith(MILESTONE);
  actions.decide.mockRejectedValueOnce(new Error('release is running'));
  await click('Dismiss');
  expect(actions.decide).toHaveBeenLastCalledWith(MILESTONE, 'dismiss', undefined);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('release is running');

  // shipped after the card was posted: released, its commit, and a quiet way to the Releases screen
  await show([release({ state: 'released', releasedAt: CARD_AT + 1, commitId: 'abcdef1234567890' })]);
  expect(badges()).toEqual(['Released v1.2.0', 'Release']);
  expect(document.querySelector('code')?.textContent).toBe('abcdef1');
  expect(buttons()).toEqual(['Releases']);
  await click('Releases');
  expect(actions.openReleases).toHaveBeenCalledOnce();

  // every row wraps at 390px and every colour is a token
  const rows = Array.from(document.querySelectorAll('[data-slot="settled"] > div, [data-slot="card"] > div > div:has([data-slot="badge"])'));
  expect(rows).toHaveLength(2); // the head and the footer
  for (const row of rows) expect(row.className).toMatch(/min-w-0.*flex-wrap|flex-wrap.*min-w-0/);
  expect(document.body.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i);
});

test('an open release that vanishes without shipping reads Dismissed; with no release to follow the card is history told by the chat, and a release shipped before the card is not its own', async () => {
  const gone = mount({ cardAt: CARD_AT });
  await gone.show([release()]);
  await gone.show([]);
  expect(badges()).toEqual(['Dismissed', 'Release']);
  expect(document.querySelector('[data-slot="settled"]')?.textContent).toBe('Dismissed: these slices were not released.');
  expect(buttons()).toEqual([]);
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';

  const old = mount({ cardAt: CARD_AT, settledAnswer: 'Milestone removed' });
  await old.show([release({ state: 'released', releasedAt: CARD_AT - 1 })]);
  expect(badges()).toEqual(['Settled', 'Release']);
  expect(text()).toContain('M6 · Web shell');
  expect(text()).toContain('Slices7');
  expect(document.querySelector('[data-slot="settled"]')?.textContent).toBe('Milestone removed');
  expect(buttons()).toEqual([]);
});
