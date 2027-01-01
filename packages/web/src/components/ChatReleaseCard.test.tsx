// @vitest-environment jsdom
import { openWire } from '../transport/fake-wire';
import type { MilestoneId, ReleaseOutcome } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { type ViewValue } from '../transport/ws';
import { ChatReleaseCard, type ReleaseActions } from './ChatReleaseCard';
type Release = ViewValue<'releases'>['releases'][number];
type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string }; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
const MILESTONE = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b' as MilestoneId;
const OTHER = '11111111-0000-4000-8000-000000000001' as MilestoneId;
const CARD_AT = 5_000;
const release = (over: Partial<Release> = {}): Release => ({
  releaseId: 'rel-1', milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Web shell', version: 'v1.2.0', baseVersion: 'v1.1.0', state: 'awaiting_gate',
  notes: '', notYet: false, notYetNote: null, steps: [], lastError: null, publishPhase: null, commitId: null, releasedAt: null, updatedAt: CARD_AT, ...over,
});
const roots: Root[] = [];
afterEach(() => { act(() => roots.splice(0).forEach((root) => root.unmount())); document.body.innerHTML = ''; });

/** The card mounted on a fake wire: `show` pushes the `releases` view it subscribed to. */
function mount(props: { readonly releaseRef?: string; readonly cardAt?: number; readonly settledAnswer?: string | null; readonly releaseOutcome?: ReleaseOutcome } = {}) {
  const { sent, events, socket } = openWire<Sent>();
  const actions = { projectId: 'p1', decide: vi.fn(() => Promise.resolve()), setVersion: vi.fn(() => Promise.resolve()), openReleases: vi.fn() } satisfies ReleaseActions;
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <ChatReleaseCard releaseRef={MILESTONE} title="M6 · Web shell" stats={[{ label: 'Slices', value: '7' }]} releases={actions} {...props} />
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
  expect(document.querySelector('[aria-busy="true"]')).not.toBeNull(); // calm until the view arrives: no buttons flicker in
  expect(buttons()).toEqual([]);
  await show([release({ state: 'pending' })]);
  expect(current()).toBe('Verify, active');
  await show([release({ state: 'running', steps: [{ name: 'release_notes', type: 'agent', status: 'running' }, { name: 'verify', type: 'command', status: 'pending' }] })]);
  expect(current()).toBe('Draft, active');
  await show([release({ notes: '## Changes\n\n- Cards update live' }), release({ releaseId: 'rel-0', milestoneId: OTHER, state: 'held' })]);
  expect(current()).toBe('Approval, active');
  expect(buttons()).toEqual(['Release notes', 'Patch', 'Minor', 'Major', 'Custom', 'Publish', 'Not yet', 'Abort']);
  await click('Major');
  expect(actions.setVersion).toHaveBeenLastCalledWith('rel-1', 'v2.0.0');
  await click('Release notes');
  await click('Publish');
  expect(actions.decide).toHaveBeenLastCalledWith('rel-1', 'go', undefined);
  await click('Not yet');
  const note = document.querySelector('textarea') as HTMLTextAreaElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, '  after the demo ');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Hold it back');
  expect(actions.decide).toHaveBeenLastCalledWith('rel-1', 'notYet', 'after the demo');
  await show([release({ notYet: true, notYetNote: 'after the demo' })]);
  expect(buttons()).toEqual(['Patch', 'Minor', 'Major', 'Custom', 'Publish', 'Abort']); // already held back: no second Not yet
  // Publishing shows the current phase separately from the recorded workflow.
  const steps = [{ name: 'build', type: 'build', status: 'succeeded' }, { name: 'publish', type: 'publish', status: 'running' }] as const;
  await show([release({ state: 'running', publishPhase: 'git', steps: [...steps] })]);
  expect(current()).toBe('Git, active');
  expect(buttons()).toEqual([]);
  await act(async () => document.querySelector<HTMLElement>('details > summary')?.click());
  await show([release({ state: 'held', lastError: 'Check failed', steps: [{ name: 'verify', type: 'command', status: 'failed' }] })]);
  expect(text()).toContain('Verify, failed');
  expect(buttons()).toEqual(expect.arrayContaining(['Ask Lead to fix', 'Try again', 'Dismiss']));
  expect(text()).toContain('Dismiss cancels and removes this pending release');
  await show([release({ state: 'held', steps: [
    { name: 'verify', type: 'command', status: 'succeeded' },
    { name: 'approval', type: 'gate', status: 'failed' },
  ] })]);
  expect(text()).toContain('Release couldn’t be prepared');
  expect(text()).not.toContain('Release checks failed');
  await show([release({ state: 'held', lastError: 'docker push refused', publishPhase: 'push' })]);
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Release couldn’t be published');
  expect(text()).toContain('Push, failed');
  await click('Try again');
  expect(actions.decide).toHaveBeenLastCalledWith('rel-1', 'retry', undefined);
  // past the point of no return (git tagged, images pushing) it can be retried but no longer dismissed
  expect(buttons()).not.toContain('Dismiss');
  expect(text()).not.toContain('Dismiss cancels');
  await show([release({ state: 'held', lastError: 'docker build failed', publishPhase: 'build' })]);
  actions.decide.mockRejectedValueOnce(new Error('release is running'));
  await click('Dismiss');
  expect(actions.decide).toHaveBeenLastCalledWith('rel-1', 'dismiss', undefined);
  // shipped after the card was posted: released, its commit, and a quiet way to the Releases screen
  await show([release({ state: 'released', releasedAt: CARD_AT + 1, commitId: 'abcdef1234567890' })]);
  await act(async () => document.querySelector('summary')?.click());
  expect(document.querySelector('code')?.textContent).toBe('abcdef1');
  expect(buttons()).toEqual(['Releases']);
  await click('Releases');
  expect(actions.openReleases).toHaveBeenCalledOnce();
});

const item = (over: Partial<NonNullable<Release['publishPlan']>['items'][number]>): NonNullable<Release['publishPlan']>['items'][number] => ({
  id: 'primary', label: 'App', image: 'acme/app', tags: ['1.2.0'], included: true, defaultIncluded: true, reason: 'primary', defaultReason: 'primary',
  locked: true, hasVerify: false, probeStatus: 'exists', probeError: null, ...over,
});
const PLAN = (items: ReturnType<typeof item>[]): NonNullable<Release['publishPlan']> => ({ computedAt: CARD_AT, baseCommitId: null, headCommitId: 'abcdef1', items });
const switches = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
test('a multi-image release shows its publish plan at the gate with companion toggles and Check images again, a Verify phase while publishing, and shipped digests; a single-image one shows none of it', async () => {
  const { show, sent, answerLast } = mount({ cardAt: CARD_AT });
  const calls = () => sent.filter((message) => message.call?.name === 'release.decide').map((message) => message.call?.input);
  await show([release()]);
  const api = item({ id: 'api', label: 'API', image: 'acme/api', reason: 'unchanged', defaultReason: 'unchanged', locked: false, included: false, defaultIncluded: false, probeStatus: 'error', probeError: 'registry timed out', hasVerify: true });
  await show([release({ publishPlan: PLAN([item({}), api]) })]);
  expect(switches().map((each) => each.disabled)).toEqual([true, false]); // the primary is locked in
  expect(text()).toContain('Couldn’t verify container images');
  await act(async () => switches()[1]?.click());
  await answerLast('release.decide');
  await click('Check images again');
  expect(calls()).toEqual([{ releaseId: 'rel-1', decision: 'set_images', imageOverrides: { api: true } }, { releaseId: 'rel-1', decision: 'reprobe' }]);
  await show([release({ imagesUnchecked: true })]);
  await click('Check images');
  expect(calls().at(-1)).toEqual({ releaseId: 'rel-1', decision: 'reprobe' });
  const publishPlan = PLAN([item({}), { ...api, probeStatus: 'exists', probeError: null, unwatchedSources: ['db/readiness.py'] }]);
  await show([release({ state: 'running', publishPhase: 'verify', publishPlan })]);
  expect(switches().every((each) => each.disabled)).toBe(true);
  const warnings = () => Array.from(document.querySelectorAll('li [role="alert"]'), (alert) => alert.textContent);
  const planned = warnings();
  expect(planned).toEqual([expect.stringContaining('API copies db/readiness.py')]);
  await show([release({
    state: 'released', releasedAt: CARD_AT + 1, publishPlan,
    publishedImages: [
      { id: api.id, label: api.label, image: api.image, tags: api.tags, status: 'skipped', reason: api.reason, digest: null, verified: false },
      { id: 'primary', label: 'App', image: 'acme/app', tags: ['1.2.0'], status: 'pushed', reason: 'primary', digest: 'sha256:abc', verified: false },
    ],
  })]);
  await act(async () => document.querySelector('summary')?.click());
  expect(warnings()).toEqual(planned);
  expect(document.querySelector('li[data-status="skipped"] [role="alert"]')?.textContent).toBe(planned[0]);
});

test('a changed companion whose tag already exists shows a gate alert both when overwriting and when excluded as stale', async () => {
  const { show } = mount({ cardAt: CARD_AT });
  const drifted = item({
    id: 'signer', label: 'Signer', image: 'acme/signer', tags: ['46.2.3'], locked: false,
    included: true, defaultIncluded: true, reason: 'watch_paths_changed', defaultReason: 'watch_paths_changed',
    baseCommitId: 'c16abcdef', overwritesExistingTag: true, probeStatus: 'exists', probeError: null,
  });
  await show([release({ publishPlan: PLAN([item({}), drifted]) })]);
  expect(document.querySelector('li [role="alert"]')?.textContent).toBe(
    'Signer source changed since c16abcd and acme/signer:46.2.3 already exists on the registry; publishing will overwrite that tag.',
  );
  await show([release({ publishPlan: PLAN([item({}), { ...drifted, included: false, reason: 'owner_override' }]) })]);
  expect(document.querySelector('li [role="alert"]')?.textContent).toBe(
    'Signer source changed since c16abcd and acme/signer:46.2.3 already exists on the registry; skipping it will leave that tag stale.',
  );
});

test('a card bound by the release\'s own id, as a tool posts it, follows that release', async () => {
  const { show } = mount({ releaseRef: 'rel-1' });
  await show([release({})]);
  expect(current()).toBe('Approval, active');
});

test('a settled card reads its recorded outcome code whatever the wording says, and a card saved without one by its answer', async () => {
  const cases = [
    { props: { settledAnswer: 'Shipped as v1.2.0', releaseOutcome: 'released' as const }, shown: 'Shipped as v1.2.0', not: 'Settled' },
    { props: { settledAnswer: 'Thrown away', releaseOutcome: 'dismissed' as const }, shown: 'these slices were not released', not: 'Settled' },
    { props: { settledAnswer: 'Released v1.2.0' }, shown: 'Released v1.2.0', not: 'Settled' },
    { props: { settledAnswer: 'Dismissed' }, shown: 'these slices were not released', not: 'Settled' },
  ];
  for (const { props, shown, not } of cases) {
    const { show } = mount({ cardAt: CARD_AT, ...props });
    await show([]);
    expect(text()).toContain(shown);
    expect(text()).not.toContain(not);
    act(() => roots.splice(0).forEach((root) => root.unmount()));
    document.body.innerHTML = '';
  }
});
