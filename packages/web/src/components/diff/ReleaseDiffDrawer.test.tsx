// @vitest-environment jsdom
import type { SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../../transport/react';
import { RelaySocket } from '../../transport/ws';
import { TooltipProvider } from '../../ui/tooltip';
import type { Diff, DiffFileData } from './diff-state';
import { pendingDiffComments, setPendingDiffComments } from './lead-handoff';
import { ReleaseDiffDrawer } from './ReleaseDiffDrawer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TAG = { sliceId: '11111111-1111-4111-8111-111111111111' as SliceId, code: 'M85/06', title: 'Lead handoff' };
const file = (path: string, over: Partial<DiffFileData> = {}): DiffFileData => ({
  path, oldPath: null, status: 'modified', binary: false, additions: 2, deletions: 0, truncated: false, truncatedReason: null, slices: [TAG],
  hunks: [{ header: '@@ -83,1 +83,3 @@', oldStart: 83, oldLines: 1, newStart: 83, newLines: 3, lines: [
    { kind: 'context', oldLine: 83, newLine: 83, text: 'start();' },
    { kind: 'add', oldLine: null, newLine: 84, text: 'first();' },
    { kind: 'add', oldLine: null, newLine: 85, text: 'second();' },
  ] }],
  ...over,
});
const DIFF: Diff = {
  source: 'release', baseCommit: null, headCommit: null, worktree: null, totalFiles: 2, truncatedFiles: false, totalAdditions: 4, totalDeletions: 0, slices: [TAG],
  files: [file('src/a.ts'), file('src/b.ts', { slices: [] })],
};

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  sessionStorage.clear();
  setPendingDiffComments('p1', []);
  window.location.hash = '';
});

function mount(releaseId = 'rel-1') {
  const sent: { callId?: number; call?: { name: string; input: unknown } }[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text)), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><ReleaseDiffDrawer projectId="p1" releaseId={releaseId} /></TooltipProvider></TransportProvider>));
  return {
    container,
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

test('the combined release diff tags each file with its slices, expands full screen, and sends comments to Lead Chat as unsent chips', async () => {
  const screen = mount();
  expect(text()).toContain('Reading the diff');
  expect(screen.calls()).toEqual([{ target: 'release', releaseId: 'rel-1' }]);
  await screen.answer(DIFF);
  expect(document.querySelector('ul[aria-label="Slices that changed src/a.ts"]')?.textContent).toBe('M85/06');
  expect(document.querySelector('ul[aria-label="Slices that changed src/b.ts"]')).toBeNull();
  expect(button('Send to Lead (0)').disabled).toBe(true);

  expect(button('modified src/a.ts').getAttribute('aria-expanded')).toBe('false');
  click('modified src/a.ts');
  click('Comment on line 84');
  const box = document.querySelector('textarea[aria-label="Comment"]') as HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, 'Why here?');
  act(() => void box.dispatchEvent(new Event('input', { bubbles: true })));
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })));
  expect(text()).toContain('Lead Chat gets:src/a.ts:L84');

  click('Expand');
  expect(document.querySelector('[role="dialog"][aria-label="Review changes"]')).not.toBeNull();
  expect(document.querySelectorAll('section[aria-label="src/a.ts"]')).toHaveLength(1); // the inline copy is unmounted while the modal is open

  act(() => (document.querySelector('[role="toolbar"] button:last-child') as HTMLButtonElement).click());
  expect(window.location.hash).toBe('#/p/p1/lead');
  expect(pendingDiffComments('p1').map((chip) => [chip.path, chip.from, chip.text])).toEqual([['src/a.ts', 84, 'Why here?']]);
  expect(sessionStorage.getItem('relay:diff-drafts:release:rel-1')).toBeNull(); // handed over, not left to send twice
});

test('the drawer fills a PanelRow, aligns its inline footer to the panel without SheetBody margins, and scopes jump targets per release', async () => {
  const scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
  const first = mount('rel-1');
  expect(first.container.firstElementChild?.className).toContain('flex-1');
  await first.answer(DIFF);

  const toolbar = first.container.querySelector('[role="toolbar"]') as HTMLElement;
  expect(toolbar.className).not.toContain('md:-mx-6');
  expect(toolbar.className).not.toContain('-mb-4');
  expect(toolbar.className).not.toContain('sticky');
  expect(toolbar.parentElement?.className).toContain('-mx-4 -mb-3 border-t border-border');

  const second = mount('rel-2');
  await second.answer(DIFF);
  const jump = Array.from(second.container.querySelectorAll<HTMLButtonElement>('details ul button'))[0] as HTMLButtonElement;
  act(() => jump.click());
  expect(scroll).toHaveBeenCalledOnce();
  expect(scroll.mock.instances[0]).toBe(document.getElementById('changes-file-rel-2-0'));
  expect(scroll.mock.instances[0]).not.toBe(document.getElementById('changes-file-rel-1-0'));
});

test('an empty release shows its empty state without review controls', async () => {
  const screen = mount();
  await screen.answer({ ...DIFF, totalFiles: 0, totalAdditions: 0, files: [], slices: [] });
  expect(text()).toContain('No changes');
  expect(screen.container.querySelector('[role="toolbar"]')).toBeNull();
});
