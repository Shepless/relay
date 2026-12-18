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
type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string }; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };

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
  const answerLast = (name: string) =>
    act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: sent.filter((message) => message.call?.name === name).at(-1)?.callId, answer: { name, output: { ok: true } } })));
  return { actions, sub, show, sent, answerLast };
}

const text = () => document.body.textContent ?? '';
const current = () => document.querySelector('[aria-current="step"]')?.textContent;
const badges = () => Array.from(document.querySelectorAll('[data-slot="card-head"] > div > *')).map((badge) => badge.textContent);
const buttons = () => Array.from(document.querySelectorAll('button')).map((each) => each.textContent?.trim());
const button = (label: string) => {
  const found = Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === label);
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: string) => act(async () => button(label).click());

test('a live release follows preparation, approval, publishing, retry and shipment through the releases view', async () => {
  const { actions, sub, show } = mount({ cardAt: CARD_AT });
  expect(sub?.view?.name).toBe('releases');
  expect(document.querySelector('[aria-busy="true"] .shimmer')).not.toBeNull(); // calm until the view arrives: no buttons flicker in
  expect(buttons()).toEqual([]);

  await show([release({ state: 'pending' })]);
  expect(current()).toBe('Verify, active');
  await show([release({ state: 'running', steps: [{ name: 'release_notes', type: 'agent', status: 'running' }, { name: 'verify', type: 'command', status: 'pending' }] })]);
  expect(current()).toBe('Draft, active');
  expect(text()).toContain('Verify, pending');
  expect(text()).toContain('Writing release notes.');

  await show([release({ notes: '## Changes\n\n- Cards update live' }), release({ releaseId: 'rel-0', milestoneId: OTHER, state: 'held' })]);
  expect(text()).toContain('Releasev1.2.0Needs approval');
  expect(current()).toBe('Approval, active');
  expect(text()).toContain('M6 · Web shell');
  expect(buttons()).toEqual(['Release notes', 'Publish', 'Not yet', 'Abort']);
  expect(text()).toContain('Cards update live');
  await click('Release notes');
  expect(text()).not.toContain('Cards update live');
  await click('Publish');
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
  expect(buttons()).toEqual(['Publish', 'Abort']); // already held back: no second Not yet

  // Publishing shows the current phase separately from the recorded workflow.
  const steps = [{ name: 'build', type: 'build', status: 'succeeded' }, { name: 'publish', type: 'publish', status: 'running' }] as const;
  await show([release({ state: 'running', publishPhase: 'git', steps: [...steps] })]);
  expect(current()).toBe('Git, active');
  expect(text()).toContain('Build, doneGit, activePush, pending');
  expect(text()).toContain('Tagging & pushing git…');
  expect(buttons()).toEqual([]);
  await act(async () => document.querySelector<HTMLElement>('details > summary')?.click());
  const workflow = document.querySelector('details[open] ol[aria-label="Steps"]');
  expect(workflow?.querySelector('[data-tone="done"]')?.closest('li')?.textContent).toBe('Build, done');
  expect(workflow?.querySelector('[aria-current="step"] [data-tone="active"]')?.closest('li')?.textContent).toBe('Publish, active');

  await show([release({ state: 'held', lastError: 'Check failed', steps: [{ name: 'verify', type: 'command', status: 'failed' }] })]);
  expect(text()).toContain('Verify, failed');
  expect(buttons()).toEqual(['Retry', 'Abort']);

  // held: why, and Retry or Abort
  await show([release({ state: 'held', lastError: 'docker push refused', publishPhase: 'push' })]);
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Release failed: docker push refused');
  expect(text()).toContain('Push, failed');
  await click('Retry');
  expect(actions.retry).toHaveBeenCalledExactlyOnceWith(MILESTONE);
  // past the point of no return (git tagged, images pushing) it can be retried but no longer dismissed
  expect(buttons()).not.toContain('Abort');
  await show([release({ state: 'held', lastError: 'docker build failed', publishPhase: 'build' })]);
  actions.decide.mockRejectedValueOnce(new Error('release is running'));
  await click('Abort');
  expect(actions.decide).toHaveBeenLastCalledWith(MILESTONE, 'dismiss', undefined);
  expect(text()).toContain('release is running');

  // shipped after the card was posted: released, its commit, and a quiet way to the Releases screen
  await show([release({ state: 'released', releasedAt: CARD_AT + 1, commitId: 'abcdef1234567890' })]);
  expect(document.querySelector('details:not([open]) > summary')?.textContent).toContain('Released v1.2.0');
  await act(async () => document.querySelector('summary')?.click());
  expect(document.querySelector('code')?.textContent).toBe('abcdef1');
  expect(buttons()).toEqual(['Releases']);
  await click('Releases');
  expect(actions.openReleases).toHaveBeenCalledOnce();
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

test('approval shows only enabled stages and checks off a succeeded draft when verification is disabled', async () => {
  const { show } = mount();
  await show([release({ steps: [
    { name: 'release_notes', type: 'agent', status: 'succeeded' },
    { name: 'gate', type: 'gate', status: 'waiting' },
    { name: 'publish', type: 'command', status: 'pending' },
  ] })]);

  expect(Array.from(document.querySelectorAll('ol[aria-label="Steps"] > li'), (step) => step.textContent))
    .toEqual(['Draft, done', 'Approval, active', 'Publish, pending']);
});

test('a recorded shipment outside the releases view still renders a released strip with its title and stats', async () => {
  const { show } = mount({ cardAt: CARD_AT, settledAnswer: 'Released v1.2.0' });
  await show([]);

  const summary = document.querySelector<HTMLElement>('details[data-slot="card"]:not([open]) > summary');
  expect(summary?.textContent).toBe('Released v1.2.0· M6 · Web shell');
  await act(async () => summary?.click());
  expect(document.querySelector('details[open] [data-slot="settled"]')?.textContent).toBe('Slices7');
});

const item = (over: Partial<NonNullable<Release['publishPlan']>['items'][number]>): NonNullable<Release['publishPlan']>['items'][number] => ({
  id: 'primary', label: 'App', image: 'acme/app', tags: ['1.2.0'], included: true, defaultIncluded: true, reason: 'primary', defaultReason: 'primary',
  locked: true, hasVerify: false, probeStatus: 'exists', probeError: null, ...over,
});
const PLAN = (items: ReturnType<typeof item>[]): NonNullable<Release['publishPlan']> => ({ computedAt: CARD_AT, baseCommitId: null, headCommitId: 'abcdef1', items });
const switches = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="switch"]'));

test('a multi-image release shows its publish plan at the gate with companion toggles and Retry probe, a Verify phase while publishing, and shipped digests; a single-image one shows none of it', async () => {
  const { show, sent, answerLast } = mount({ cardAt: CARD_AT });
  const calls = () => sent.filter((message) => message.call?.name === 'release.decide').map((message) => message.call?.input);
  await show([release()]);
  expect(text()).not.toContain('Images to publish'); // single image: unchanged

  const api = item({ id: 'api', label: 'API', image: 'acme/api', reason: 'unchanged', defaultReason: 'unchanged', locked: false, included: false, defaultIncluded: false, probeStatus: 'error', probeError: 'registry timed out', hasVerify: true });
  await show([release({ publishPlan: PLAN([item({}), api]) })]);
  expect(text()).toContain('acme/app:1.2.0');
  expect(switches().map((each) => each.disabled)).toEqual([true, false]); // the primary is locked in
  expect(text()).toContain('could not be checked for API: registry timed out');
  await act(async () => switches()[1]?.click());
  await answerLast('release.decide');
  await click('Retry probe');
  expect(calls()).toEqual([{ releaseId: 'rel-1', decision: 'set_images', imageOverrides: { api: true } }, { releaseId: 'rel-1', decision: 'reprobe' }]);

  // a plan the recipe change dropped is asked about again before the release can go
  await show([release({ imagesUnchecked: true })]);
  expect(text()).toContain('have not been checked');
  await click('Reprobe');
  expect(calls().at(-1)).toEqual({ releaseId: 'rel-1', decision: 'reprobe' });

  // a verify command makes Verify a publish phase between Build and Git
  await show([release({ state: 'running', publishPhase: 'verify', publishPlan: PLAN([item({}), { ...api, probeStatus: 'exists', probeError: null }]) })]);
  expect(text()).toContain('Build, doneVerify, activeGit, pendingPush, pending');
  expect(switches().every((each) => each.disabled)).toBe(true);

  // a retry after a partial push shows the digest of what the last attempt already pushed
  await show([release({
    state: 'held', publishPhase: 'push', publishPlan: PLAN([item({}), api]),
    publishedImages: [{ id: 'primary', label: 'App', image: 'acme/app', tags: ['1.2.0'], status: 'pushed', reason: 'primary', digest: `ghcr.io/acme/app@sha256:${'c3'.repeat(32)}`, verified: false }],
  })]);
  expect(text()).toContain('Pushed');
  expect(text()).toContain('sha256:c3c3c3c3c3c3');

  await show([release({
    state: 'released', releasedAt: CARD_AT + 1,
    publishedImages: [
      { id: 'primary', label: 'App', image: 'acme/app', tags: ['1.2.0'], status: 'pushed', reason: 'primary', digest: `ghcr.io/acme/app@sha256:${'a1'.repeat(32)}`, verified: true },
      { id: 'api', label: 'API', image: 'acme/api', tags: ['1.2.0'], status: 'skipped', reason: 'unchanged', digest: null, verified: false },
    ],
  })]);
  expect(text()).toContain('sha256:a1a1a1a1a1a1');
  expect(text()).not.toContain('a1'.repeat(32));
  expect(text()).toContain('Verified');
  expect(text()).toContain('Skipped · Unchanged');
  expect(document.querySelector('button[aria-label="Copy digest"]')).not.toBeNull();
});
