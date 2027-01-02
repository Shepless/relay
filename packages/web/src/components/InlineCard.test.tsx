// @vitest-environment jsdom
import { act } from 'react';
import { type RunId, type SessionId } from '@relay-v3/contract';
import { ApprovalCard } from './ApprovalCard';
import { ArchitectureReviewCard } from './ArchitectureReviewCard';
import { PlaybookRunCard } from './PlaybookRunCard';
import { afterEach, expect, test, vi, describe, beforeAll, afterAll } from 'vitest';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { createRoot } from 'react-dom/client';
import { type ArchitectureReview, type ChatItem } from './chat-exchanges';
import { ChatFeed, type ChatActions } from './ChatFeed';

afterEach(unmountPages);

test('failed runs and reviews stay visible outside any collapsed strip, with their diagnostics one click away', () => {
  act(() => pageRoot().render(<>
    <PlaybookRunCard actions={null} openRecord={null} run={{
      runId: '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b' as RunId, workflowSlug: 'investigate',
      title: 'Investigate', objective: 'Check build', initiatedBy: 'owner', state: 'failed', steps: [], error: 'Step failed',
    }} />
    <ArchitectureReviewCard actions={null} review={{
      runId: 'review', label: 'Failed', state: 'failed', checkedAreas: 0, totalAreas: 1,
      checkedFiles: 0, totalFiles: 1, startedAt: 0, endedAt: 1, error: 'Review failed',
    }} />
  </>));
  const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="owner-surface"]'));
  expect(cards).toHaveLength(2);
  for (const [index, card] of cards.entries()) {
    expect(card.closest('details')).toBeNull();
    expect(card.getAttribute('role')).toBe('alert');
    expect(card.querySelector('svg.lucide-octagon-x')).not.toBeNull();
    act(() => card.querySelector<HTMLElement>('[data-slot="surface-details"] button')!.click());
    expect(card.textContent).toContain(index === 0 ? 'Step failed' : 'Review failed');
  }
});

test.each([
  ['Remove — failed: Slice is queued', false],
  ['Action unconfirmed. Check the current state.', false],
  ['Dismissed', true],
] as const)('approval visibility for %s', (resolved, skipped) => {
  act(() => pageRoot().render(
    <ApprovalCard questions={[{ key: 'remove', title: 'Remove slice?', questionKind: 'approval', options: [{ label: 'Remove', description: '' }] }]}
      open={false} skipped={skipped} resolved={resolved} onResolved={vi.fn()} answer={vi.fn()} upload={vi.fn()} />,
  ));
  const card = document.querySelector('details')!;
  expect(card.open).toBe(!skipped);
  expect(card.querySelector(skipped ? 'summary svg.lucide-clock' : 'summary svg.lucide-octagon-x')).not.toBeNull();
});

describe('ArchitectureReviewCard', () => {
  const cleanups: (() => void)[] = [];
  beforeAll(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  });
  afterEach(() => cleanups.splice(0).forEach((done) => done()));

  function render(review: ArchitectureReview, open = vi.fn()) {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    cleanups.push(() => { act(() => root.unmount()); host.remove(); });
    act(() => root.render(<ArchitectureReviewCard review={review} actions={{ open }} />));
    return { host, open };
  }

  test('running review card shows area progress and opens Architecture', () => {
    const { host, open } = render({
      runId: 'run-1',
      state: 'running',
      label: 'Checking 2 of 6 areas',
      checkedAreas: 2,
      totalAreas: 6,
      checkedFiles: 10,
      totalFiles: 30,
      startedAt: 1_000,
      endedAt: null,
      runner: 'claude',
      model: 'claude-sonnet-4-6',
    });
    expect(host.textContent).toContain('System Architecture review');
    expect(host.textContent).toContain('Checking 2 of 6 areas');
    act(() => {
      const button = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Open Architecture'));
      button?.click();
    });
    expect(open).toHaveBeenCalledTimes(1);
  });

  test('completed review card shows three honest counts without percentages', () => {
    const { host } = render({
      runId: 'run-2',
      state: 'completed',
      label: 'Finished',
      checkedAreas: 6,
      totalAreas: 6,
      checkedFiles: 30,
      totalFiles: 30,
      startedAt: 1_000,
      endedAt: 61_000,
      stats: { issues: 3, boundaryBreaks: 1, uncoveredFolders: 2 },
    });
    expect(host.textContent).toContain('Completed');
    expect(host.textContent).not.toContain('%');
  });

  test('paused and failed cards show their status and error message', () => {
    const paused = render({
      runId: 'run-3',
      state: 'paused',
      label: 'Paused',
      checkedAreas: 1,
      totalAreas: 4,
      checkedFiles: 5,
      totalFiles: 20,
      startedAt: 1_000,
      endedAt: 10_000,
      error: 'Resume to continue.',
    });
    expect(paused.host.textContent).toContain('Paused');
    expect(paused.host.textContent).not.toContain('You stopped');

    const failed = render({
      runId: 'run-4',
      state: 'failed',
      label: 'Failed',
      checkedAreas: 0,
      totalAreas: null,
      checkedFiles: 0,
      totalFiles: null,
      startedAt: 1_000,
      endedAt: 2_000,
      error: 'Model unavailable.',
    });
    expect(failed.host.textContent).toContain('Architecture check couldn’t finish');
  });
});

describe('LeadHandoverCard', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  // the card is a row of the virtualized feed, which draws only what fits a viewport
  const viewport: { mockRestore: () => void }[] = [];
  beforeAll(() => {
    viewport.push(
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600),
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100),
    );
  });
  afterAll(() => viewport.splice(0).forEach((spy) => spy.mockRestore()));

  const FROM = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' as SessionId;
  const TEXT = JSON.stringify({
    version: 1,
    snapshot: { activeSlices: [{ title: 'Runner' }, { title: 'Card' }] },
    conversation: { focus: '<img src=x onerror=alert(1)>', decisions: '- [a link](http://x)\n- **bold**', deferredRejected: 'None known', preferences: 'Plain', openQuestions: 'None known' },
  });
  const actions: ChatActions = {
    answer: () => Promise.resolve(),
    loadSlicePlan: () => Promise.resolve(''),
    release: () => Promise.resolve(),
    move: () => Promise.resolve(),
    upload: () => Promise.resolve(''),
    fileUrl: (path) => path,
    filesExist: () => Promise.resolve([]),
    loadItemBlob: () => Promise.resolve(''),
  };

  let unmount = () => {};
  afterEach(() => unmount());

  function mount() {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    unmount = () => {
      act(() => root.unmount());
      host.remove();
    };
    const button = (name: string) => Array.from(host.querySelectorAll('button')).find((each) => each.textContent === name);
    const press = async (name: string) => act(async () => button(name)?.click());
    return { host, root, button, press };
  }

  test('a long brief is read once when opened, retried after a failure, kept while the feed pages, and drawn as plain text', async () => {
    const load = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(TEXT);
    const open = vi.fn();
    const { host, root, press } = mount();
    const feed = (items: readonly ChatItem[]) => (
      <ChatFeed items={items} turns={new Map()} running={false} actions={actions} onOpenChat={open} handover={{ itemId: 1, from: FROM, capturedAt: 1, sourceMode: 'transcript', load }} />
    );
    act(() => root.render(feed([])));
    expect(host.textContent).toContain('Saved chat history');
    expect(load).not.toHaveBeenCalled();

    await press('View handover');
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await press('Try again');
    expect(host.textContent).toContain('Active slices · 2');
    expect(host.textContent).toContain('Recent decisions · 2');
    expect(host.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(host.querySelector('img, a, strong')).toBeNull();

    act(() => root.render(feed([{ kind: 'assistant_message', id: 9, ordinal: 900, turnId: 1, at: 1, streaming: false, text: 'later' }])));
    await press('Hide handover');
    await press('View handover');
    expect(load).toHaveBeenCalledTimes(2);

    await press('Open archived chat');
    expect(open).toHaveBeenCalledWith(FROM);
  });

  test('a short brief left open keeps its text when the feed pages its item away', async () => {
    const load = vi.fn<() => Promise<string>>();
    const { host, root, press } = mount();
    const named = { itemId: 1, from: FROM, capturedAt: 1, sourceMode: 'fork' as const };
    const feed = (items: readonly ChatItem[]) => <ChatFeed items={items} turns={new Map()} running={false} actions={actions} handover={{ ...named, load }} />;
    act(() => root.render(feed([{ kind: 'lead_handover', id: 1, ordinal: 1, turnId: null, at: 1, streaming: false, from: FROM, capturedAt: 1, sourceMode: 'fork', text: TEXT }])));
    await press('View handover');
    act(() => root.render(feed([{ kind: 'assistant_message', id: 9, ordinal: 900, turnId: 1, at: 1, streaming: false, text: 'later' }])));
    expect(host.textContent).toContain('Recent decisions · 2');
    expect(host.querySelector('[aria-label="Loading the handover"]')).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  test('a read-only chat shows its brief item and offers no answer to an open question', () => {
    const { host, root, button } = mount();
    const items: ChatItem[] = [
      { kind: 'lead_handover', id: 1, ordinal: 1, turnId: null, at: 1, streaming: false, from: FROM, capturedAt: 1, sourceMode: 'fork', text: TEXT },
      { kind: 'question', id: 2, ordinal: 2, turnId: 1, at: 1, streaming: false, title: 'Release?', questionKind: 'choice', state: 'open', answer: null, options: [{ id: '1', label: 'Yes, release' }] },
    ];
    act(() => root.render(<ChatFeed items={items} turns={new Map()} running={false} actions={actions} readOnly />));
    expect(host.querySelectorAll('section[aria-label="Handover brief"]')).toHaveLength(1);
    expect(host.textContent).toContain('Live conversation copy');
    expect(button('Yes, release')).toBeUndefined();
  });
});
