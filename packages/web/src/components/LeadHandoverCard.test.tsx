// @vitest-environment jsdom
import type { SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { ChatFeed, type ChatActions } from './ChatFeed';
import type { ChatItem } from './chat-exchanges';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// the card is a row of the virtualized feed, which draws only what fits a viewport
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);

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
    <ChatFeed items={items} turns={new Map()} running={false} openNeeds={null} actions={actions} onOpenChat={open} handover={{ itemId: 1, from: FROM, capturedAt: 1, sourceMode: 'transcript', load }} />
  );
  act(() => root.render(feed([])));
  expect(host.textContent).toContain('Saved chat history');
  expect(load).not.toHaveBeenCalled();

  await press('View handover');
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  await press('Retry');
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
  const feed = (items: readonly ChatItem[]) => <ChatFeed items={items} turns={new Map()} running={false} openNeeds={null} actions={actions} handover={{ ...named, load }} />;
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
  act(() => root.render(<ChatFeed items={items} turns={new Map()} running={false} openNeeds={null} actions={actions} readOnly />));
  expect(host.querySelectorAll('section[aria-label="Handover brief"]')).toHaveLength(1);
  expect(host.textContent).toContain('Live conversation copy');
  expect(button('Yes, release')).toBeUndefined();
});
