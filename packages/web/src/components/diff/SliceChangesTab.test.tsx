// @vitest-environment jsdom
import type { SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../../transport/react';
import { RelaySocket } from '../../transport/ws';
import { TooltipProvider } from '../../ui/tooltip';
import type { Diff, DiffFileData } from './diff-state';
import { SliceChangesTab, type SliceDiff } from './SliceChangesTab';
import type { ReviewKind } from './ReviewFooter';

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

interface Mount { readonly diff?: Diff | null; readonly error?: string | null; readonly review?: ReviewKind | null; readonly retry?: () => void }

/** The tab on a fake wire; `reviews` collects what the footer answers. */
function mount({ diff = READY, error = null, review = 'gate', retry = () => undefined }: Mount = {}) {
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
  const state: SliceDiff = { diff, error, retry };
  act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <SliceChangesTab projectId="p1" sliceId={SLICE} changes={state} review={review} busy={false} onReview={(approve, note) => void reviews.push([approve, note])} />
      </TooltipProvider>
    </TransportProvider>,
  ));
  return {
    reviews,
    unmount: () => act(() => root.unmount()),
    calls: () => sent.filter((message) => message.call?.name === 'git.diff').map((message) => message.call?.input),
    answer: (output: Diff) => act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: sent.at(-1)?.callId, answer: { name: 'git.diff', output } }))),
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

test('files show their stats, a binary file is not drawn, and a cut file is read alone on request', async () => {
  const screen = mount({ review: null });
  expect(document.querySelectorAll('[role="checkbox"]')).toHaveLength(3);
  expect(text()).toContain('3 files');
  expect(text()).toContain('Binary file, not shown.');
  expect(text()).toContain('too large to show in the overview');
  expect(document.querySelector('button[aria-label^="Comment on"]')).toBeNull(); // read-only: no gate to answer
  click('Load full file');
  expect(screen.calls()).toEqual([{ target: 'slice', sliceId: SLICE, path: 'big.ts' }]);
  await screen.answer(diffOf([file({ path: 'big.ts', hunks: [{ ...HUNK, lines: [{ kind: 'add', oldLine: null, newLine: 1, text: 'whole();' }] }] })]));
  expect(text()).toContain('whole();');
  expect(text()).not.toContain('Load full file');
  act(() => (document.querySelectorAll<HTMLElement>('[role="checkbox"]')[0] as HTMLElement).click()); // Viewed folds the first file
  expect(text()).not.toContain('first();');
});

test('a line range is drafted as one comment, kept across a reload, and sent back from the footer', () => {
  const screen = mount();
  expect(button('Request changes (0)').disabled).toBe(true);
  click('Comment on line 84');
  click('Comment on line 85');
  expect(document.querySelector('[role="group"][aria-label="New comment on lines 84 to 85"]')).not.toBeNull();
  expect(text()).toContain('Add or discard your open comment first.');
  expect(button('Approve').disabled).toBe(true); // the open composer guards the footer
  write('Cover both');
  act(() => void document.querySelector('textarea')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })));
  expect(text()).toContain('Draft · L84–85');
  expect(button('Request changes (1)').disabled).toBe(false);

  screen.unmount();
  const again = mount();
  expect(text()).toContain('Draft · L84–85');
  click('Request changes (1)');
  expect(again.reviews).toEqual([[false, 'Review comments on the diff:\n\nsrc/a.ts\n- L84–85: Cover both']]);
});

test('Esc discards an open comment, a single line is labelled L84, and approving over drafts asks first', () => {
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
  click('Accept as is anyway');
  expect(screen.reviews).toEqual([[true, '']]);
});

test('the diff scrolls inside its file and the footer wraps, so a 390px sheet never overflows', () => {
  mount();
  expect(document.querySelector('section[aria-label="src/a.ts"] .overflow-x-auto')).not.toBeNull();
  expect(document.querySelector('[role="toolbar"]')?.className).toContain('flex-wrap');
});
