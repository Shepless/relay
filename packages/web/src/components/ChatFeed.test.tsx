// @vitest-environment jsdom
import type { MilestoneId, SessionId, SliceId } from '@relay-v3/contract';
import { act, createRef, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import { TransportProvider } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { VirtualList, type VirtualListHandle } from '../ui/virtual-list';
import { pendingLeadDraft, setPendingLeadDraft } from './lead-draft-handoff';
import { AttachmentStore } from './attachments';
import { CardDraftStore } from './card-draft-store';
import { ChatFeed, type ChatActions } from './ChatFeed';
import type { ChatItem, TurnMeta } from './chat-exchanges';
import { useChatItems } from './lead-chat-state';
import { ChatSearchBar } from './ChatSearchBar';

/** Each release card drawn, by its title, and whether it was offered: what the feed redrew. */
const releases: { readonly title: string; readonly live: boolean }[] = [];
vi.mock('./ChatReleaseCard', async (load) => {
  const real = await load<typeof import('./ChatReleaseCard')>();
  return {
    ...real,
    ChatReleaseCard: (props: Parameters<typeof real.ChatReleaseCard>[0]) => (releases.push({ title: props.title, live: props.live === true, ...(props.releaseOutcome ? { outcome: props.releaseOutcome } : {}) }), real.ChatReleaseCard(props)),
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
const question = (id: number, title: string, labels: readonly string[], questionKind = 'choice'): Extract<ChatItem, { kind: 'question' }> => ({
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

/** A connection serving only the `projects` view, one project per title, by id. */
function projectsSocket(titles: Readonly<Record<string, string>>): RelaySocket {
  const projects = Object.entries(titles).map(([projectId, title]) => ({ projectId, summary: { title } }));
  const views = { v: { status: 'ready', value: { projects } } };
  return { views: { get: () => views, subscribe: () => () => undefined }, subscribeView: () => 'v', unsubscribeView: () => undefined } as unknown as RelaySocket;
}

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
  socket: RelaySocket = projectsSocket({}),
) {
  act(() =>
    root.render(
      <TransportProvider socket={socket}>
        <ChatFeed items={items} turns={new Map()} running={false} actions={actions} {...extra} />
      </TransportProvider>,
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
const scrollTo = vi.fn(function (this: HTMLElement, to: ScrollToOptions) { if (to.behavior !== 'smooth' && to.top !== undefined) this.scrollTop = to.top; });
HTMLElement.prototype.scrollTo = scrollTo as unknown as HTMLElement['scrollTo'];
const scroller = () => document.querySelector<HTMLElement>('[role="list"]') as HTMLElement;
const atBottom = () => scroller().scrollTop === scroller().scrollHeight;
/** The reader drags the list to `top`, as a browser reports it. */
const scrollTop = (top: number) => act(() => void ((scroller().scrollTop = top), scroller().dispatchEvent(new Event('scroll'))));
const chat = (length: number) => Array.from({ length }, (_, index) => (index % 2 === 0 ? owner(index + 1, `ask ${index}`) : answer(index + 1, `reply ${index}`)));
afterEach(() => { document.body.innerHTML = ''; vi.unstubAllGlobals(); });

test('a jump centers the requested card or message inside a long exchange', ({ onTestFinished }) => {
  vi.useFakeTimers();
  const original = Element.prototype.scrollIntoView;
  const centered: Element[] = [];
  Element.prototype.scrollIntoView = function (options) {
    if (typeof options === 'object' && options.block === 'center') centered.push(this);
  };
  onTestFinished(() => {
    Element.prototype.scrollIntoView = original;
    vi.useRealTimers();
  });
  const items: ChatItem[] = [
    owner(1, 'Plan'), answer(2, 'Details\n'.repeat(100)), question(3, 'Proceed?', ['Yes'], 'approval'),
    { ...base(40), ordinal: 4, turnId: null, kind: 'notice', noticeKind: 'reminder', state: 'due', text: 'Review the plan' },
  ];
  const root = render(items, undefined, undefined, { jump: { replyAt: 3 } });
  const card = document.querySelector('[data-item-id="3"]')!;
  const parent = card.parentElement!;
  card.remove();
  act(() => vi.advanceTimersToNextFrame());
  expect(centered).toHaveLength(0);
  parent.append(card);
  act(() => vi.advanceTimersToNextFrame());
  expect(centered.at(-1)).toBe(card);
  render(items, undefined, root, { jump: { replyAt: 2 } });
  act(() => vi.advanceTimersToNextFrame());
  expect(centered.at(-1)?.textContent).toContain('Details');
  render(items, undefined, root, { jump: { replyAt: 4 } });
  act(() => vi.advanceTimersToNextFrame());
  expect(centered.at(-1)?.textContent).toBe('Review the plan');
  expect(centered.at(-1)?.hasAttribute('data-highlighted')).toBe(true);
  act(() => root.unmount());
});

test('the jumped-to message stays highlighted only for its pulse, and again on a new jump', ({ onTestFinished }) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const items = [owner(1, 'Plan'), answer(2, 'Done.')];
  const lit = () => document.querySelector('[data-highlighted]');
  const root = render(items, undefined, undefined, { jump: { itemId: 2 } });
  expect(lit()?.getAttribute('data-item-id')).toBe('2');
  act(() => vi.advanceTimersByTime(1999));
  expect(lit()).not.toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(lit()).toBeNull();
  render(items, undefined, root, { jump: { itemId: 2 } });
  expect(lit()).not.toBeNull();
  act(() => root.unmount());
});

test('card answers pair each question with its answer and files above the reply without Edit or Retry', () => {
  const prompt: ChatItem = {
    kind: 'user_message', ...base(1), source: 'owner', text: 'Answer: raw payload', attachments: [],
    answers: [{ question: 'Which day?', answer: 'Friday' }, { question: 'What time?', answer: 'Noon', files: ['uploads/agenda.pdf'] }],
  };
  const meta: TurnMeta = {
    turnId: 1, runner: 'claude', model: 'opus', effort: null, state: 'done', startedAt: null, endedAt: null, activeMs: 0, waitMs: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: null, contextSize: null,
    telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null,
  };
  const root = render([prompt, answer(2, 'Scheduled.')], fakeActions(), undefined, {
    turns: new Map([[1, meta]]), turnActions: { edit: vi.fn(), retry: vi.fn() },
  });
  expect(document.body.textContent).toMatch(/Which day\?Friday.*What time\?Noon.*Scheduled\./);
  expect(document.body.textContent).not.toMatch(/Answer:|Edit|Retry/);
  expect(document.querySelector('[aria-label="Open agenda.pdf"]')).not.toBeNull();
  act(() => root.unmount());
});

test('Edit and Retry stay on the latest ordinary prompt after a card answer and finished reply', async () => {
  const meta = (turnId: number, more: Partial<TurnMeta> = {}): TurnMeta => ({
    turnId, runner: 'claude', model: 'opus', effort: null, state: 'done', startedAt: 0, endedAt: 1, activeMs: 1, waitMs: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: null, contextSize: null,
    telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null, ...more,
  });
  const turns = new Map<number, TurnMeta>([[1, meta(1)], [2, meta(2)]]);
  const prompt = owner(1, 'Prepare the release');
  const turnActions = { edit: vi.fn(), retry: vi.fn() };
  const items: ChatItem[] = [
    prompt, { ...question(2, 'Ship it?', ['Yes', 'No']), state: 'answered', answer: 'Yes' },
    { ...base(3), kind: 'user_message', source: 'owner', turnId: 2, text: 'Ship it?\nAnswer: Yes', attachments: [], answers: [{ question: 'Ship it?', answer: 'Yes' }] },
    { ...answer(4, 'Shipped.'), turnId: 2 },
  ];
  const offered = async (turnId: number) => {
    turnActions.edit.mockClear();
    turnActions.retry.mockClear();
    for (const label of ['Edit', 'Retry']) {
      const buttons = Array.from(document.querySelectorAll('button')).filter((button) => button.textContent?.trim() === label);
      expect(buttons).toHaveLength(1);
      expect(buttons[0]?.closest('article')?.textContent).toContain('Prepare the release');
      await click(byText(label));
    }
    expect(turnActions.edit).toHaveBeenCalledExactlyOnceWith(turnId, prompt);
    expect(turnActions.retry).toHaveBeenCalledExactlyOnceWith(turnId);
  };
  const root = render(items, undefined, undefined, { turns, turnActions });
  await offered(1);
  // Retry hides its own message, so its reply follows the card answer's exchange and still belongs to the prompt.
  const retried = new Map<number, TurnMeta>([[1, meta(1, { replacedKind: 'retried' })], [2, meta(2)], [3, meta(3, { supersedesTurnId: 1 })]]);
  render([...items, { ...answer(5, 'Prepared again.'), turnId: 3 }], undefined, root, { turns: retried, turnActions });
  await offered(3);
  act(() => root.unmount());
});

test('a reply batches distinct file checks and opens only existing references at their line', async () => {
  const filesExist = vi.fn<ChatActions['filesExist']>().mockResolvedValue(['src/app.ts']);
  const body = Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join('\n');
  vi.stubGlobal('fetch', async (url: string) => url === '/api/file/p-a/src/app.ts'
    ? new Response(body, { headers: { 'content-type': 'text/plain', 'content-length': String(body.length) } })
    : new Response(null, { status: 404 }));
  const items = [answer(1, 'See `src/app.ts:42` and `src/gone.ts`.'), answer(2, 'Again `src/app.ts`.')];
  const root = await act(async () => render(items, { ...fakeActions(), filesExist }));
  expect(filesExist).toHaveBeenCalledExactlyOnceWith(['src/app.ts', 'src/gone.ts']);
  expect(byText('src/gone.ts', 'code').closest('button, a')).toBeNull();
  await click(byText('src/app.ts:42'));
  expect(document.querySelector('[role="dialog"] [aria-current="true"]')?.textContent).toContain('line 42');
  act(() => root.unmount());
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
  scrollTop(1000); // clicks elsewhere reach the chat beneath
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
  await click(document.querySelector('button[aria-label="Copy code"]'));
  expect(writeText).toHaveBeenCalledWith('const sends = "Enter";');
  expect(writing()).toBe(0);
  act(() => root.unmount());
});
test('a tool row whose output was cut short reads its full output only once opened, refetches when its blob hash changes, and does not fold while running', async () => {
  const actions = fakeActions();
  const lines = (prefix: string) => Array.from({ length: 30 }, (_, index) => `${prefix} ${index + 1}`).join('\n');
  const cut = (state: string, hash: string): ChatItem => ({
    kind: 'tool_call', ...base(2, state === 'running'), callId: 'c2', title: 'npm test', toolKind: 'execute', state,
    output: 'first lines only', outputBlobHash: hash, outputTruncated: true,
  });
  actions.loadItemBlob .mockRejectedValueOnce(new Error('temporary')) .mockResolvedValueOnce(lines('part')) .mockResolvedValueOnce(lines('final'));
  const root = render([owner(1, 'Run the tests'), cut('running', 'a'.repeat(64))], actions, undefined, { running: true });
  expect(actions.loadItemBlob).not.toHaveBeenCalled(); // nothing is read until the row itself opens
  await click(byText('Ran npm test'));
  expect(actions.loadItemBlob).toHaveBeenCalledExactlyOnceWith(2);
  expect(document.body.textContent).toContain('The full output could not be loaded.');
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
test("inline cards open the slice slide-over, keep a decision block settled, and release or move only on the owner's click and only in Lead's newest answer; settled or older cards keep their neutral frame with the outcome inside and no buttons", async () => {
  const actions = fakeActions();
  const root = render([answer(1, OLD), owner(2, 'Plan it'), answer(3, CARDS)], actions);
  await click(byText('Open slice'));
  expect(actions.loadSlicePlan).toHaveBeenCalledWith(SLICE);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Outcome: the owner talks to Lead.');
  await click(document.querySelector<HTMLElement>('[role="dialog"] button[aria-label="Close"]')!);
  expect(actions.move).not.toHaveBeenCalled();
  await click(byText('Move chat to codex · gpt-5.5'));
  expect(actions.move).toHaveBeenCalledWith({ runner: 'codex', model: 'gpt-5.5' });
  expect(byText('M6/03b · Composer', 'li').textContent).toBe('+M6/03b · Composernew slice');
  expect(document.body.textContent).not.toContain(MILESTONE); // a release card names its milestone by title
  const releases = Array.from(document.querySelectorAll('button')).filter((each) => each.textContent?.trim() === 'Release');
  expect(releases).toHaveLength(1);
  actions.release.mockRejectedValueOnce(new Error('merge queue busy'));
  await click(releases[0] ?? null);
  await click(byText('Technical details'));
  expect(document.body.textContent).toContain('merge queue busy');
  await click(byText('Release'));
  expect(actions.release).toHaveBeenCalledTimes(2);
  expect(actions.release).toHaveBeenCalledWith(MILESTONE);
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
  const strip = byText('Which key sends?', 'summary').closest('details');
  expect(strip?.open).toBe(false);
  expect(strip?.querySelector('button')).toBeNull();
  expect(byText('Which theme first?', 'summary').textContent).toContain('Answered');
  const moved = byText('Chat moved', 'summary');
  expect(moved.textContent).toContain('codex · gpt-5.5');
  expect(moved.closest('details')?.open).toBe(false);
  expect(document.body.textContent).not.toContain(MILESTONE);
  act(() => root.unmount());
});
test("a slice card's plan sheet reads outcome, acceptance checks, then implementation steps with their nested details, and extra sections as additional notes", async () => {
  const actions = fakeActions();
  actions.loadSlicePlan.mockResolvedValue([
    '## Outcome', 'Owners see it.', 'Simpler because: one view.',
    '## Acceptance', '- [ ] It shows (proof: tests | id: shown)',
    '## Tasks', '- [ ] Ship it', '  - keep the export in `a.ts`', '', '    1. then its test', '- [ ] Announce it',
    '## Risks', 'Scope: only a.ts.',
  ].join('\n'));
  const root = render([answer(1, CARDS)], actions);
  await click(byText('Open slice'));
  const text = document.querySelector('[role="dialog"]')?.textContent ?? '';
  const at = ['Owners see it.', 'Acceptance checks', 'Implementation steps', 'Additional notes'].map((part) => text.indexOf(part));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(text).not.toContain('Full plan');
  const steps = Array.from(document.querySelectorAll('[role="dialog"] [aria-label="Implementation steps"] [role="listitem"]'), (row) => row.textContent);
  expect(steps).toEqual(['Ship itkeep the export in a.ts1. then its test', 'Announce it']);
  for (const part of ['Risks', 'Scope: only a.ts.']) expect(text.slice(at[3])).toContain(part);
  act(() => root.unmount());
});
test('a jump selects the requested question once and keeps drafts when navigating back', async () => {
  const items = [owner(1, 'Plan'), question(2, 'Notes?', []), question(3, 'Which theme?', ['Dark', 'Dim'])];
  const root = render(items);
  type(document.querySelector('[aria-label="Your answer"]'), 'Keep this draft');
  const jump = { replyAt: 3 };
  render(items, undefined, root, { jump });
  expect(byText('Dark')).toBeTruthy();
  await click(byText('Back'));
  render(items, undefined, root, { jump });
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="Your answer"]')?.value).toBe('Keep this draft');
  render(items, undefined, root, { jump: { replyAt: 3 } });
  expect(byText('Dim')).toBeTruthy();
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
  render([...asked, answer(4, fence('html', page))], actions, root);
  expect(document.body.textContent).toContain('1 of 2');
  byText('Enter').focus();
  press('2');
  await click(byText('Next'));
  expect(document.body.textContent).toContain('2 of 2');
  expect(document.body.textContent).toContain('Which theme?');
  await click(byText('Back'));
  await click(byText('Skip'));
  expect(actions.answer).not.toHaveBeenCalled();
  await click(byText('Dim'));
  await click(byText('Answer'));
  expect(actions.answer).toHaveBeenCalledWith({ 'Which theme?': 'Dim' }, [3]);
  expect(document.body.textContent).toContain('Answered· Dim');
  const frame = document.querySelector('iframe');
  expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame?.getAttribute('srcdoc')).toMatch(/^<html data-tint="original" data-theme="original"><style data-relay-theme>:root\[data-tint\]\{color-scheme:dark;.*<\/style>/);
  expect(frame?.getAttribute('srcdoc')?.replace(/<script data-relay-anchors>.*<\/script>$/s, '').endsWith(`</style>${page}`)).toBe(true); // the page itself, after Relay's theme
  await click(byText('Mobile'));
  expect(document.querySelector('iframe')?.style.maxWidth).toBe('390px');
  await click(byText('Code'));
  expect(document.querySelector('iframe')).toBeNull();
  await click(document.querySelector('button[aria-label="Expand"]'));
  expect(document.querySelector('[role="dialog"] iframe')?.getAttribute('sandbox')).toBe('allow-scripts');
  act(() => root.unmount());
});
test('a multi-select question ticks several options and an Other answer, sending them together from its one Next; a question without options opens its answer box at once', async () => {
  const actions = fakeActions();
  const root = render([owner(1, 'Set it up'), question(2, 'Which checks?', ['Types', 'Lint', 'Tests'], 'multi'), question(3, 'Anything else?', [], 'choice')], actions);
  const submits = () => Array.from(document.querySelectorAll('button')).filter((button) => /^(Next|Answer)/.test(button.textContent?.trim() ?? '')).length;
  await click(byText('Types', 'label').querySelector('[role="checkbox"]'));
  await click(byText('Tests', 'label'));
  expect(document.body.textContent).toContain('1 of 2'); // choices stack, Other… included
  expect(byText('Other…').parentElement).toBe(byText('Tests', 'label').parentElement);
  await click(byText('Other…'));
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
  expect(actions.answer).toHaveBeenCalledWith({ 'Which checks?': '- Types\n- Tests\n- Knip', 'Anything else?': 'No' }, [2, 3]);
  act(() => root.unmount());
});
test('approval questions of one turn are one stepped card, even with tool calls between them, each offering only its own options with no Other row', async () => {
  const actions = fakeActions();
  const tool = (id: number): ChatItem => ({ kind: 'tool_call', ...base(id), callId: `c${id}`, title: 'slice', toolKind: null, state: 'completed' });
  const approval = (id: number, title: string, approve: string) => question(id, title, [approve, 'Cancel'], 'approval');
  const command = 'Approve `git diff main..`';
  const root = render([owner(1, 'Ship it'), tool(2), { ...approval(3, command, 'Approve'), detail: [{ kind: 'code', text: 'git diff main..' }] }, tool(4), approval(5, 'Remove Board?', 'Remove slice')], actions);
  expect(document.querySelectorAll('[data-slot="card"]')).toHaveLength(1);
  expect(document.querySelector('pre code')?.textContent).toBe('git diff main..');
  expect(document.body.textContent).toContain('Approve git diff main..');
  expect(document.querySelector('[role="group"][aria-label="Approve git diff main.."]')).not.toBeNull();
  expect(document.body.textContent).toContain('1 of 2');
  expect(document.body.textContent).not.toContain('Other');
  await click(byText('Approve'));
  expect(document.body.textContent).toContain('Remove Board?');
  expect(document.querySelector('pre')).toBeNull();
  await click(byText('Remove slice'));
  expect(actions.answer).toHaveBeenCalledWith({ [command]: 'Approve', 'Remove Board?': 'Remove slice' }, [3, 5]);
  act(() => root.unmount());
});
test('two same-titled approvals of one turn are separate cards: clicking the older sends only its id and leaves the newer open for its own answer', async () => {
  const actions = fakeActions();
  const title = 'Remove slice "Board"?';
  const approval = (id: number) => question(id, title, ['Remove slice', 'Cancel'], 'approval');
  const root = render([owner(1, 'Tidy up'), approval(2), approval(3)], actions);
  const cards = () => Array.from(document.querySelectorAll('[data-slot="card"]'));
  const pick = (within: Element | undefined, label: string) => click(Array.from(within?.querySelectorAll('button') ?? []).find((button) => button.textContent?.includes(label)) ?? null);
  expect(cards()).toHaveLength(2);
  await pick(cards()[0], 'Remove slice');
  expect(actions.answer.mock.calls).toEqual([[{ [title]: 'Remove slice' }, [2]]]);
  expect(cards()[0]?.textContent).toContain('Approved· Remove slice');
  await pick(cards()[1], 'Cancel');
  expect(actions.answer).toHaveBeenLastCalledWith({ [title]: 'Cancel' }, [3]);
  act(() => root.unmount());
});
test('when one approval of a stepped card is answered and another skipped, the skipped one stays actionable on its own and the answered one is not asked again', async () => {
  const actions = fakeActions();
  const approval = (id: number, title: string, approve: string) => question(id, title, [approve, 'Cancel'], 'approval');
  const asked = [owner(1, 'Ship it'), approval(2, 'Release M6?', 'Approve'), approval(3, 'Remove Board?', 'Remove slice')];
  const root = render(asked, actions);
  await click(byText('Approve'));
  await click(byText('Skip'));
  expect(actions.answer).toHaveBeenCalledWith({ 'Release M6?': 'Approve' }, [2]);
  expect(byText('Remove slice')).toBeDefined();
  const [prompt, first, second] = asked as [ChatItem, Extract<ChatItem, { kind: 'question' }>, ChatItem];
  render([prompt, { ...first, state: 'answered', answer: 'Approve' }, second], actions, root);
  expect(document.body.textContent).not.toContain('1 of 2');
  await click(byText('Cancel'));
  expect(actions.answer).toHaveBeenLastCalledWith({ 'Remove Board?': 'Cancel' }, [3]);
  expect(byText('Cancel', 'dd').previousElementSibling?.textContent).toBe('Remove Board?');
  act(() => root.unmount());
});
test('Stop can reopen the same approval and a later skip replaces the optimistic answer', async () => {
  const actions = fakeActions();
  const card = question(2, 'Release?', ['Approve', 'Cancel'], 'approval');
  const root = render([card], actions);
  await click(byText('Approve'));
  expect(document.body.textContent).toContain('Approved· Approve');
  render([{ ...card, at: 1 }], actions, root);
  await click(byText('Cancel'));
  expect(actions.answer).toHaveBeenLastCalledWith({ 'Release?': 'Cancel' }, [2]);
  render([{ ...card, at: 2, state: 'skipped' }], actions, root);
  expect(document.querySelector('summary')?.textContent).toContain('Skipped');
  act(() => root.unmount());
});
test('an approval the engine settled because its target changed elsewhere reads as muted history (Settled, its outcome), never as an answer or a live ask', () => {
  const settled = (id: number, title: string, outcome: string): ChatItem => ({ ...question(id, title, ['Remove slice', 'Cancel'], 'approval'), state: 'settled', answer: outcome });
  const root = render([owner(1, 'Tidy up'), settled(2, 'Remove Board?', 'Already removed')]);
  const frame = byText('Remove Board?', '[data-slot="card"]');
  expect(frame.querySelector('summary')?.textContent).toContain('Settled· Already removed');
  expect(frame.querySelectorAll('button')).toHaveLength(0);
  act(() => root.unmount());
});
test('owner-input panels (an ask_user wizard and an approval) stay open and actionable after a plain owner message, and answered while Lead still replies settle on the card with no bubble repeating them', async () => {
  const actions = fakeActions();
  const inTurn = (item: ChatItem, turnId: number): ChatItem => ({ ...item, turnId });
  const wizard = [inTurn(question(2, 'Which view?', ['Needs', 'Board']), 1), inTurn(question(3, 'Anything else?', []), 1)];
  const approval = inTurn(question(5, 'Remove slice "Board"?', ['Remove slice', 'Cancel'], 'approval'), 2);
  const asked = [owner(1, 'Tidy the views'), ...wizard, inTurn(owner(4, 'Before that, what is left?'), 2), approval];
  const replying = [...asked, inTurn(owner(7, 'Keep going'), 3), inTurn(answer(8, 'Working on it', true), 3)];
  const root = render(replying, actions, undefined, { running: true });
  const owned = (text: string) => document.body.textContent?.split(text).length ?? 0;
  expect(document.body.textContent).not.toContain('Answered');
  await click(byText('Remove slice'));
  expect(actions.answer).toHaveBeenLastCalledWith({ 'Remove slice "Board"?': 'Remove slice' }, [5]);
  await click(byText('Needs'));
  await click(byText('Next'));
  await click(byText('Skip'));
  expect(actions.answer).toHaveBeenLastCalledWith({ 'Which view?': 'Needs' }, [2]);
  expect(actions.answer).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toContain('Approved· Remove slice');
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
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  /** The release cards one render of the feed drew. */
  const feed = (items: readonly ChatItem[]) => {
    releases.length = 0;
    act(() => root.render(<ChatFeed items={items} turns={turns} running={false} actions={actions} />));
    return [...releases];
  };
  const ask = (id: number): ChatItem => ({ ...owner(id, `Ask ${id}`), turnId: id });
  const ready = (id: number, title: string, turnId = id): ChatItem => ({
    ...answer(id, `Ready.\n\n${card({ type: 'release', milestoneId: MILESTONE, title, stats: [] })}`), turnId,
  });
  const first = [ask(1), ready(2, 'M1'), ask(3), ready(4, 'M2')];
  expect(feed(first)).toEqual([{ title: 'M1', live: false }, { title: 'M2', live: true }]);
  const second = [...first, ask(5), ready(6, 'M3')];
  expect(feed(second)).toEqual([{ title: 'M2', live: false }, { title: 'M3', live: true }]);
  const third = [...second, ready(7, 'M4', 5)];
  expect(feed(third)).toEqual([{ title: 'M3', live: false }, { title: 'M4', live: true }]);
  // another exchange: only the one that held the newest answer settles; M1 and M2 never redraw again
  expect(feed([...third, ask(8), ready(9, 'M5')])).toEqual([{ title: 'M3', live: false }, { title: 'M4', live: false }, { title: 'M5', live: true }]);
  act(() => root.unmount());
});
test("a tool-posted release card is handed the outcome code the chat recorded", () => {
  const settled: ChatItem = {
    ...question(1, 'M6 · Web shell', [], 'approval'), kind: 'question', title: 'M6 · Web shell', questionKind: 'approval', state: 'settled',
    options: [], answer: 'Released', releaseOutcome: 'released', binding: { kind: 'release', id: MILESTONE },
  };
  releases.length = 0;
  const root = render([settled]);
  expect(releases).toContainEqual({ title: 'M6 · Web shell', live: false, outcome: 'released' });
  act(() => root.unmount());
});
test('an open release question follows its train release with controls; with no open release it offers Dismiss, never a buttonless settled card', async () => {
  const { sent, events, socket } = openWire<{ type: string; subId?: string; view?: { name: string } }>();
  const actions = fakeActions();
  const decide = vi.fn(() => Promise.resolve());
  const asked: ChatItem = { ...question(1, 'Release "Train"?', ['Release', 'Cancel'], 'approval'), binding: { kind: 'release', id: 'rel-1' } };
  const root = render([asked], actions, undefined, { releases: { projectId: 'p1', decide, setVersion: decide, openReleases: vi.fn() } }, socket);
  const sub = sent.find((message) => message.view?.name === 'releases');
  const show = (rev: number, listed: readonly object[]) =>
    act(async () => events?.message(JSON.stringify({ type: 'view.patch', subId: sub?.subId, rev, view: { name: 'releases', value: { releases: listed } } })));
  await show(1, [{
    releaseId: 'rel-1', milestoneId: null, milestoneCode: null, milestoneTitle: 'Train', version: null, state: 'awaiting_gate',
    notes: '', notYet: false, notYetNote: null, steps: [], lastError: null, publishPhase: null, commitId: null, releasedAt: null, updatedAt: 1,
  }]);
  await click(byText('Publish'));
  expect(decide).toHaveBeenCalledExactlyOnceWith('rel-1', 'go', undefined);
  await show(2, []);
  expect(document.body.textContent).toContain('No open release');
  await click(byText('Dismiss'));
  expect(actions.answer).toHaveBeenCalledExactlyOnceWith({ 'Release "Train"?': 'Dismissed' }, [1]);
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

test('interactive card drafts and HandoffCard Wait choice survive VirtualList scroll unmounts and feed remounts via CardDraftScope', async () => {
  const RUN = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
  const draftScope = { store: new CardDraftStore(), attachments: new AttachmentStore(), chatKey: 'p-a:c1', projectId: 'p-a' };
  const actions = fakeActions();
  const playbook = { stop: vi.fn(), resolveGate: vi.fn(() => Promise.resolve()), openStep: vi.fn() };
  const gateNotice = (state: string): ChatItem => ({
    kind: 'notice', id: 2, ordinal: 2, turnId: null, at: 0, streaming: false, noticeKind: 'playbook_run', state,
    text: JSON.stringify({
      runId: RUN, workflowSlug: 'research', title: 'Research', objective: 'Check caching', initiatedBy: 'owner', state, error: null,
      steps: [
        { name: 'research', type: 'agent', output: 'report', status: 'succeeded', artifacts: [], sessionId: null, startedAt: null, endedAt: null },
        { name: 'approve', type: 'gate', output: 'none', status: state === 'awaiting_gate' ? 'waiting' : 'succeeded', artifacts: [], sessionId: null, startedAt: null, endedAt: null },
      ],
    }),
  });
  const handoffCard = card({ type: 'handoff', from: { runner: 'claude', model: 'opus' }, to: { runner: 'codex', model: 'gpt-5.5' }, resetsAt: '15:00' });
  const filler = Array.from({ length: 40 }, (_, index) => [
    owner(10 + index * 2, `Filler ask ${index}`),
    answer(11 + index * 2, `Filler reply ${index}`),
  ]).flat();
  const items: ChatItem[] = [
    owner(1, 'Start'),
    gateNotice('awaiting_gate'),
    question(3, 'First?', ['A', 'B']),
    question(4, 'Second?', ['C', 'D']),
    ...filler,
    answer(99, handoffCard),
  ];

  // Start at top and interact with PlaybookRunCard gate note + ApprovalCard step 2 draft
  let root = render(items, actions, undefined, { draftScope, playbook });
  scrollTop(0);
  type(document.querySelector('textarea[aria-label="Note for the next steps"]'), 'Check latency too');
  await click(document.querySelector('[role="group"][aria-label="First?"] button'));
  await click(byText('Next'));
  await click(byText('Other…'));
  type(document.querySelector('textarea[aria-label="Your answer"]'), 'Custom second');

  // Scroll to bottom so top cards unmount inside VirtualList; click Wait until on HandoffCard
  scrollTop(scroller().scrollHeight - 600);
  expect(document.querySelector('textarea[aria-label="Note for the next steps"]')).toBeNull();
  await click(byText('Wait until 15:00'));
  expect(document.body.textContent).toContain('You chose to wait for claude · opus');

  // Unmount and remount entire ChatFeed with same draftScope
  act(() => root.unmount());
  root = render(items, actions, undefined, { draftScope, playbook });
  scrollTop(scroller().scrollHeight - 600);
  expect(document.body.textContent).toContain('You chose to wait for claude · opus');

  scrollTop(0);
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note for the next steps"]')?.value).toBe('Check latency too');
  expect(document.body.textContent).toContain('Question 2 of 2');
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your answer"]')?.value).toBe('Custom second');

  // Settling the playbook run clears its stored gate note
  const settledItems = items.map((entry) => (entry.id === 2 ? gateNotice('completed') : entry));
  render(settledItems, actions, root, { draftScope, playbook });
  expect(draftScope.store.getGateNote(`gate:p-a:${RUN}`)).toBe('');
  act(() => root.unmount());
});

const scopeOf = (projectId: string) => ({ store: new CardDraftStore(), attachments: new AttachmentStore(), chatKey: `${projectId}:c1`, projectId });
const sendTrigger = () => Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Send to project');

test('Send to project is offered only when another project exists, and never in a read-only feed', () => {
  const items = [owner(1, 'Ask'), answer(2, 'Done.')];
  const draftScope = scopeOf('p-a');
  const two = projectsSocket({ 'p-a': 'Alpha', 'p-b': 'Beta' });
  const root = render(items, undefined, undefined, { draftScope }, projectsSocket({ 'p-a': 'Alpha' }));
  expect(sendTrigger()).toBeUndefined();
  render(items, undefined, root, { draftScope }, two);
  expect(sendTrigger()).toBeDefined();
  render(items, undefined, root, { draftScope, readOnly: true }, two);
  expect(sendTrigger()).toBeUndefined();
  act(() => root.unmount());
});

test("Send to project lists the other projects and drafts the reply into the picked one's Lead chat without sending", async () => {
  const call = vi.fn();
  const socket = Object.assign(projectsSocket({ 'p-a': 'Alpha', 'p-b': 'Beta', 'p-c': 'Gamma' }), { call });
  const root = render([owner(1, 'Ask'), answer(2, 'Use **one** queue.')], undefined, undefined, { draftScope: scopeOf('p-a') }, socket);
  act(() => sendTrigger()?.focus());
  press('Enter');
  expect(Array.from(document.querySelectorAll('[role="menuitem"]'), (item) => item.textContent)).toEqual(['Beta', 'Gamma']);
  await click(byText('Gamma', '[role="menuitem"]'));
  expect(pendingLeadDraft('p-c')).toBe('From Alpha:\n\nUse **one** queue.');
  expect(window.location.hash).toBe('#/p/p-c/lead');
  expect(call).not.toHaveBeenCalled(); // no `chat.send`: the owner sends it
  setPendingLeadDraft('p-c', null);
  window.location.hash = '';
  act(() => root.unmount());
});

describe('ChatSearchBar', () => {
  afterEach(() => { unmountPages(); vi.useRealTimers(); });

  const match = (ordinal: number) => ({ itemId: ordinal, ordinal, turnId: 1, kind: 'user_message' as const, at: 1, snippet: `match ${ordinal}` });

  test('chat search loads the older matches past the first page, and keeps the whole total', async () => {
    vi.useFakeTimers();
    const search = vi.fn((_query: string, before?: number) => Promise.resolve({ total: 3, matches: before === undefined ? [match(9), match(8)] : [match(2)] }));
    const root = pageRoot();
    act(() => root.render(<ChatSearchBar search={search} focus={0} onJump={() => undefined} onClose={() => undefined} />));
    const input = document.querySelector<HTMLInputElement>('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'match');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => vi.advanceTimersByTimeAsync(200));
    const more = () => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.startsWith('Load more'));
    expect(more()?.textContent).toBe('Load more (2 of 3)');
    await act(async () => more()!.click());
    expect(search).toHaveBeenLastCalledWith('match', 8);
    expect(document.querySelectorAll('[aria-label="Matches"] li')).toHaveLength(3);
    expect(more()).toBeUndefined();
  });
});
