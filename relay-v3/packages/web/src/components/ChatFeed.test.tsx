// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { SlideOverProvider } from '../layouts/slide-over';
import { ChatFeed, type ChatActions } from './ChatFeed';
import type { ChatItem } from './chat-exchanges';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SLICE = '0b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f';
const MILESTONE = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';
const fence = (head: string, body: string) => `\`\`\`${head}\n${body}\n\`\`\``;
const card = (value: object) => fence('card', JSON.stringify(value));

const base = (id: number, streaming = false) => ({ id, ordinal: id, turnId: 1, at: 0, streaming });
const owner = (id: number, text: string): ChatItem => ({ kind: 'user_message', ...base(id), text, source: 'owner', attachments: [] });
const answer = (id: number, text: string, streaming = false): ChatItem => ({ kind: 'assistant_message', ...base(id, streaming), text });
const question = (id: number, title: string, labels: readonly string[]): ChatItem => ({
  kind: 'question', ...base(id), title, questionKind: 'choice', state: 'open', answer: null,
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
  } satisfies ChatActions;
}

function render(items: readonly ChatItem[], actions: ChatActions = fakeActions(), root: Root = createRoot(document.body.appendChild(document.createElement('div')))) {
  act(() =>
    root.render(
      <SlideOverProvider>
        <ChatFeed items={items} running={false} openNeeds={new Set(['send-key'])} actions={actions} />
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
const press = (key: string) => act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));

// jsdom lays nothing out: the list gets a 600 px viewport and each row measures 100 px, as a browser would draw them.
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);

afterEach(() => {
  document.body.innerHTML = '';
});

test('a 10,000-item chat draws only the exchanges in view, not one element per item', () => {
  const items = Array.from({ length: 10_000 }, (_, index) => (index % 2 === 0 ? owner(index + 1, `ask ${index}`) : answer(index + 1, `reply ${index}`)));
  const root = render(items);
  const rows = document.querySelectorAll('[role="listitem"]');
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.length).toBeLessThan(40);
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

test("inline cards open the slice slide-over, answer a decision, and release or move only on the owner's click and only in Lead's newest answer; settled or older cards keep their neutral frame with the outcome inside and no buttons", async () => {
  const actions = fakeActions();
  const root = render([answer(1, OLD), owner(2, 'Plan it'), answer(3, CARDS)], actions);
  const neutralFrames = () => {
    for (const frame of Array.from(document.querySelectorAll('[data-slot="card"]'))) expect(frame.className).not.toMatch(/border-(primary|destructive|warning)/);
  };
  // Every card badge is tinted, live or settled; returns each badge's tint by text.
  const tints = () => {
    const out: Record<string, (string | undefined)[]> = {};
    for (const badge of Array.from(document.querySelectorAll('[data-slot="card"] [data-slot="badge"]'))) {
      expect(badge.className).toMatch(/bg-(info|success|warning|destructive)\/15/);
      (out[badge.textContent ?? ''] ??= []).push(badge.className.match(/bg-(\w+)\/15/)?.[1]);
    }
    return out;
  };
  neutralFrames(); // live cards too
  expect(tints()['Release ready']).toEqual(['info', 'info']); // the live offer and the older one
  await click(byText('Open slice'));
  expect(actions.loadSlicePlan).toHaveBeenCalledWith(SLICE);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Outcome: the owner talks to Lead.');
  await click(byText('Close'));

  expect(document.body.textContent).toContain('Enter adds a line');
  await click(byText('Ctrl + Enter'));
  expect(actions.answer).toHaveBeenCalledWith({ 'send-key': 'Ctrl + Enter' });
  expect(document.body.textContent).toContain('You chose Ctrl + Enter.');

  expect(actions.move).not.toHaveBeenCalled();
  await click(byText('Move chat to codex · gpt-5.5'));
  expect(actions.move).toHaveBeenCalledWith({ runner: 'codex', model: 'gpt-5.5' });
  expect(byText('M6/03b · Composer', 'li').textContent).toBe('+M6/03b · Composernew slice');
  const releases = Array.from(document.querySelectorAll('button')).filter((each) => each.textContent?.includes(`Release ${MILESTONE}`));
  expect(releases).toHaveLength(1); // the older answer's release card has no button
  await click(releases[0] ?? null);
  expect(actions.release).toHaveBeenCalledWith(MILESTONE);

  // The older decision is closed on the server: it reads as answered, with nothing to click.
  expect(document.body.textContent).toContain('Which theme first?');
  expect(Array.from(document.querySelectorAll('button')).some((each) => each.textContent?.includes('Dark'))).toBe(false);

  // Settled now (answered, moved, released) or offered earlier: each keeps its whole card, says how it ended, offers nothing.
  const outcomes = [
    'You chose Ctrl + Enter.',
    'You moved this chat from claude · opus to codex · gpt-5.5.',
    `Release started for ${MILESTONE}`,
    'Answered.',
    'Offered earlier in this chat.',
    'claude · opus hit its rate limit earlier in this chat.',
  ];
  for (const outcome of outcomes) {
    const frame = byText(outcome, '[data-slot="settled"]').closest('[data-slot="card"]');
    expect(frame).not.toBeNull();
    expect(frame?.querySelectorAll('button')).toHaveLength(0);
  }
  expect(byText('Answered.', '[data-slot="card"]').textContent).toContain('Which theme first?');
  expect(Array.from(document.querySelectorAll('[data-slot="card"]')).filter((each) => each.textContent?.includes('Rate limit'))).toHaveLength(2);
  neutralFrames();
  const settledTints = tints();
  expect(settledTints['Release ready']).toEqual(['info']); // only the older one is left
  expect(settledTints['Released']).toEqual(['success']);
  expect(settledTints['Auto-replan']).toEqual(['info']);
  act(() => root.unmount());
});

test('questions asked together are one wizard stepped by number keys, Back and Skip, sending every answer at once; an HTML block is a sandboxed live preview once its fence closes', async () => {
  const actions = fakeActions();
  const page = '<button onclick="this.textContent=1">0</button>';
  const asked = [owner(1, 'Set it up'), question(2, 'Which key sends?', ['Enter', 'Ctrl + Enter']), question(3, 'Which theme?', ['Dark', 'Dim'])];
  const root = render([...asked, answer(4, `\`\`\`html\n${page}`, true)], actions);
  expect(document.querySelector('iframe')).toBeNull(); // a page still being written is code, so its preview loads once
  expect(document.querySelector('pre code')?.textContent).toBe(page);
  render([...asked, answer(4, fence('html', page))], actions, root);
  expect(document.body.textContent).toContain('1 of 2');
  byText('Enter').focus();
  press('2');
  expect(document.body.textContent).toContain('2 of 2');
  expect(document.body.textContent).toContain('Which theme?');
  await click(byText('Back'));
  expect(byText('Ctrl + Enter').className).toContain('border-primary');
  await click(byText('Skip'));
  expect(actions.answer).not.toHaveBeenCalled();
  await click(byText('Dim'));
  expect(actions.answer).toHaveBeenCalledWith({ 'Which theme?': 'Dim' });
  expect(document.body.textContent).toContain('You chose Which theme? Dim.');

  const frame = document.querySelector('iframe');
  expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame?.getAttribute('srcdoc')).toBe(page);
  await click(byText('Mobile'));
  expect(document.querySelector('iframe')?.className).toContain('w-[390px]');
  await click(byText('Code'));
  expect(document.querySelector('iframe')).toBeNull();
  expect(document.querySelector('pre code')?.textContent).toBe(page);
  await click(document.querySelector('button[aria-label="Expand"]'));
  expect(document.querySelector('[role="dialog"] iframe')?.getAttribute('sandbox')).toBe('allow-scripts');
  act(() => root.unmount());
});
