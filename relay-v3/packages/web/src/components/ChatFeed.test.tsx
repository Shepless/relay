// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { SlideOverProvider } from '../layouts/slide-over';
import { ChatFeed, type ChatActions, type ChatTurn } from './ChatFeed';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SLICE = '0b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f';
const MILESTONE = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';
const fence = (head: string, body: string) => `\`\`\`${head}\n${body}\n\`\`\``;
const card = (value: object) => fence('card', JSON.stringify(value));

const LEAD_TURN = [
  'Here is the plan for `M6/03`.',
  fence('thinking', 'weighing the composer against the board'),
  fence('tool roadmap_item M6 · Web shell', 'milestone M6 · 2 of 7 merged'),
  card({ type: 'slice', sliceId: SLICE, title: 'Lead Chat screen', summary: '3 checks' }),
  card({ type: 'decision', id: 'send-key', question: 'Which key sends?', options: ['Enter', 'Ctrl + Enter'] }),
  card({ type: 'handoff', from: { runner: 'claude', model: 'opus' }, to: { runner: 'codex', model: 'gpt-5.5' }, resetsAt: '14:20' }),
  card({ type: 'replan', summary: 'A check failed twice, so M6/03 was split.', changes: [{ mark: '+', name: 'M6/03b · Composer', note: 'new slice' }] }),
  card({ type: 'release', milestoneId: MILESTONE, title: 'M6 · Web shell', stats: [{ label: 'Slices', value: '7' }] }),
].join('\n\n');

/** An earlier Lead turn: its decision is no longer open on the server, and its release offer is history. */
const OLD_TURN = [
  card({ type: 'decision', id: 'old-key', question: 'Which theme first?', options: ['Dark'] }),
  card({ type: 'release', milestoneId: MILESTONE, title: 'M5 · Engine', stats: [] }),
].join('\n\n');

const turn = (id: number, author: ChatTurn['author'], text: string): ChatTurn => ({ id, author, text, at: 0 });

/** Card actions that record what they were asked and succeed. */
function fakeActions() {
  return {
    answer: vi.fn(() => Promise.resolve()),
    loadSlicePlan: vi.fn(() => Promise.resolve('Outcome: the owner talks to Lead.')),
    release: vi.fn(() => Promise.resolve()),
    move: vi.fn(() => Promise.resolve()),
    upload: vi.fn(() => Promise.resolve('uploads/notes.md')),
  } satisfies ChatActions;
}

function render(turns: readonly ChatTurn[], actions: ChatActions = fakeActions(), openNeeds: ReadonlySet<string> | null = new Set(['send-key'])) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  act(() =>
    root.render(
      <SlideOverProvider>
        <ChatFeed turns={turns} running={false} openNeeds={openNeeds} actions={actions} />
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

const click = async (element: HTMLElement) => act(async () => element.click());

// jsdom lays nothing out: the list gets a 600 px viewport and each row measures 100 px, as a browser would draw them.
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);

afterEach(() => {
  document.body.innerHTML = '';
});

test('a 10,000-turn chat draws only the rows in view, not one element per turn', () => {
  const turns = Array.from({ length: 10_000 }, (_, index) => turn(index + 1, index % 2 === 0 ? 'owner' : 'agent', `turn ${index + 1}`));
  const root = render(turns);
  const rows = document.querySelectorAll('[role="listitem"]');
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.length).toBeLessThan(40);
  act(() => root.unmount());
});

test("a Lead turn shows collapsed thinking and tool rows, a slice card that opens the slide-over, a decision sent as an answer, a replan summary, a release and a handoff that act only on the owner's click, and only while the server or the chat still offers them", async () => {
  const actions = fakeActions();
  const root = render([turn(1, 'agent', OLD_TURN), turn(2, 'owner', 'Plan the Lead Chat screen'), turn(3, 'agent', LEAD_TURN)], actions);
  const feed = document.querySelector('[role="list"]')?.textContent ?? '';
  expect(feed).toContain('Plan the Lead Chat screen');
  expect(document.querySelector('code')?.textContent).toBe('M6/03');

  const thinking = byText('Thinking');
  expect(thinking.getAttribute('aria-expanded')).toBe('false');
  expect(feed).not.toContain('weighing the composer');
  await click(thinking);
  expect(thinking.getAttribute('aria-expanded')).toBe('true');
  expect(document.body.textContent).toContain('weighing the composer');
  await click(byText('roadmap_item'));
  expect(document.querySelector('pre')?.textContent).toBe('milestone M6 · 2 of 7 merged');

  await click(byText('Open slice'));
  expect(actions.loadSlicePlan).toHaveBeenCalledWith(SLICE);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Outcome: the owner talks to Lead.');
  await click(byText('Close'));

  await click(byText('Ctrl + Enter'));
  expect(actions.answer).toHaveBeenCalledWith({ 'send-key': 'Ctrl + Enter' });
  expect(document.body.textContent).toContain('You chose Ctrl + Enter.');

  expect(document.body.textContent).toContain('claude · opus hit its rate limit.');
  expect(actions.move).not.toHaveBeenCalled();
  await click(byText('Move chat to codex · gpt-5.5'));
  expect(actions.move).toHaveBeenCalledWith({ runner: 'codex', model: 'gpt-5.5' });
  expect(document.body.textContent).toContain('You moved this chat from claude · opus to codex · gpt-5.5.');

  expect(byText('M6/03b · Composer', 'li').textContent).toBe('+M6/03b · Composernew slice');
  expect(byText('Slices', 'dl').textContent).toBe('Slices7');
  const releases = Array.from(document.querySelectorAll('button')).filter((each) => each.textContent?.includes(`Release ${MILESTONE}`));
  expect(releases).toHaveLength(1); // the older turn's release card has no button
  await click(releases[0] as HTMLElement);
  expect(actions.release).toHaveBeenCalledWith(MILESTONE);
  expect(document.body.textContent).toContain(`Release started for ${MILESTONE}`);

  // The older decision is closed on the server: it reads as answered, with nothing to click.
  expect(document.body.textContent).toContain('Which theme first?');
  expect(Array.from(document.querySelectorAll('button')).some((each) => each.textContent === 'Dark')).toBe(false);
  act(() => root.unmount());
});
