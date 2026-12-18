// @vitest-environment jsdom
import type { SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../../transport/react';
import { RelaySocket } from '../../transport/ws';
import { TooltipProvider } from '../../ui/tooltip';
import type { Diff, DiffFileData } from './diff-state';
import { lookItemsOf, type LookItem } from './LookClosely';
import { SliceChangesTab, type SliceDiff } from './SliceChangesTab';
import type { ReviewMode } from './ReviewFooter';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SLICE = '11111111-1111-4111-8111-111111111111' as SliceId;

const file = (over: Partial<DiffFileData>): DiffFileData => ({ path: 'src/a.ts', oldPath: null, status: 'modified', binary: false, additions: 2, deletions: 1, truncated: false, truncatedReason: null, slices: [], hunks: [], ...over });
const HUNK = {
  header: '@@ -83,3 +83,4 @@', oldStart: 83, oldLines: 3, newStart: 83, newLines: 4,
  lines: [
    { kind: 'context', oldLine: 83, newLine: 83, text: 'start();' },
    { kind: 'del', oldLine: 84, newLine: null, text: 'old();' },
    { kind: 'add', oldLine: null, newLine: 84, text: 'first();' },
    { kind: 'add', oldLine: null, newLine: 85, text: 'second();' },
  ],
} as const;
const diffOf = (files: DiffFileData[]): Diff => ({
  source: 'worktree', baseCommit: null, headCommit: null, worktree: null, totalFiles: files.length, truncatedFiles: false, totalAdditions: 142, totalDeletions: 38, slices: [], files,
});
const READY = diffOf([file({ hunks: [HUNK] }), file({ path: 'logo.png', binary: true, hunks: [] }), file({ path: 'big.ts', truncated: true, truncatedReason: 'file_too_large' })]);

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

interface Mount {
  readonly diff?: Diff | null;
  readonly error?: string | null;
  readonly review?: ReviewMode | null;
  readonly retry?: () => void;
  readonly looks?: readonly LookItem[];
  readonly attachments?: readonly { path: string; kind: 'screenshot' | 'doc'; note: string; source: 'slice' | 'milestone' }[];
  readonly onReview?: (approve: boolean, note: string) => Promise<boolean>;
  /** Leaves every file folded, as the tab opens; by default each render then opens them, so a test can read the lines. */
  readonly folded?: boolean;
}

/** The tab on a fake wire; `reviews` collects what the footer answers. */
function mount(initial: Mount = {}) {
  const sent: { callId?: number; call?: { name: string; input: unknown } }[] = [];
  const reviews: [boolean, string][] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text)), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  const render = ({ diff = READY, error = null, review = 'gate', retry = () => undefined, looks = [], attachments, onReview, folded = false }: Mount) => {
    const state: SliceDiff = { diff, error, retry };
    const handleReview = onReview ?? (async (approve: boolean, note: string) => { reviews.push([approve, note]); return true; });
    act(() => root.render(
      <TransportProvider socket={socket}>
        <TooltipProvider>
          <SliceChangesTab projectId="p1" sliceId={SLICE} changes={state} review={review} busy={false} looks={looks} attachments={attachments} onReview={handleReview} />
        </TooltipProvider>
      </TransportProvider>,
    ));
    if (!folded) act(() => document.querySelectorAll<HTMLButtonElement>('section button[aria-expanded="false"]').forEach((each) => each.click()));
  };
  render(initial);
  return {
    reviews,
    rerender: (next: Mount) => render({ ...initial, ...next }),
    unmount: () => act(() => root.unmount()),
    calls: () => sent.filter((message) => message.call?.name === 'git.diff').map((message) => message.call?.input),
    /** Answers the `at`th git.diff call (the latest by default). */
    answer: (output: Diff, at = -1) => act(async () => events?.message(JSON.stringify({
      type: 'rpc.answer', callId: sent.filter((message) => message.call?.name === 'git.diff').at(at)?.callId, answer: { name: 'git.diff', output },
    }))),
  };
}

const text = () => document.body.textContent ?? '';
const button = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === label || each.getAttribute('aria-label') === label);
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: string) => act(() => button(label).click());
const write = (value: string) =>
  act(() => {
    const input = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]') as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

test('the tab says it is loading, why a diff could not be read (with a retry), and when there is nothing yet', () => {
  mount({ diff: null });
  expect(document.querySelector('[aria-busy="true"]')?.textContent).toContain('Reading the diff');
  const retry = vi.fn();
  mount({ diff: null, error: 'Worktree gone', retry });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Worktree gone');
  click('Try again');
  expect(retry).toHaveBeenCalledOnce();
  mount({ diff: diffOf([]) });
  expect(text()).toContain('No changes yet');
});

test('files start folded to their header with a change badge and counts; a file opens on click and Expand all / Collapse all move them together', async () => {
  mount({ folded: true, diff: diffOf([file({ hunks: [HUNK] }), file({ path: 'new.ts', status: 'added', hunks: [HUNK] })]) });
  const headers = () => Array.from(document.querySelectorAll('section[aria-label] > header'), (head) => head.textContent);
  expect(headers()).toEqual(['MTSsrc/a.ts+2−1Viewed', 'ATSnew.ts+2−1Viewed']);
  expect(text()).not.toContain('first();');
  click('Expand src/a.ts');
  await act(async () => {
    const { highlightDiff } = await import('./highlight');
    await highlightDiff('src/a.ts', [...HUNK.lines]);
  });
  expect(document.querySelector('section[aria-label="src/a.ts"] code span[style]')).not.toBeNull();
  expect(text()).toContain('first();');
  expect(button('Collapse src/a.ts').getAttribute('aria-expanded')).toBe('true');
  expect(document.querySelector('section[aria-label="new.ts"] code')).toBeNull();
  click('Expand all');
  expect(document.querySelectorAll('section[aria-label] code')).toHaveLength(8);
  click('Collapse all');
  expect(text()).not.toContain('first();');
  // a Viewed file reads as collapsed, and opening it from its name row unticks Viewed
  click('Expand src/a.ts');
  act(() => (document.querySelectorAll<HTMLElement>('[role="checkbox"]')[0] as HTMLElement).click());
  expect(button('Expand src/a.ts').getAttribute('aria-expanded')).toBe('false');
  click('Expand src/a.ts');
  expect(text()).toContain('first();');
  expect(document.querySelectorAll('[role="checkbox"]')[0]?.getAttribute('aria-checked')).toBe('false');
});

test('added and removed lines carry a tinted wash, a gutter stripe and a signal-coloured sign', () => {
  mount();
  const row = (needle: string) => Array.from(document.querySelectorAll('section[aria-label="src/a.ts"] code')).find((each) => each.textContent?.includes(needle))?.parentElement;
  for (const [needle, tone] of [['first();', 'add'], ['old();', 'del']] as const) {
    const line = row(needle)!;
    expect(Array.from(line.classList)).toEqual(expect.arrayContaining(['border-l-2', `border-l-${tone}`, `bg-${tone}-wash`, `text-${tone}`, 'items-start']));
    expect(line.querySelector('code')?.className).toContain('whitespace-pre-wrap wrap-anywhere');
    expect(line.querySelectorAll(':scope > .tabular-nums')).toHaveLength(2);
  }
  expect(document.querySelector('section[aria-label="src/a.ts"] > header')?.className).toContain('sticky top-0');
  expect(row('start();')?.className).not.toContain('bg-');
});

test('full screen replaces the inline list rather than doubling it, and a file read whole stays read across the toggle', async () => {
  const screen = mount({ review: 'lead' });
  expect(document.querySelectorAll('section[aria-label="src/a.ts"]')).toHaveLength(1);
  click('Load full file');
  await screen.answer(diffOf([file({ path: 'big.ts', hunks: [{ ...HUNK, lines: [{ kind: 'add', oldLine: null, newLine: 1, text: 'whole();' }] }] })]));
  click('Full screen');
  expect(document.querySelectorAll('section[aria-label="src/a.ts"]')).toHaveLength(1); // the modal's; the inline one is unmounted
  expect(document.querySelectorAll('section[aria-label="big.ts"]')).toHaveLength(1);
  expect(text()).toContain('whole();');
  expect(text()).not.toContain('Load full file');
  const finder = document.querySelector<HTMLInputElement>('input[aria-label="Find in diff"]') as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(finder, 'whole');
    finder.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(text()).toContain('1 of 1'); // find searches the lines read whole, not only the cut overview
  expect(document.querySelector('mark[data-current-match]')?.textContent).toBe('whole');
  click('Close full screen');
  expect(document.querySelectorAll('section[aria-label="src/a.ts"]')).toHaveLength(1);
  expect(text()).toContain('whole();');
});

test('a full read started on an older revision that settles after a newer revision loaded one is dropped', async () => {
  const screen = mount({ review: 'lead' });
  click('Load full file'); // big.ts, on READY
  const cut = (path: string) => file({ path, truncated: true, truncatedReason: 'file_too_large' });
  screen.rerender({ diff: diffOf([cut('big.ts'), cut('huge.ts')]) });
  act(() => Array.from(document.querySelectorAll<HTMLButtonElement>('section[aria-label="huge.ts"] button')).find((each) => each.textContent === 'Load full file')?.click());
  const whole = (path: string, text: string) => diffOf([file({ path, hunks: [{ ...HUNK, lines: [{ kind: 'add', oldLine: null, newLine: 1, text }] }] })]);
  await screen.answer(whole('huge.ts', 'fresh();'), 1);
  expect(text()).toContain('fresh();');
  await screen.answer(whole('big.ts', 'stale();'), 0);
  expect(text()).toContain('fresh();');
  expect(text()).not.toContain('stale();');
});

test('files show their stats, a binary file is not drawn, and a cut file is read alone on request', async () => {
  const screen = mount({ review: 'lead' });
  expect(document.querySelectorAll('[role="checkbox"]')).toHaveLength(3);
  expect(text()).toContain('3 files');
  expect(text()).toContain('Binary file, not shown.');
  expect(text()).toContain('too large to show in the overview');
  expect(button('Send to Lead (0)').disabled).toBe(true); // finished, nothing held: comments can only go to Lead
  click('Load full file');
  expect(screen.calls()).toEqual([{ target: 'slice', sliceId: SLICE, path: 'big.ts' }]);
  await screen.answer(diffOf([file({ path: 'big.ts', hunks: [{ ...HUNK, lines: [{ kind: 'add', oldLine: null, newLine: 1, text: 'whole();' }] }] })]));
  expect(text()).toContain('whole();');
  expect(text()).not.toContain('Load full file');
  // a new revision replaces the previously expanded truncated file
  screen.rerender({ diff: diffOf([file({ path: 'big.ts', truncated: true, truncatedReason: 'file_too_large' })]) });
  expect(text()).not.toContain('whole();');
  expect(text()).toContain('Load full file');
  screen.rerender({ diff: READY });
  act(() => (document.querySelectorAll<HTMLElement>('[role="checkbox"]')[0] as HTMLElement).click()); // Viewed folds the first file
  expect(text()).not.toContain('first();');
});

test('a line range is drafted as one comment, keeps typed text when widened, stays across a reload, and clears on resolve success only', async () => {
  const screen = mount();
  expect(button('Request changes (0)').disabled).toBe(true);
  click('Comment on line 84');
  write('Cover both');
  click('Comment on line 85'); // widening after typing keeps the text
  expect(document.querySelector('[role="group"][aria-label="New comment on lines 84 to 85"]')).not.toBeNull();
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')?.value).toBe('Cover both');
  expect(text()).toContain('Add or discard your open comment first.');
  expect(button('Approve').disabled).toBe(true); // the open composer guards the footer
  act(() => void document.querySelector('textarea')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })));
  expect(text()).toContain('Draft · L84–85');
  expect(button('Request changes (1)').disabled).toBe(false);

  screen.unmount();
  const failing = mount({ onReview: async () => false });
  expect(text()).toContain('Draft · L84–85');
  await act(async () => button('Request changes (1)').click());
  expect(sessionStorage.getItem(`relay:diff-drafts:${SLICE}`)).toContain('Cover both'); // failed resolve keeps drafts

  failing.unmount();
  const again = mount();
  expect(text()).toContain('Draft · L84–85');
  await act(async () => button('Request changes (1)').click());
  expect(again.reviews).toEqual([[false, 'Review comments on the diff:\n\nsrc/a.ts\n- L84–85: Cover both']]);
  expect(sessionStorage.getItem(`relay:diff-drafts:${SLICE}`)).toBeNull();
});

test('editing a draft and widening its range keeps the text and saves the new range; losing review clears the composer', () => {
  const screen = mount();
  click('Comment on line 84');
  write('Rename');
  click('Add comment');
  expect(text()).toContain('Draft · L84');
  click('Edit');
  write('Rename both');
  click('Comment on line 85');
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')?.value).toBe('Rename both');
  click('Save comment');
  expect(text()).toContain('Draft · L84–85');
  expect(text()).toContain('Rename both');

  click('Comment on line 83');
  expect(document.querySelector('textarea[aria-label="Comment"]')).not.toBeNull();
  screen.rerender({ review: null });
  expect(document.querySelector('textarea[aria-label="Comment"]')).toBeNull();
  expect(sessionStorage.getItem(`relay:diff-drafts:${SLICE}`)).toBeNull();
});

test('Esc discards an open comment, a single line is labelled L84, and approving over drafts asks first', async () => {
  const screen = mount({ review: 'needs_decision' });
  click('Comment on removed line 84');
  act(() => void document.querySelector('textarea')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(document.querySelector('textarea')).toBeNull();
  click('Comment on line 84');
  write('Rename');
  click('Add comment');
  click('Accept as is');
  expect(document.body.textContent).toContain('1 draft comment has not been sent');
  expect(screen.reviews).toEqual([]);
  await act(async () => button('Accept as is anyway').click());
  expect(screen.reviews).toEqual([[true, '']]);
});

test('the diff wraps hunk headers, hides the old line gutter below md, and the footer wraps, so a 390px sheet never overflows', () => {
  mount();
  expect(document.querySelector('section[aria-label="src/a.ts"] div.wrap-anywhere')).not.toBeNull();
  const row = document.querySelector('section[aria-label="src/a.ts"] .group');
  expect(row?.className).toContain('max-md:grid-cols-[2.25rem_2rem_1fr]');
  expect(row?.firstElementChild?.className).toContain('max-md:hidden');
  expect(document.querySelector('[role="toolbar"]')?.className).toContain('flex-wrap');
});

test('a numbered Look closely callout unfolds a viewed file, scrolls to its line and marks it; Hide removes the markers', () => {
  const scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
  mount({ looks: [{ n: 1, file: 'src/a.ts', line: 85, note: 'Check the retry', by: 'codex' }] });
  expect(document.querySelector('[aria-label="Look closely 1"]')).not.toBeNull();
  expect(text()).toContain('codex: Check the retry');
  act(() => (document.querySelectorAll<HTMLElement>('[role="checkbox"]')[0] as HTMLElement).click());
  expect(text()).not.toContain('second();');
  click('Look closely 1: src/a.ts');
  expect(text()).toContain('second();');
  expect(scroll).toHaveBeenCalledOnce();
  expect(scroll.mock.instances[0]).toBe(document.getElementById('changes-file-0-L85'));
  click('Hide');
  expect(document.querySelector('[aria-label="Look closely 1"]')).toBeNull();
});

test('a callout already jumped to does not fire again when the inline files come back from full screen', () => {
  const scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
  mount({ looks: [{ n: 1, file: 'src/a.ts', line: 85, note: 'Check the retry', by: 'codex' }] });
  click('Look closely 1: src/a.ts');
  expect(scroll).toHaveBeenCalledOnce();
  click('Full screen');
  act(() => (document.querySelector('section[aria-label="src/a.ts"] [role="checkbox"]') as HTMLElement).click());
  click('Close full screen');
  expect(document.querySelector('section[aria-label="src/a.ts"] [role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
  expect(text()).not.toContain('second();');
  expect(scroll).toHaveBeenCalledOnce();
});

test('only the latest current review gives callouts: an earlier lane or a pre-repair review of the run adds none', () => {
  const look = (note: string) => ({ file: 'src/a.ts', line: 85, note });
  expect(lookItemsOf([
    { kind: 'tests', current: true },
    { kind: 'review', current: true, lookClosely: [look('latest')] },
    { kind: 'review', current: true, lookClosely: [look('secondary lane')] },
    { kind: 'review', current: true, lookClosely: [look('before repair')] },
  ])).toEqual([{ n: 1, ...look('latest') }]);
  expect(lookItemsOf([{ kind: 'review', current: true }, { kind: 'review', current: true, lookClosely: [look('stale')] }])).toEqual([]); // the re-review approved with none
});

test('Visual QA screenshots show the slice\'s own newest first, then the milestone\'s, and open the lightbox; a slice with a worktree can be previewed', () => {
  window.location.hash = '';
  // attachments arrive slice-first, oldest first within each source
  mount({ attachments: [
    { path: 'qa/one.png', kind: 'screenshot', note: '', source: 'slice' }, { path: 'docs/x.md', kind: 'doc', note: '', source: 'slice' }, { path: 'qa/two.png', kind: 'screenshot', note: '', source: 'slice' },
    { path: 'qa/m-old.png', kind: 'screenshot', note: '', source: 'milestone' }, { path: 'qa/m-new.png', kind: 'screenshot', note: '', source: 'milestone' },
  ] });
  const shots = Array.from(document.querySelectorAll('button[aria-label^="Open "]')).map((each) => each.getAttribute('aria-label'));
  expect(shots).toEqual(['Open Two', 'Open One', 'Open M new', 'Open M old']);
  const fetched = vi.fn(() => new Promise<Response>(() => undefined));
  vi.stubGlobal('fetch', fetched);
  click('Open Two');
  expect(String((fetched.mock.calls as unknown[][])[0]?.[0])).toContain('qa/two.png'); // the lightbox reads the record
  expect(Array.from(document.querySelectorAll('button')).some((each) => each.textContent === 'Preview this slice')).toBe(false);
  mount({ diff: { ...READY, worktree: { path: '/w/build/1', branch: 'relay/one' } } });
  click('Preview this slice');
  expect(window.location.hash).toBe('#/p/p1/preview?target=%2Fw%2Fbuild%2F1');
});
