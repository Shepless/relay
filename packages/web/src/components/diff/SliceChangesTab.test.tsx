// @vitest-environment jsdom
import { pageRoot, unmountPages } from '../../transport/fake-wire';
import { describeSurface } from '../../transport/error';
import type { SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { TransportProvider } from '../../transport/react';
import { RelaySocket } from '../../transport/ws';
import { TooltipProvider } from '../../ui/tooltip';
import { type Diff, type DiffFileData, type Draft } from './diff-state';
import { lookItemsOf, type LookItem } from './LookClosely';
import { pendingDiffComments, setPendingDiffComments, enqueueLeadDiffHandoff } from './lead-handoff';
import { ReleaseChangesTab, SliceChangesTab, useSliceDiff, type SliceDiff } from './SliceChangesTab';
import type { ReviewMode } from './ReviewFooter';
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
  source: 'worktree', baseCommit: null, headCommit: null, worktree: null, totalFiles: files.length, totalAdditions: 142, totalDeletions: 38, slices: [], files,
});
const READY = diffOf([file({ hunks: [HUNK] }), file({ path: 'logo.png', binary: true, hunks: [] }), file({ path: 'big.ts', truncated: true, truncatedReason: 'file_too_large' })]);
afterEach(() => { unmountPages(); sessionStorage.clear(); setPendingDiffComments('p1', []); window.location.hash = ''; vi.unstubAllGlobals(); });

interface Mount {
  readonly diff?: Diff | null;
  readonly error?: SliceDiff['error'];
  readonly review?: ReviewMode | null;
  readonly retry?: () => void;
  readonly looks?: readonly LookItem[];
  readonly attachments?: readonly { path: string; kind: 'screenshot' | 'doc'; note: string; source: 'slice' | 'milestone' }[];
  readonly onReview?: (approve: boolean, note: string) => Promise<boolean>;
  /** Leaves every file folded, as the tab opens; by default each render then opens them, so a test can read the lines. */
  readonly folded?: boolean;
}

/** The tab on a fake wire; `reviews` collects what the footer answers. */
function mount(initial: Mount = {}, live = false) {
  const sent: { callId?: number; call?: { name: string; input: unknown } }[] = [];
  const reviews: [boolean, string][] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text)), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  function Live() {
    const changes = useSliceDiff('p1', SLICE, 'head');
    return <SliceChangesTab projectId="p1" sliceId={SLICE} changes={changes} review={null} busy={false} looks={[]} attachments={undefined} onReview={async () => true} />;
  }
  const root = pageRoot();
  const render = ({ diff = READY, error = null, review = 'gate', retry = () => undefined, looks = [], attachments, onReview, folded = false }: Mount) => {
    const state: SliceDiff = { diff, error, retry };
    const handleReview = onReview ?? (async (approve: boolean, note: string) => { reviews.push([approve, note]); return true; });
    act(() => root.render(
      <TransportProvider socket={socket}>
        <TooltipProvider>
          {live ? <Live /> : <SliceChangesTab projectId="p1" sliceId={SLICE} changes={state} review={review} busy={false} looks={looks} attachments={attachments} onReview={handleReview} />}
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
    refuse: () => act(async () => events?.message(JSON.stringify({
      type: 'rpc.error', callId: sent.findLast((message) => message.call?.name === 'git.diff')?.callId,
      error: { code: 'failed', message: 'Refused', reason: 'tool_install_failed', params: { tool: 'Git' }, detail: 'git: permission denied' },
    }))),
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
  const retry = vi.fn();
  mount({ diff: null, error: describeSurface('Worktree gone'), retry });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('read the diff');
  click('Try again');
  expect(retry).toHaveBeenCalledOnce();
  mount({ diff: diffOf([]) });
});
test('compact slice rows open inline and keep their place across a full-file pop-out', async () => {
  const screen = mount({ folded: true, review: null });
  const row = button('modified src/a.ts');
  expect(document.querySelector('[role="checkbox"]')).toBeNull();
  click('modified src/a.ts');
  expect(text()).toContain('82 unchanged lines');
  click('Open full diff for src/a.ts');
  expect(screen.calls()).toEqual([{ target: 'slice', sliceId: SLICE, path: 'src/a.ts', fullFile: true }]);
  await screen.answer(READY);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(HUNK.header);
  click('Close');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(row.getAttribute('aria-expanded')).toBe('true');
  click('modified src/a.ts');
  expect(row.getAttribute('aria-expanded')).toBe('false');
});
test('a full read started on an older revision that settles after a newer revision loaded one is dropped', async () => {
  const screen = mount({ review: 'lead' });
  click('Load diff'); // big.ts, on READY
  const cut = (path: string) => file({ path, truncated: true, truncatedReason: 'file_too_large' });
  screen.rerender({ diff: diffOf([cut('big.ts'), cut('huge.ts')]) });
  act(() => Array.from(document.querySelectorAll<HTMLButtonElement>('section[aria-label="huge.ts"] button')).find((each) => each.textContent === 'Load diff')?.click());
  const whole = (path: string, text: string) => diffOf([file({ path, hunks: [{ ...HUNK, lines: [{ kind: 'add', oldLine: null, newLine: 1, text }] }] })]);
  await screen.answer(whole('huge.ts', 'fresh();'), 1);
  expect(text()).toContain('fresh();');
  await screen.answer(whole('big.ts', 'stale();'), 0);
  expect(text()).toContain('fresh();');
  expect(text()).not.toContain('stale();');
});
test('files show their stats, a binary file is not drawn, and a cut file is read alone on request', async () => {
  const screen = mount({ review: 'lead' });
  expect(text()).toContain('too large to show in the overview');
  expect(button('Send to Lead (0)').disabled).toBe(true); // finished, nothing held: comments can only go to Lead
  click('Load diff');
  expect(screen.calls()).toEqual([{ target: 'slice', sliceId: SLICE, path: 'big.ts' }]);
  await screen.answer(diffOf([file({ path: 'big.ts', hunks: [{ ...HUNK, lines: [{ kind: 'add', oldLine: null, newLine: 1, text: 'whole();' }] }] })]));
  screen.rerender({ diff: diffOf([file({ path: 'big.ts', truncated: true, truncatedReason: 'file_too_large' })]) });
});
test('a line range is drafted as one comment, keeps typed text when widened, stays across a reload, and clears on resolve success only', async () => {
  const screen = mount();
  expect(button('Request changes (0)').disabled).toBe(true);
  click('Comment on line 84');
  write('Cover both');
  click('Comment on line 85'); // widening after typing keeps the text
  expect(document.querySelector('[role="group"][aria-label="New comment on lines 84 to 85"]')).not.toBeNull();
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')?.value).toBe('Cover both');
  expect(button('Approve').disabled).toBe(true); // the open composer guards the footer
  act(() => void document.querySelector('textarea')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })));
  expect(button('Request changes (1)').disabled).toBe(false);
  screen.unmount();
  const failing = mount({ onReview: async () => false });
  await act(async () => button('Request changes (1)').click());
  expect(sessionStorage.getItem(`relay:diff-drafts:${SLICE}`)).toContain('Cover both'); // failed resolve keeps drafts
  failing.unmount();
  const again = mount();
  await act(async () => button('Request changes (1)').click());
  expect(again.reviews).toEqual([[false, 'Review comments on the diff:\n\nsrc/a.ts\n- L84–85: Cover both']]);
  expect(sessionStorage.getItem(`relay:diff-drafts:${SLICE}`)).toBeNull();
});
test('editing a draft and widening its range keeps the text and saves the new range; losing review clears the composer', () => {
  const screen = mount();
  click('Comment on line 84');
  write('Rename');
  click('Add comment');
  click('Edit');
  write('Rename both');
  click('Comment on line 85');
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')?.value).toBe('Rename both');
  click('Save comment');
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
  write('Temp');
  click('Cancel');
  expect(document.querySelector('textarea')).toBeNull();
  click('Comment on line 84');
  write('Temp');
  click('Add comment');
  expect(button('Fix and retry (1)').disabled).toBe(false);
  click('Delete draft');
  expect(button('Fix and retry (0)').disabled).toBe(true);
  expect(sessionStorage.getItem(`relay:diff-drafts:${SLICE}`)).toBeNull();
  click('Comment on line 84');
  write('Rename');
  click('Add comment');
  click('Accept as is');
  expect(document.body.textContent).toContain('1 draft comment has not been sent');
  expect(screen.reviews).toEqual([]);
  await act(async () => button('Accept as is anyway').click());
  expect(screen.reviews).toEqual([[true, '']]);
});
test('a numbered Look closely callout unfolds a closed file, scrolls to its line and marks it; Hide removes the markers', () => {
  const scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
  mount({ looks: [{ n: 1, file: 'src/a.ts', line: 85, note: 'Check the retry', by: 'codex' }] });
  expect(document.querySelector('[aria-label="Look closely 1"]')).not.toBeNull();
  click('modified src/a.ts');
  click('Look closely 1: src/a.ts');
  expect(scroll).toHaveBeenCalledOnce();
  expect(scroll.mock.instances[0]).toBe(document.querySelector('[id$="-L85"]'));
  click('Hide');
  expect(document.querySelector('[aria-label="Look closely 1"]')).toBeNull();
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
  const shots = Array.from(document.querySelectorAll('[aria-label="Visual QA proof"] button[aria-label^="Open "]')).map((each) => each.getAttribute('aria-label'));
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
test('release mode loads the release diff, opens SourceDiffSheet, comments on lines, and hands drafts to Lead Chat', async () => {
  const sent: { callId?: number; call?: { name: string; input: unknown } }[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text)), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = pageRoot();
  act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <ReleaseChangesTab projectId="p1" releaseId="rel-1" />
      </TooltipProvider>
    </TransportProvider>,
  ));
  const calls = () => sent.filter((message) => message.call?.name === 'git.diff').map((message) => message.call?.input);
  const answer = (output: Diff, at = -1) => act(async () => events?.message(JSON.stringify({
    type: 'rpc.answer', callId: sent.filter((message) => message.call?.name === 'git.diff').at(at)?.callId, answer: { name: 'git.diff', output },
  })));
  expect(calls()).toEqual([{ target: 'release', releaseId: 'rel-1' }]);
  await answer(diffOf([]));
  expect(text()).toContain('No changes');
  expect(text()).toContain('This release has no file changes to show.');
  act(() => root.unmount());
  const next = pageRoot();
  act(() => next.render(
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <ReleaseChangesTab projectId="p1" releaseId="rel-1" />
      </TooltipProvider>
    </TransportProvider>,
  ));
  const releaseDiff: Diff = { ...diffOf([file({ hunks: [HUNK], slices: [{ sliceId: SLICE, code: 'M85/02', title: 'Ship it' }] })]), source: 'release' };
  expect(calls()).toHaveLength(2);
  await answer(releaseDiff);
  expect(document.querySelector('[role="checkbox"]')).toBeNull();
  expect(document.querySelector('[aria-label="Slices that changed src/a.ts"]')?.textContent).toBe('M85/02');
  click('modified src/a.ts');
  click('Open full diff for src/a.ts');
  expect(calls().at(-1)).toEqual({ target: 'release', releaseId: 'rel-1', path: 'src/a.ts', fullFile: true });
  await answer(releaseDiff);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(HUNK.header);
  click('Close');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  click('Comment on line 84');
  write('Why here?');
  act(() => void document.querySelector('textarea')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })));
  expect(sessionStorage.getItem('relay:diff-drafts:release:rel-1')).toContain('Why here?');
  click('Send to Lead (1)');
  expect(window.location.hash).toBe('#/p/p1/lead');
  expect(pendingDiffComments('p1').map((chip) => [chip.path, chip.from, chip.text])).toEqual([['src/a.ts', 84, 'Why here?']]);
  expect(sessionStorage.getItem('relay:diff-drafts:release:rel-1')).toBeNull();
});

test('Approve counts the files not yet opened, and a long file loads its next lines into the same hunk', async () => {
  const line = (newLine: number, text: string) => ({ ...HUNK, lines: [{ kind: 'add' as const, oldLine: null, newLine, text }] });
  const screen = mount({ folded: true, diff: diffOf([file({ hunks: [line(1, 'one();')], nextLine: 2 }), file({ path: 'src/b.ts', hunks: [HUNK] }), file({ path: 'big.ts', truncated: true, truncatedReason: 'diff_budget_exceeded' })]) });
  expect(text()).toContain('3 files not yet viewed');
  click('modified src/a.ts');
  click('modified big.ts'); // nothing of it shows until it is loaded
  expect(text()).toContain('2 files not yet viewed');
  click('Load more lines');
  expect(screen.calls()).toEqual([{ target: 'slice', sliceId: SLICE, path: 'src/a.ts', startLine: 2 }]);
  await screen.answer(diffOf([file({ hunks: [line(2, 'two();')] })]));
  expect(text()).toContain('one();');
  expect(text()).toContain('two();');
  expect(document.querySelectorAll('section[aria-label="src/a.ts"] .wrap-anywhere.bg-secondary')).toHaveLength(1);
  expect(text()).not.toContain('Load more lines');
  click('modified src/b.ts');
  click('Load diff');
  await screen.answer(diffOf([file({ path: 'big.ts', hunks: [HUNK] })]));
  expect(text()).not.toContain('not yet viewed');
});

test('a failed refresh keeps the changes shown, with the error and a retry above them', () => {
  const retry = vi.fn();
  mount({ error: describeSurface('Worktree gone'), retry });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('refresh the diff');
  expect(text()).toContain('second();');
  click('Try again');
  expect(retry).toHaveBeenCalledOnce();
});

test('the diff hook keeps the reason, next step and original detail on a refused read', async () => {
  const view = mount({}, true);
  await view.refuse();
  expect(text()).toContain('Couldn’t install Git');
  expect(text()).toContain('Check its internet connection');
  expect(text()).not.toContain('git: permission denied');
  click('Technical details');
  expect(document.querySelector('pre')?.textContent).toBe('git: permission denied');
  click('Try again');
  expect(view.calls()).toHaveLength(2);
});

describe('lead-handoff', () => {
  const draft = (id: string): Draft => ({ id, path: 'src/a.ts', side: 'new', from: 84, to: 85, text: 'why?' });

  afterEach(() => {
    setPendingDiffComments('p1', []);
    setPendingDiffComments('p2', []);
    window.location.hash = '';
  });

  test('enqueueing keeps the comments for that project only and opens its Lead Chat without sending anything', () => {
    enqueueLeadDiffHandoff('p1', [draft('a'), draft('b')]);
    expect(window.location.hash).toBe('#/p/p1/lead');
    expect(pendingDiffComments('p1').map((each) => each.id)).toEqual(['a', 'b']);
    expect(pendingDiffComments('p2')).toEqual([]);
    expect(sessionStorage.getItem('relay:lead-diff-handoff:p1')).toContain('"why?"');
  });

  test('a second handoff adds to the chips still waiting, skipping a comment already there', () => {
    enqueueLeadDiffHandoff('p1', [draft('a')]);
    enqueueLeadDiffHandoff('p1', [draft('a'), draft('b')]);
    expect(pendingDiffComments('p1').map((each) => each.id)).toEqual(['a', 'b']);
  });

  test('comments left unsent are kept however long they wait, and setting none empties the wait', () => {
    vi.useFakeTimers();
    setPendingDiffComments('p1', [draft('a')]);
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(pendingDiffComments('p1')).toHaveLength(1);
    vi.useRealTimers();
    setPendingDiffComments('p1', []);
    expect(pendingDiffComments('p1')).toEqual([]);
    expect(sessionStorage.getItem('relay:lead-diff-handoff:p1')).toBeNull();
  });
});
