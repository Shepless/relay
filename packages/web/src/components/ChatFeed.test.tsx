// @vitest-environment jsdom
import type { MilestoneId, SessionId, SliceId } from '@relay-v3/contract';
import { act, createRef, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { HeaderSlotOutlet, HeaderSlotProvider } from '../layouts/header-slot';
import { SlideOverProvider } from '../layouts/slide-over';
import type { RelaySocket } from '../transport/ws';
import { VirtualList, type VirtualListHandle } from '../ui/virtual-list';
import { ChatFeed, type ChatActions } from './ChatFeed';
import type { ChatItem, TurnMeta } from './chat-exchanges';
import { useChatItems } from './lead-chat-state';
import { PageHeader, TopBar } from './relay/Shell';
import { AppShell, WorkspaceSplit } from './relay/Templates';

/** Each release card drawn, by its title, and whether it was offered: what the feed redrew. */
const releases: { readonly title: string; readonly live: boolean }[] = [];
vi.mock('./ChatReleaseCard', async (load) => {
  const real = await load<typeof import('./ChatReleaseCard')>();
  return {
    ...real,
    ChatReleaseCard: (props: Parameters<typeof real.ChatReleaseCard>[0]) => (releases.push({ title: props.title, live: props.live === true }), real.ChatReleaseCard(props)),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SLICE = '0b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f';
const MILESTONE = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';
const fence = (head: string, body: string) => `\`\`\`${head}\n${body}\n\`\`\``;
const card = (value: object) => fence('card', JSON.stringify(value));

const base = (id: number, streaming = false) => ({ id, ordinal: id, turnId: 1, at: 0, streaming });
const owner = (id: number, text: string): ChatItem => ({ kind: 'user_message', ...base(id), text, source: 'owner', attachments: [] });
const answer = (id: number, text: string, streaming = false): ChatItem => ({ kind: 'assistant_message', ...base(id, streaming), text });
const question = (id: number, title: string, labels: readonly string[], questionKind = 'choice'): ChatItem => ({
  kind: 'question', ...base(id), title, questionKind, state: 'open', answer: null,
  options: labels.map((label, index) => ({ id: `o${index}`, label })),
});

/**
 * One turn: Lead says what it will do, thinks, runs a command, edits a file, a notice, then answers. The engine marks
 * every item of a running turn as streaming, so the fixture does too; `upTo` cuts the turn where it has got to.
 */
const turn = (streaming: boolean, upTo = 7): ChatItem[] =>
  [
    { ...owner(1, 'Plan the Lead Chat screen'), streaming },
    answer(2, 'Looking at the composer first.', streaming),
    { kind: 'reasoning', ...base(3, streaming), text: 'weighing the composer against the board' },
    { kind: 'tool_call', ...base(4, streaming), callId: 'c1', title: 'git status --short && npm test', toolKind: 'execute', state: upTo === 5 ? 'running' : 'completed' },
    { kind: 'edits', ...base(5, streaming), files: [{ path: 'src/Composer.tsx', added: 12, removed: 3 }] },
    { kind: 'notice', ...base(6, streaming), noticeKind: 'check', text: 'Checks passed\nvitest: 41 passed in 2.1 s', state: null },
    answer(7, ['## Plan', 'Here is the plan for `M6/03`, **bold** first.', fence('ts', 'const sends = "Enter";')].join('\n\n'), streaming),
  ].slice(0, upTo) as ChatItem[];

/** Lead's newest answer with every inline card; an older one whose decision is closed and whose release and rate limit are history. */
const CARDS = [
  card({ type: 'slice', sliceId: SLICE, title: 'Lead Chat screen', summary: '3 checks' }),
  card({ type: 'decision', id: 'send-key', question: 'Which key sends?', options: ['Enter', { label: 'Ctrl + Enter', description: 'Enter adds a line' }] }),
  card({ type: 'handoff', from: { runner: 'claude', model: 'opus' }, to: { runner: 'codex', model: 'gpt-5.5' }, resetsAt: '14:20' }),
  card({ type: 'replan', summary: 'A check failed twice, so M6/03 was split.', changes: [{ mark: '+', name: 'M6/03b · Composer', note: 'new slice' }] }),
  card({ type: 'release', milestoneId: MILESTONE, title: 'M6 · Web shell', stats: [{ label: 'Slices', value: '7' }] }),
].join('\n\n');
const OLD = [
  card({ type: 'decision', id: 'old-key', question: 'Which theme first?', options: ['Dark'] }),
  card({ type: 'release', milestoneId: MILESTONE, title: 'M5 · Engine', stats: [] }),
  card({ type: 'handoff', from: { runner: 'claude', model: 'opus' }, to: { runner: 'codex', model: 'gpt-5.5' }, resetsAt: null }),
].join('\n\n');

/** Card actions that record what they were asked and succeed. */
function fakeActions() {
  return {
    answer: vi.fn(() => Promise.resolve()),
    loadSlicePlan: vi.fn(() => Promise.resolve('Outcome: the owner talks to Lead.')),
    release: vi.fn(() => Promise.resolve()),
    move: vi.fn(() => Promise.resolve()),
    upload: vi.fn(() => Promise.resolve('uploads/notes.md')),
    fileUrl: (path: string) => `/api/file/p-a/${path}`,
    filesExist: vi.fn(() => Promise.resolve([])),
    loadItemBlob: vi.fn((itemId: number) => Promise.resolve(`full output of item ${itemId}`)),
  } satisfies ChatActions;
}

function render(
  items: readonly ChatItem[],
  actions: ChatActions = fakeActions(),
  root: Root = createRoot(document.body.appendChild(document.createElement('div'))),
  extra: Partial<ComponentProps<typeof ChatFeed>> = {},
) {
  act(() =>
    root.render(
      <SlideOverProvider>
        <ChatFeed items={items} turns={new Map()} running={false} openNeeds={new Set(['send-key'])} actions={actions} {...extra} />
      </SlideOverProvider>,
    ),
  );
  return root;
}

function byText(text: string, selector = 'button'): HTMLElement {
  const match = Array.from(document.querySelectorAll<HTMLElement>(selector)).find((element) => element.textContent?.trim().includes(text));
  if (match === undefined) throw new Error(`no ${selector} reads ${text}`);
  return match;
}

const click = async (element: Element | null) => act(async () => (element as HTMLElement).click());
/** Types `text` into a textarea as React sees it. */
function type(box: Element | null, text: string) {
  const area = box as HTMLTextAreaElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(area, text);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const press = (key: string) => act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));

// jsdom lays nothing out: the list gets a 600 px viewport and each row measures 100 px, as a browser would draw them.
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
// a scroller is as tall as the rows it holds; an instant scroll lands at once, as a browser's does, while jsdom has no
// smooth scroll, so that call is only recorded
vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
  return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0;
});
const scrollTo = vi.fn(function (this: HTMLElement, to: ScrollToOptions) {
  if (to.behavior !== 'smooth' && to.top !== undefined) this.scrollTop = to.top;
});
HTMLElement.prototype.scrollTo = scrollTo as unknown as HTMLElement['scrollTo'];

const scroller = () => document.querySelector<HTMLElement>('[role="list"]') as HTMLElement;
const atBottom = () => scroller().scrollTop === scroller().scrollHeight;
/** The reader drags the list to `top`, as a browser reports it. */
const scrollTop = (top: number) => act(() => void ((scroller().scrollTop = top), scroller().dispatchEvent(new Event('scroll'))));
const chat = (length: number) => Array.from({ length }, (_, index) => (index % 2 === 0 ? owner(index + 1, `ask ${index}`) : answer(index + 1, `reply ${index}`)));

afterEach(() => {
  document.body.innerHTML = '';
});

test("a chat's catch-up is held until its last page, and opening it again on the same connection shows its items at once and resumes past them", () => {
  let deliver: (more: boolean, items: readonly ChatItem[]) => void = () => undefined;
  const subscribed: object[] = [];
  const socket = {
    subscribeStream: (stream: object, handlers: { onChunks: (chunks: object[]) => void }) => {
      subscribed.push(stream);
      deliver = (more, items) => act(() => handlers.onChunks([{ stream: { name: 'chat', chunk: { items, more } } }]));
      return () => undefined;
    },
  } as unknown as RelaySocket;
  let shown: ReturnType<typeof useChatItems> | null = null;
  const Probe = () => {
    shown = useChatItems(socket, 'p-a', 'c1' as SessionId);
    return null;
  };
  const mount = () => {
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    act(() => root.render(<Probe />));
    return root;
  };
  const first = mount();
  expect(subscribed.at(-1)).toEqual({ name: 'chat', projectId: 'p-a', sessionId: 'c1', tail: 100 }); // nothing kept: only the newest page is read
  deliver(true, chat(2));
  expect(shown).toMatchObject({ caughtUp: false, items: [] }); // a part-delivered chat is never shown
  deliver(false, chat(4).slice(2));
  expect(shown).toMatchObject({ caughtUp: true, items: chat(4) });
  act(() => first.unmount());

  const again = mount();
  const kept = shown!.items;
  expect(shown).toMatchObject({ caughtUp: true, items: chat(4) }); // before any catch-up arrives
  expect(subscribed.at(-1)).toMatchObject({ after: 4 }); // resumes past the kept items, not from the first
  deliver(false, []); // nothing new while away: the items shown are left as they were
  expect(shown!.items).toBe(kept);
  deliver(false, chat(5).slice(4));
  expect(shown).toMatchObject({ items: chat(5) });
  act(() => again.unmount());
});

test('a following list reports leaving and reaching the end only when that flips, and scrollToEnd glides to the last row, never cut short by rows arriving', () => {
  const onAtEndChange = vi.fn();
  const handle = createRef<VirtualListHandle>();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const draw = (rows: readonly number[]) =>
    act(() => root.render(<VirtualList ref={handle} label="Rows" followEnd items={rows} estimateSize={100} getKey={(row) => row} renderItem={(row) => `row ${row}`} onAtEndChange={onAtEndChange} />));
  const rows = (length: number) => Array.from({ length }, (_, index) => index);
  const reachEnd = () => scrollTop(scroller().scrollHeight - 600);
  draw(rows(50));
  expect(atBottom()).toBe(true);
  scrollTop(3000);
  scrollTop(2000);
  expect(onAtEndChange.mock.calls).toEqual([[false]]); // one flip, however far the reader goes
  draw(rows(51));
  expect(scroller().scrollTop).toBe(2000); // scrolled up: new rows do not pull the reader down

  scrollTo.mockClear();
  act(() => handle.current?.scrollToEnd());
  expect(onAtEndChange.mock.calls).toEqual([[false], [true]]);
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }));
  scrollTo.mockClear();
  draw(rows(52)); // Lead streams while the glide is under way
  expect(scroller().scrollTop).toBe(2000); // no snap cuts the glide short
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' })); // it glides on to the new end
  reachEnd();
  draw(rows(53));
  expect(atBottom()).toBe(true); // landed: following again

  scrollTop(2000);
  reachEnd(); // the reader drags back down to the end
  reachEnd();
  expect(onAtEndChange.mock.calls).toEqual([[false], [true], [false], [true]]);
  act(() => root.unmount());
});

test('scrolled up, a round "Scroll to latest" button shows, marked once anything new arrives, and a click returns to the end and hides it', async () => {
  const button = () => document.querySelector<HTMLButtonElement>('button[aria-label="Scroll to latest"]');
  const marked = () => document.querySelector('[aria-label="New messages"]') !== null;
  const root = render(chat(40));
  expect(button()).toBeNull();
  scrollTop(1000);
  expect(button()?.className).toContain('rounded-full');
  const wrapper = button()?.closest('.pointer-events-none') as HTMLElement;
  expect(wrapper.className).toContain('md:px-6'); // the composer's side padding, so the button sits on its right edge
  expect(wrapper.firstElementChild?.className).toContain('justify-end');
  expect(button()?.parentElement?.className).toContain('pointer-events-auto'); // clicks elsewhere reach the chat beneath
  expect(marked()).toBe(false);
  render(chat(41), undefined, root); // Lead writes while the reader is up the thread
  expect(marked()).toBe(true);
  await click(button());
  expect(button()).toBeNull();
  scrollTop(scroller().scrollHeight - 600); // the glide lands
  render(chat(42), undefined, root);
  expect(atBottom()).toBe(true);
  act(() => root.unmount());
});

test('Lead shows waiting dots only until the first activity or text arrives or the turn stops', () => {
  const prompt = owner(1, 'Check the build');
  const actions = fakeActions();
  const waiting = () => document.querySelector('[aria-label="Waiting for reply"]');
  const root = render([prompt], actions, undefined, { running: true });
  expect(waiting()?.previousElementSibling?.textContent).toBe('Lead');
  expect(waiting()?.children).toHaveLength(3);

  render([prompt, { kind: 'reasoning', ...base(2, true), text: 'Checking' }], actions, root, { running: true });
  expect(byText('Working…')).toBeTruthy();
  expect(waiting()).toBeNull();

  render([prompt, answer(2, 'Ready', true)], actions, root, { running: true });
  expect(waiting()).toBeNull();

  render([prompt], actions, root);
  expect(waiting()).toBeNull();
  act(() => root.unmount());
});

test('an exchange shows its work live and folds it once answered, summarises commands and notices in plain words, and streams Markdown with copyable code', async () => {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const writing = () => document.querySelectorAll('[aria-label="Writing"]').length;
  const root = render(turn(true, 5));
  const feed = () => document.querySelector('[role="list"]')?.textContent ?? '';
  expect(feed()).toContain('Plan the Lead Chat screen');
  expect(byText('Working…').getAttribute('aria-expanded')).toBe('true');
  expect(feed()).toContain('Ran git status');
  expect(feed()).not.toContain('--short');
  expect(writing()).toBe(0); // the first answer is done though its turn still runs

  render(turn(true), undefined, root);
  expect(byText('Thought · 1 step · edited 1 file').getAttribute('aria-expanded')).toBe('false'); // answered after: folded
  expect(writing()).toBe(1); // only the answer being written

  render(turn(false), undefined, root);
  const folded = byText('Thought · 1 step · edited 1 file');
  expect(folded.getAttribute('aria-expanded')).toBe('false');
  expect(feed()).not.toContain('Ran git status');
  await click(folded);
  await click(byText('Thinking'));
  expect(feed()).toContain('weighing the composer');
  await click(byText('Ran git status'));
  expect(feed()).toContain('git status --short && npm test');

  expect(feed()).toContain('Checks passed');
  expect(feed()).not.toContain('41 passed');
  await click(byText('Details'));
  expect(feed()).toContain('vitest: 41 passed in 2.1 s');

  expect(document.querySelector('[role="heading"]')?.textContent).toBe('Plan');
  expect(document.querySelector('strong')?.textContent).toBe('bold');
  expect(document.querySelector('pre code')?.textContent).toBe('const sends = "Enter";');
  await click(document.querySelector('button[aria-label="Copy code"]'));
  expect(writeText).toHaveBeenCalledWith('const sends = "Enter";');
  expect(writing()).toBe(0);
  act(() => root.unmount());
});

test('a single Lead wake opens an inline preview from a hairline mail row', async () => {
  const text = 'You have 1 new message:\n\n[report from Relay] Slice "Board polish" completed in 4m 41s (commit 789d9cfa).';
  const root = render([owner(1, 'Ship it'), { kind: 'user_message', ...base(2), text, source: 'system', attachments: [] }]);
  const strip = byText('Board polish completed');
  const row = strip.closest('[data-activity][data-wake]');
  expect(row?.className).toContain('border-y border-edge');
  expect(strip.className).toContain('max-sm:h-11');
  expect(strip.className).toContain('focus-visible:outline-primary');
  expect(strip.querySelector('strong')?.textContent).toBe('Relay');
  expect(strip.querySelector('.lucide-mail + [data-tone="completed"]')?.className).toContain('absolute');
  expect(strip.querySelector('time')?.className).toContain('tabular-nums');
  expect(row?.textContent).not.toContain('Commit');
  await click(strip);
  expect(row?.querySelector('[data-slot="collapsible-content"]')?.className).toContain('border-dashed');
  expect(row?.querySelector('li')?.textContent).toBe('Board polish completed · 4m 41sCommit 789d9cfa');
  act(() => root.unmount());
});

test('a batched Lead wake is one envelope strip (worst dot, count, senders and tones) that opens to separated inline notes', async () => {
  const notes = [
    '[report from Relay] Slice "Board polish" completed in 4m 41s (commit 789d9cfa).',
    '[report from Relay] Slice "Releases page" held after 9m 32s: Reviewer needs a decision',
    '[report from Architect] Task t1 "Inbox spec" completed. Dispatch d1.\n\n3 slices, no schema change',
  ];
  const wake: ChatItem = { kind: 'user_message', ...base(2), text: `You have 3 new messages:\n\n${notes.join('\n\n')}`, source: 'system', attachments: [] };
  const root = render([owner(1, 'Ship it'), wake]);
  const strip = byText('3 new');
  expect(strip.getAttribute('aria-expanded')).toBe('false');
  expect(strip.textContent).toContain('Relay, Architect · 1 held · 2 completed');
  expect(strip.querySelector('[data-tone]')?.getAttribute('data-tone')).toBe('held'); // the worst news colours the strip
  expect(document.body.textContent).not.toContain('You have 3 new messages');
  const preview = () => document.getElementById(strip.getAttribute('aria-controls') ?? '');
  expect(preview()).toBeNull();

  await click(strip);
  expect(strip.getAttribute('aria-expanded')).toBe('true');
  expect(preview()?.querySelector('article')).toBeNull();
  expect(preview()?.querySelector('ul')?.className).toContain('divide-y');
  expect(Array.from(preview()?.querySelectorAll('li') ?? [], (note) => note.textContent)).toEqual([
    'RelayBoard polish completed · 4m 41sCommit 789d9cfa',
    'RelayReleases page held · 9m 32sReviewer needs a decision',
    'ArchitectInbox spec completed3 slices, no schema change',
  ]);
  act(() => root.unmount());
});

test('a tool row whose output was cut short reads its full output only once opened, refetches when its blob hash changes, and does not fold while running', async () => {
  const actions = fakeActions();
  const lines = (prefix: string) => Array.from({ length: 30 }, (_, index) => `${prefix} ${index + 1}`).join('\n');
  const cut = (state: string, hash: string): ChatItem => ({
    kind: 'tool_call', ...base(2, state === 'running'), callId: 'c2', title: 'npm test', toolKind: 'execute', state,
    output: 'first lines only', outputBlobHash: hash, outputTruncated: true,
  });
  actions.loadItemBlob
    .mockRejectedValueOnce(new Error('temporary'))
    .mockResolvedValueOnce(lines('part'))
    .mockResolvedValueOnce(lines('final'));

  const root = render([owner(1, 'Run the tests'), cut('running', 'a'.repeat(64))], actions, undefined, { running: true });
  expect(actions.loadItemBlob).not.toHaveBeenCalled(); // nothing is read until the row itself opens
  await click(byText('Ran npm test'));
  expect(actions.loadItemBlob).toHaveBeenCalledExactlyOnceWith(2);
  expect(document.body.textContent).toContain('The full output could not be loaded.');

  // a new blob hash while still running clears the error, refetches and stays unfolded
  await act(async () => void render([owner(1, 'Run the tests'), cut('running', 'b'.repeat(64))], actions, root, { running: true }));
  expect(actions.loadItemBlob).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).not.toContain('The full output could not be loaded.');
  expect(document.body.textContent).toContain('part 1');
  expect(document.body.textContent).not.toContain('first lines only');
  expect(document.querySelector('[role="status"]')).toBeNull();

  // finishing with a final blob refetches in place and folds the completed output
  await act(async () => void render([owner(1, 'Run the tests'), cut('completed', 'c'.repeat(64))], actions, root, { running: true }));
  expect(actions.loadItemBlob).toHaveBeenCalledTimes(3);
  expect(document.body.textContent).toContain('final 30');
  expect(document.body.textContent).not.toContain('final 1\n');
  act(() => root.unmount());
});

test("inline cards open the slice slide-over, answer a decision, and release or move only on the owner's click and only in Lead's newest answer; settled or older cards keep their neutral frame with the outcome inside and no buttons", async () => {
  const actions = fakeActions();
  const root = render([answer(1, OLD), owner(2, 'Plan it'), answer(3, CARDS)], actions);
  const tones = () => {
    const out: Record<string, string[]> = {};
    for (const head of Array.from(document.querySelectorAll<HTMLElement>('[data-slot="card-head"]'))) {
      expect(head.closest('section')?.className.split(' ')).toEqual(expect.arrayContaining(['rounded-xl', 'bg-card', 'border-hairline']));
      expect(head.querySelector('.size-8')).toBeNull();
      expect(head.className).toContain('border-edge'); // a hairline between the header and the body
      expect(head.querySelector('.caption > svg')).not.toBeNull();
      const label = head.querySelector('span:not(.caption)')?.textContent ?? '';
      (out[label] ??= []).push(head.dataset.tone ?? '');
    }
    return out;
  };
  expect(tones()).toEqual({
    'Release ready': ['secondary', 'highlight'], // the older offer, then the live one
    'Rate limit': ['destructive'],
    'Slice': ['highlight'],
    'Single choice': ['secondary'],
    'Auto-replan': ['secondary'],
  });
  await click(byText('Open slice'));
  expect(actions.loadSlicePlan).toHaveBeenCalledWith(SLICE);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Outcome: the owner talks to Lead.');
  await click(document.querySelector<HTMLElement>('[role="dialog"] button[aria-label="Close"]')!);

  expect(document.body.textContent).toContain('Enter adds a line');
  await click(byText('Ctrl + Enter'));
  await click(byText('Answer'));
  expect(actions.answer).toHaveBeenCalledWith({ 'send-key': 'Ctrl + Enter' });
  expect(byText('Ctrl + Enter', 'summary').textContent).toContain('Answered· Ctrl + Enter');

  expect(actions.move).not.toHaveBeenCalled();
  await click(byText('Move chat to codex · gpt-5.5'));
  expect(actions.move).toHaveBeenCalledWith({ runner: 'codex', model: 'gpt-5.5' });
  expect(byText('M6/03b · Composer', 'li').textContent).toBe('+M6/03b · Composernew slice');
  expect(document.body.textContent).not.toContain(MILESTONE); // a release card names its milestone by title
  const releases = Array.from(document.querySelectorAll('button')).filter((each) => each.textContent?.trim() === 'Release');
  expect(releases).toHaveLength(1); // the older answer's release card has no button
  const releaseBadge = () => byText('M6 · Web shell', '[data-slot="card"]').querySelector('[data-slot="card-head"] [data-tone]')?.getAttribute('data-tone');
  const stats = byText('Slices', 'dl');
  expect(stats.className).toContain('flex-wrap'); // wraps on a narrow screen, no empty border-coloured cell
  expect(stats.className).not.toContain('grid-cols-3');
  expect(stats.querySelector('dd')?.className).toContain('break-words');
  expect(stats.querySelector('dd')?.className).not.toContain('truncate');
  actions.release.mockRejectedValueOnce(new Error('merge queue busy'));
  await click(releases[0] ?? null);
  expect(document.body.textContent).toContain('merge queue busy');
  expect(releaseBadge()).toBe('failed'); // a failed release is red
  await click(byText('Release'));
  expect(actions.release).toHaveBeenCalledTimes(2);
  expect(actions.release).toHaveBeenCalledWith(MILESTONE);
  expect(releaseBadge()).toBe('completed');

  // The older decision is closed on the server: it reads as answered, with nothing to click.
  expect(document.body.textContent).toContain('Which theme first?');
  expect(Array.from(document.querySelectorAll('button')).some((each) => each.textContent?.includes('Dark'))).toBe(false);

  // Settled now (answered, moved, released) or offered earlier: each reports the outcome without actions.
  const outcomes = [
    'You moved this chat from claude · opus to codex · gpt-5.5.',
    'Release started for M6 · Web shell',
    'Offered earlier in this chat.',
    'claude · opus hit its rate limit earlier in this chat.',
  ];
  for (const outcome of outcomes) {
    const frame = byText(outcome, '[data-slot="settled"]').closest('[data-slot="card"]');
    expect(frame).not.toBeNull();
    expect(frame?.querySelectorAll('button')).toHaveLength(0);
  }
  const strip = byText('Ctrl + Enter', 'summary').closest('details');
  expect(strip?.open).toBe(false);
  expect(strip?.querySelector('button')).toBeNull();
  expect(byText('Which theme first?', 'summary').textContent).toContain('Answered');
  const moved = byText('Chat moved', 'summary');
  expect(moved.textContent).toContain('codex · gpt-5.5');
  expect(moved.closest('details')?.open).toBe(false);
  expect(tones()).toMatchObject({ 'Release ready': ['secondary'], 'Released': ['success'] });
  expect(document.body.textContent).not.toContain(MILESTONE);
  act(() => root.unmount());
});

test('questions asked together are one wizard stepped by number keys, Back and Skip, sending every answer at once; an HTML block is a sandboxed live preview once its fence closes', async () => {
  const actions = fakeActions();
  const page = '<button onclick="this.textContent=1">0</button>';
  const asked = [owner(1, 'Set it up'), question(2, 'Which key sends?', ['Enter', 'Ctrl + Enter']), question(3, 'Which theme?', ['Dark', 'Dim'])];
  const root = render([...asked, answer(4, `\`\`\`html\n${page}`, true)], actions);
  expect(document.body.textContent).toContain('Generating preview…');
  expect(document.querySelector('iframe, pre code')).toBeNull();
  await click(byText('Code'));
  expect(document.querySelector('pre code')?.textContent).toBe(page);
  render([...asked, answer(4, fence('html', page))], actions, root);
  expect(document.body.textContent).toContain('1 of 2');
  byText('Enter').focus();
  press('2');
  await click(byText('Next'));
  expect(document.body.textContent).toContain('2 of 2');
  expect(document.body.textContent).toContain('Which theme?');
  await click(byText('Back'));
  expect(byText('Ctrl + Enter').className).toContain('border-primary');
  await click(byText('Skip'));
  expect(actions.answer).not.toHaveBeenCalled();
  await click(byText('Dim'));
  await click(byText('Answer'));
  expect(actions.answer).toHaveBeenCalledWith({ 'Which theme?': 'Dim' });
  expect(document.body.textContent).toContain('Answered· 2 questions');

  const frame = document.querySelector('iframe');
  expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame?.getAttribute('srcdoc')).toMatch(/^<html data-tint="original" data-theme="original"><style data-relay-theme>:root\[data-tint\]\{color-scheme:dark;.*<\/style>/);
  expect(frame?.getAttribute('srcdoc')?.replace(/<script data-relay-anchors>.*<\/script>$/s, '').endsWith(`</style>${page}`)).toBe(true); // the page itself, after Relay's theme
  await click(byText('Mobile'));
  expect(document.querySelector('iframe')?.style.maxWidth).toBe('390px');
  await click(byText('Code'));
  expect(document.querySelector('iframe')).toBeNull();
  expect(document.querySelector('pre code')?.textContent).toBe(page);
  await click(document.querySelector('button[aria-label="Expand"]'));
  expect(document.querySelector('[role="dialog"] iframe')?.getAttribute('sandbox')).toBe('allow-scripts');
  act(() => root.unmount());
});

test('the feed clips sideways overflow at its one scroller: rows, bubbles, cards and buttons shrink and wrap long words, while tables and code keep their own horizontal scroll', () => {
  const url = `https://example.com/${'a'.repeat(300)}`;
  const table = ['| slice | outcome | notes |', '| --- | --- | --- |', `| 06g | ${'wide '.repeat(60)} | ${url} |`].join('\n');
  const meta = { turnId: 1, runner: null, model: null, effort: null, state: 'done', startedAt: null, endedAt: null, activeMs: 0, waitMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: null, contextSize: null, telemetryQuality: null, replacedKind: null, supersedesTurnId: null } as TurnMeta;
  const blocks = [url, table, fence('sh', `npm run ${'x'.repeat(300)}`), fence('mermaid', 'graph TD; A-->B'), fence('html', '<p>hi</p>'), CARDS];
  const root = render([owner(1, `see ${url}`), answer(2, blocks.join('\n\n')), question(3, 'Which key?', ['Enter'])], undefined, undefined, {
    turns: new Map([[1, meta]]),
    turnActions: { retry: vi.fn(), edit: vi.fn() },
  });
  const classes = (element: Element | null | undefined) => (element?.className ?? '').split(/\s+/);
  const between = (inner: Element) => {
    const out: Element[] = [];
    for (let at = inner.parentElement; at !== null && at !== scroller(); at = at.parentElement) out.push(at);
    return out;
  };

  expect(classes(scroller())).toEqual(expect.arrayContaining(['overflow-x-hidden', 'overflow-y-auto']));
  const row = document.querySelector('[role="listitem"]');
  expect(classes(row)).toContain('min-w-0');
  expect(classes(row?.firstElementChild)).toContain('min-w-0'); // the centred column
  expect(classes(document.querySelector('article'))).toContain('min-w-0');
  const bubble = byText(`see ${url}`, 'div.bg-secondary');
  expect(classes(bubble.parentElement)).toContain('items-end');
  expect(classes(bubble)).toEqual(expect.arrayContaining(['rounded-[18px]', 'min-w-0', '[overflow-wrap:anywhere]']));
  const reply = document.querySelector('table')?.closest('.rounded-md:not(.border)');
  expect(classes(reply)).toEqual(expect.arrayContaining(['min-w-0', 'break-words']));
  const release = byText('M6 · Web shell', '[data-slot="card"]');
  expect(classes(release.closest('.max-w-full.min-w-0'))).toContain('[overflow-wrap:anywhere]');
  expect(classes(document.querySelector('button[aria-label="Copy reply"]')?.parentElement)).toEqual(expect.arrayContaining(['min-w-0', 'flex-wrap']));
  expect(classes(byText('Retry'))).toContain('min-w-0'); // the quiet actions shrink too
  expect(classes(byText('Edit'))).toContain('min-w-0');
  expect(classes(byText('Which key?', '[data-slot="card"]').closest('.max-w-full.min-w-0'))).toContain('[overflow-wrap:anywhere]'); // a question card

  // wide blocks scroll inside their own box: no feed layer above them clips them or squeezes their words
  for (const layer of [reply as Element, ...between(reply as Element)]) {
    expect(classes(layer)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(overflow-(x-)?hidden|\[overflow-wrap:anywhere\])$/)]));
  }
  const diagram = document.querySelector('[role="img"][aria-label="Diagram"], pre:has(code)')?.closest('.overflow-x-auto, pre');
  for (const wide of [document.querySelector('table')?.parentElement, document.querySelector('pre'), diagram]) {
    expect(classes(wide)).toContain('overflow-x-auto');
    expect(reply?.contains(wide as Element)).toBe(true);
  }
  expect(reply?.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts'); // the HTML preview stays inside the reply
  act(() => root.unmount());
});

test('a multi-select question ticks several options and an Other answer, sending them together from its one Next; a question without options opens its answer box at once', async () => {
  const actions = fakeActions();
  const root = render([owner(1, 'Set it up'), question(2, 'Which checks?', ['Types', 'Lint', 'Tests'], 'multi'), question(3, 'Anything else?', [], 'choice')], actions);
  const submits = () => Array.from(document.querySelectorAll('button')).filter((button) => /^(Next|Answer)/.test(button.textContent?.trim() ?? '')).length;
  await click(byText('Types', 'label').querySelector('[role="checkbox"]'));
  await click(byText('Tests', 'label'));
  expect(document.body.textContent).toContain('1 of 2'); // a tick does not advance
  expect(byText('Tests', 'label').className).toContain('border-primary');
  expect(byText('Tests', 'label').closest('[role="group"]')?.className).toContain('flex-col'); // choices stack, Other… included
  expect(byText('Other…').parentElement).toBe(byText('Tests', 'label').parentElement);
  await click(byText('Other…'));
  expect(byText('Attach files').querySelector('svg.lucide-paperclip')).not.toBeNull();
  type(document.querySelector('[aria-label="Your answer"]'), 'Knip');
  expect(submits()).toBe(1);
  await click(byText('Next'));
  expect(document.body.textContent).toContain('2 of 2');
  expect(document.body.textContent).not.toContain('Other…'); // no options, no Other row: the box is already open
  expect(submits()).toBe(1);
  await click(byText('Back')); // the written answer is still there, and Next sends it again
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="Your answer"]')?.value).toBe('Knip');
  await click(byText('Next'));
  type(document.querySelector('[aria-label="Your answer"]'), 'No');
  await click(byText('Answer'));
  expect(actions.answer).toHaveBeenCalledWith({ 'Which checks?': '- Types\n- Tests\n- Knip', 'Anything else?': 'No' });
  act(() => root.unmount());
});

test('a multi-select question answered before the chat was opened shows its picks as one readable line', () => {
  const settled: ChatItem = {
    kind: 'question', ...base(2), title: 'Which checks?', questionKind: 'multi', state: 'answered', answer: '- Types, lint\n- Tests',
    options: ['Types, lint', 'Tests'].map((label, index) => ({ id: `o${index}`, label })),
  };
  const root = render([owner(1, 'Set it up'), settled], fakeActions());
  expect(document.body.textContent).toContain('Types, lint, Tests');
  expect(document.body.textContent).not.toContain('- Types');
  act(() => root.unmount());
});

test('approval questions of one turn are one stepped card, even with tool calls between them, each offering only its own options with no Other row', async () => {
  const actions = fakeActions();
  const tool = (id: number): ChatItem => ({ kind: 'tool_call', ...base(id), callId: `c${id}`, title: 'slice', toolKind: null, state: 'completed' });
  const approval = (id: number, title: string, approve: string) => question(id, title, [approve, 'Cancel'], 'approval');
  const command = 'Approve `git diff main..`';
  const root = render([owner(1, 'Ship it'), tool(2), approval(3, command, 'Approve'), tool(4), approval(5, 'Remove Board?', 'Remove slice')], actions);
  expect(document.querySelectorAll('[data-slot="card"]')).toHaveLength(1);
  expect(document.body.textContent).toContain('Approve git diff main..');
  expect(document.querySelector('[role="group"][aria-label="Approve git diff main.."]')).not.toBeNull();
  expect(document.body.textContent).toContain('1 of 2');
  expect(document.body.textContent).not.toContain('Other');
  await click(byText('Approve'));
  expect(document.body.textContent).toContain('Remove Board?');
  await click(byText('Remove slice'));
  expect(actions.answer).toHaveBeenCalledWith({ [command]: 'Approve', 'Remove Board?': 'Remove slice' });
  act(() => root.unmount());
});

test('when one approval of a stepped card is answered and another skipped, the skipped one stays actionable on its own and the answered one is not asked again', async () => {
  const actions = fakeActions();
  const approval = (id: number, title: string, approve: string) => question(id, title, [approve, 'Cancel'], 'approval');
  const asked = [owner(1, 'Ship it'), approval(2, 'Release M6?', 'Approve'), approval(3, 'Remove Board?', 'Remove slice')];
  const root = render(asked, actions);
  await click(byText('Approve'));
  await click(byText('Skip'));
  expect(actions.answer).toHaveBeenCalledWith({ 'Release M6?': 'Approve' });
  // The engine answers the first and keeps the second open; the stream brings the first back settled.
  const [prompt, first, second] = asked as [ChatItem, Extract<ChatItem, { kind: 'question' }>, ChatItem];
  render([prompt, { ...first, state: 'answered', answer: 'Approve' }, second], actions, root);
  expect(document.body.textContent).not.toContain('1 of 2');
  await click(byText('Cancel'));
  expect(actions.answer).toHaveBeenLastCalledWith({ 'Remove Board?': 'Cancel' });
  expect(byText('Cancel', 'summary').textContent).toContain('Answered· Cancel');
  act(() => root.unmount());
});

test('an approval the engine settled because its target changed elsewhere reads as muted history (Settled, its outcome), never as an answer or a live ask', () => {
  const settled = (id: number, title: string, outcome: string): ChatItem => ({ ...(question(id, title, ['Remove slice', 'Cancel'], 'approval') as Extract<ChatItem, { kind: 'question' }>), state: 'settled', answer: outcome });
  const root = render([owner(1, 'Tidy up'), settled(2, 'Remove Board?', 'Already removed')]);
  const frame = byText('Remove Board?', '[data-slot="card"]');
  expect(frame.querySelector('summary')?.textContent).toContain('Settled· Already removed');
  expect(frame.querySelector('[data-slot="card-head"]')).toBeNull();
  expect(frame.querySelectorAll('button')).toHaveLength(0);
  act(() => root.unmount());
});

test('owner-input panels (an ask_user wizard, an approval and a decision) stay open and actionable after a plain owner message, and answered while Lead still replies settle on the card with no bubble repeating them', async () => {
  const actions = fakeActions();
  const inTurn = (item: ChatItem, turnId: number): ChatItem => ({ ...item, turnId });
  const wizard = [inTurn(question(2, 'Which view?', ['Needs', 'Board']), 1), inTurn(question(3, 'Anything else?', []), 1)];
  const approval = inTurn(question(5, 'Remove slice "Board"?', ['Remove slice', 'Cancel'], 'approval'), 2);
  const decision = inTurn(answer(6, card({ type: 'decision', id: 'send-key', question: 'Which key sends?', options: ['Enter', 'Ctrl + Enter'] })), 2);
  const asked = [owner(1, 'Tidy the views'), ...wizard, inTurn(owner(4, 'Before that, what is left?'), 2), approval, decision];
  // The owner then writes a plain message and Lead is still replying to it: the engine leaves every panel open.
  const replying = [...asked, inTurn(owner(7, 'Keep going'), 3), inTurn(answer(8, 'Working on it', true), 3)];
  const root = render(replying, actions, undefined, { running: true });
  const owned = (text: string) => document.body.textContent?.split(text).length ?? 0;
  expect(document.querySelectorAll('[data-slot="card-head"]')).toHaveLength(3);
  expect(document.body.textContent).not.toContain('Answered');

  // Each panel still acts, sending only its own structured answer, and shows the outcome on itself at once.
  await click(byText('Remove slice'));
  expect(actions.answer).toHaveBeenLastCalledWith({ 'Remove slice "Board"?': 'Remove slice' });
  await click(byText('Needs'));
  await click(byText('Next'));
  await click(byText('Skip'));
  expect(actions.answer).toHaveBeenLastCalledWith({ 'Which view?': 'Needs' });
  await click(byText('Ctrl + Enter'));
  await click(byText('Answer'));
  expect(actions.answer).toHaveBeenLastCalledWith({ 'send-key': 'Ctrl + Enter' });
  expect(actions.answer).toHaveBeenCalledTimes(3);
  expect(document.body.textContent).toContain('Approved· Remove slice');

  // The stream brings the cards back settled (including an approval's execution outcome), and no owner message repeating an answer: the engine keeps those off the transcript.
  const before = owned('Keep going');
  render(
    replying.map((item) =>
      item.kind === 'question' && item.id !== 3
        ? { ...item, state: 'answered', answer: item.id === 5 ? 'Remove slice — removed' : 'Needs' }
        : item.id === 3
          ? { ...item, state: 'skipped' }
          : item,
    ),
    actions,
    root,
    { running: true },
  );
  expect(owned('Keep going')).toBe(before);
  expect(document.body.textContent).toContain('Approved· Remove slice — removed');
  expect(document.body.textContent).toContain('Answered· Needs');
  expect(document.body.textContent).not.toMatch(/Answer: (Needs|Remove slice|Ctrl \+ Enter)/);
  expect(document.querySelectorAll('[data-slot="card-head"]')).toHaveLength(0);
  act(() => root.unmount());
});

test('release and handoff panels remain actionable after the owner sends a plain message while Lead has not answered yet, and settle cleanly on the card', async () => {
  const actions = fakeActions();
  const inTurn = (item: ChatItem, turnId: number): ChatItem => ({ ...item, turnId });
  const offered = [
    inTurn(owner(1, 'Check release'), 1),
    inTurn(
      answer(
        2,
        [
          card({ type: 'release', milestoneId: MILESTONE, title: 'M6 · Web shell', stats: [] }),
          card({ type: 'handoff', from: { runner: 'claude', model: 'opus' }, to: { runner: 'codex', model: 'gpt-5.5' }, resetsAt: null }),
        ].join('\n\n'),
      ),
      1,
    ),
    inTurn(owner(3, 'One quick question first'), 2),
  ];
  const root = render(offered, actions, undefined, { running: true });
  await click(byText('Release'));
  expect(actions.release).toHaveBeenCalledExactlyOnceWith(MILESTONE);
  expect(document.body.textContent).toContain('Release started for M6 · Web shell');
  await click(byText('Move chat to codex · gpt-5.5'));
  expect(actions.move).toHaveBeenCalledExactlyOnceWith({ runner: 'codex', model: 'gpt-5.5' });
  expect(document.body.textContent).toContain('You moved this chat from claude · opus to codex · gpt-5.5.');
  expect(actions.answer).not.toHaveBeenCalled();
  act(() => root.unmount());
});

test("a new answer redraws only the exchange holding Lead's newest answer and the one that held it: older exchanges stay memoised", () => {
  const actions = fakeActions();
  const turns = new Map<number, TurnMeta>();
  const openNeeds = new Set<string>();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  /** The release cards one render of the feed drew. */
  const feed = (items: readonly ChatItem[]) => {
    releases.length = 0;
    act(() => root.render(<SlideOverProvider><ChatFeed items={items} turns={turns} running={false} openNeeds={openNeeds} actions={actions} /></SlideOverProvider>));
    return [...releases];
  };
  const ask = (id: number): ChatItem => ({ ...owner(id, `Ask ${id}`), turnId: id });
  const ready = (id: number, title: string, turnId = id): ChatItem => ({
    ...answer(id, `Ready.\n\n${card({ type: 'release', milestoneId: MILESTONE, title, stats: [] })}`), turnId,
  });

  const first = [ask(1), ready(2, 'M1'), ask(3), ready(4, 'M2')];
  expect(feed(first)).toEqual([{ title: 'M1', live: false }, { title: 'M2', live: true }]);

  // a new exchange: the one that held the newest answer settles its card once; the oldest is untouched
  const second = [...first, ask(5), ready(6, 'M3')];
  expect(feed(second)).toEqual([{ title: 'M2', live: false }, { title: 'M3', live: true }]);

  // a second answer in the newest exchange redraws that exchange alone; M2 stays settled and memoised
  const third = [...second, ready(7, 'M4', 5)];
  expect(feed(third)).toEqual([{ title: 'M3', live: false }, { title: 'M4', live: true }]);

  // another exchange: only the one that held the newest answer settles; M1 and M2 never redraw again
  expect(feed([...third, ask(8), ready(9, 'M5')])).toEqual([{ title: 'M3', live: false }, { title: 'M4', live: false }, { title: 'M5', live: true }]);
  act(() => root.unmount());
});

test('the floating bar overlays the chat viewport and only the first exchange clears its fade', () => {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const items = chat(4);
  const draw = (readOnly: boolean) => act(() => root.render(
    <HeaderSlotProvider>
      <AppShell topBar={<TopBar><HeaderSlotOutlet /></TopBar>}>
        <PageHeader floating={!readOnly} title="Chat" actions={<button>Search</button>} />
        <WorkspaceSplit selfScrolling>
          <ChatFeed items={items} turns={new Map()} running={false} openNeeds={null} actions={fakeActions()} readOnly={readOnly} />
        </WorkspaceSplit>
      </AppShell>
    </HeaderSlotProvider>,
  ));
  draw(false);
  const bar = document.querySelector('header')!;
  expect(bar.querySelector('.bg-linear-to-b .top-fade-header')).not.toBeNull();
  expect(Array.from(bar.classList)).toEqual(expect.arrayContaining(['has-[.top-fade-header]:absolute', 'has-[.top-fade-header]:bg-transparent', 'has-[.top-fade-header]:border-b-0']));
  expect(bar.parentElement?.className).toContain('has-[>header_.top-fade-header]:relative');
  expect(bar.parentElement?.className).toContain('--header-height:--spacing(13)');
  expect(bar.nextElementSibling?.contains(scroller())).toBe(true);
  expect(scroller().parentElement?.className).toContain('first:[--feed-inset:calc(var(--header-height,0px)+--spacing(6))]');
  const paddedRows = () => Array.from(scroller().querySelectorAll('[role="listitem"]'))
    .filter(row => row.firstElementChild?.className.includes('pt-[var(--feed-inset'));
  expect(paddedRows().map(row => row.getAttribute('data-index'))).toEqual(['0']);
  draw(true);
  expect(bar.querySelector('.top-fade-header')).toBeNull();
  expect(paddedRows()).toHaveLength(0);
  act(() => root.unmount());
});

test("the owner's @ labels backed by mentions are pills titled in full: a slice opens its slide-over, a milestone the Roadmap; read-only they only name", async () => {
  const slice = { kind: 'slice', sliceId: SLICE as SliceId, milestoneId: MILESTONE as MilestoneId, code: 'M36/01', title: 'Slash commands' } as const;
  const milestone = { kind: 'milestone', milestoneId: MILESTONE as MilestoneId, code: 'M36', title: 'Lead Chat Power Tools' } as const;
  const items = [{ ...owner(1, 'Is @M36/01 blocking @M36? Not @M99.'), mentions: [slice, milestone] }, answer(2, 'No.')] as ChatItem[];
  const roadmap = { projectId: 'p', openSlice: vi.fn(), openRoadmap: vi.fn() };
  const root = render(items, fakeActions(), undefined, { roadmap });
  const pills = Array.from(document.querySelectorAll<HTMLButtonElement>('button[title]')).filter((pill) => pill.textContent?.startsWith('@'));
  expect(pills.map((pill) => [pill.textContent, pill.title])).toEqual([['@M36/01', 'Slice · Slash commands'], ['@M36', 'Milestone · Lead Chat Power Tools']]);
  await click(pills[0]!);
  expect(roadmap.openSlice).toHaveBeenCalledWith(SLICE);
  await click(pills[1]!);
  expect(roadmap.openRoadmap).toHaveBeenCalledWith({ sliceIds: [], milestoneIds: [MILESTONE] });

  render(items, fakeActions(), root, { readOnly: true }); // a read-only transcript opens nothing
  expect(document.querySelectorAll('button[title^="Slice"]')).toHaveLength(0);
  expect(byText('@M36/01', 'span[title]').title).toBe('Slice · Slash commands');
  act(() => root.unmount());
});

test('an annotation message is drawn as a card holding its screenshot once, and other messages stay bubbles', () => {
  const note = '**Preview annotation** · `/` · `390×844`\n\n1. **[Layout]** (`main`) — Too tight';
  const annotated = { ...owner(1, note), attachments: ['/data/shots/a.png', '/data/uploads/b.txt'] } as ChatItem;
  const root = render([annotated, answer(2, 'ok'), { ...owner(3, 'plain **text**'), turnId: 2 }]);
  expect(document.querySelectorAll('article[aria-label^="Preview annotation"], [aria-label^="Preview annotation"]')).toHaveLength(1);
  expect(document.querySelectorAll('img')).toHaveLength(1);
  expect(document.querySelector('button[aria-label="Open b.txt"]')).not.toBeNull();
  expect(document.body.textContent).toContain('plain **text**');
  act(() => root.unmount());
});
