// @vitest-environment jsdom
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../../ui/tooltip';
import { useFullFiles, type Composer, type Diff, type DiffFileData, type DiffLineData } from './diff-state';
import { FullScreenDiffModal } from './FullScreenDiffModal';
import type { ThreadControls } from './LineThread';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const line = (kind: DiffLineData['kind'], n: number, text: string): DiffLineData => ({ kind, oldLine: kind === 'add' ? null : n, newLine: kind === 'del' ? null : n, text });
const file = (path: string, lines: DiffLineData[]): DiffFileData => ({
  path, oldPath: null, status: 'modified', binary: false, additions: 1, deletions: 1, truncated: false, truncatedReason: null, slices: [],
  hunks: [{ header: '@@ -1,3 +1,4 @@', oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines }],
});
const DIFF: Diff = {
  source: 'worktree', baseCommit: null, headCommit: null, worktree: null, totalFiles: 2, truncatedFiles: false, totalAdditions: 2, totalDeletions: 1, slices: [],
  files: [
    file('src/x.ts', [line('context', 1, 'start();'), line('del', 2, 'old needle'), line('add', 2, 'new needle'), line('add', 3, 'second needle')]),
    file('lib/y.ts', [line('add', 1, 'tail needle')]),
  ],
};

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  Reflect.deleteProperty(window, 'matchMedia');
});

/** The modal over an open sheet (any Radix dialog stands in for the slice slide-over), with the tab's own state around it. */
function Harness({ onClose, onSheetChange }: { readonly onClose: () => void; readonly onSheetChange: (open: boolean) => void }) {
  const [composer, setComposer] = useState<Composer | null>(null);
  const [viewed, setViewed] = useState<ReadonlySet<string>>(new Set(['lib/y.ts']));
  const full = useFullFiles(DIFF);
  const controls: ThreadControls = {
    drafts: [{ id: 'd1', path: 'src/x.ts', side: 'new', from: 3, to: 3, text: 'note' }], composer, onCancel: () => setComposer(null), onChange: () => undefined, onSubmit: () => undefined, onEdit: () => undefined, onDelete: () => undefined,
  };
  return (
    <TooltipProvider>
      <DialogPrimitive.Root open onOpenChange={onSheetChange}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Content aria-label="Slice" aria-describedby={undefined}>
            <DialogPrimitive.Title>Slice</DialogPrimitive.Title>
            <FullScreenDiffModal open onClose={onClose} diff={DIFF} full={full} controls={controls} looks={[]} looking onLooking={() => undefined} footer={null} viewed={viewed}
              onViewed={(path, on) => setViewed((now) => new Set(on ? [...now, path] : [...now].filter((each) => each !== path)))}
              load={async () => DIFF.files[0] as DiffFileData} onLine={(path, side, n) => setComposer({ path, side, from: n, to: n, text: '' })} />
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </TooltipProvider>
  );
}

function mount() {
  const onClose = vi.fn();
  const onSheetChange = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<Harness onClose={onClose} onSheetChange={onSheetChange} />));
  return { onClose, onSheetChange };
}

const escape = (target: Element | Document) => act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
const click = (selector: string) => act(() => document.querySelector<HTMLElement>(selector)?.click());
const type = (input: HTMLInputElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const finder = () => document.querySelector<HTMLInputElement>('input[aria-label="Find in diff"]') as HTMLInputElement;

test('Escape closes an open comment box first, then the modal alone, leaving the sheet under it open', () => {
  const { onClose, onSheetChange } = mount();
  expect(document.querySelector('[role="dialog"][aria-label="Review changes"]')?.getAttribute('aria-modal')).toBe('true');
  click('button[aria-label="Comment on line 2"]');
  const box = document.querySelector('textarea[aria-label="Comment"]') as HTMLTextAreaElement;
  escape(box);
  expect(document.querySelector('textarea[aria-label="Comment"]')).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  escape(document);
  expect(onClose).toHaveBeenCalledOnce();
  expect(onSheetChange).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"][aria-label="Slice"]')).not.toBeNull();
});

test('the sidebar groups files by directory with progress and comment badges, and find steps through hits, unfolding a viewed file it reaches', () => {
  mount();
  const side = document.querySelector('aside[aria-label="Changed files"]') as HTMLElement;
  expect(side.textContent).toContain('1 of 2 viewed');
  expect(side.textContent).toContain('src/');
  expect(side.textContent).toContain('● 1');
  expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('1');
  const findKey = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true });
  act(() => void window.dispatchEvent(findKey));
  expect(findKey.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(finder());

  type(finder(), 'NEEDLE');
  expect(document.body.textContent).toContain('1 of 4');
  expect(document.querySelectorAll('mark')).toHaveLength(3); // the viewed file is still folded
  click('button[aria-label="Previous match"]'); // wraps to the last hit, which sits in the viewed file
  expect(document.body.textContent).toContain('4 of 4');
  expect(document.querySelectorAll('mark')).toHaveLength(4);
  expect(document.querySelector('[role="checkbox"][aria-label="Viewed lib/y.ts"]')?.getAttribute('aria-checked')).toBe('false');
  type(finder(), 'zzz');
  expect(document.body.textContent).toContain('No matches');
});

test('ticking Viewed never scrolls back to the current hit, and only Find or a step does', () => {
  const scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
  mount();
  type(finder(), 'needle');
  expect(scroll).toHaveBeenCalledOnce(); // the first hit, scrolled to once
  scroll.mockClear();
  click('[role="checkbox"][aria-label="Viewed src/x.ts"]');
  click('[role="checkbox"][aria-label="Viewed src/x.ts"]');
  expect(scroll).not.toHaveBeenCalled();
  click('button[aria-label="Next match"]');
  expect(scroll).toHaveBeenCalledOnce();
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

test('Split pairs removals with additions and hatches the empty side; a phone keeps Unified and offers a file list', () => {
  mount();
  expect(document.querySelector('[data-layout="unified"]')).not.toBeNull();
  act(() => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Split')?.click());
  expect(document.querySelector('[data-layout="split"]')).not.toBeNull();
  expect(document.querySelectorAll('[data-gap]')).toHaveLength(1);
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  mount();
  expect(document.querySelector('[data-layout="unified"]')).not.toBeNull();
  expect(document.querySelector('[data-gap]')).toBeNull();
  expect(document.querySelector('[role="radiogroup"], aside[aria-label="Changed files"]')).toBeNull();
  expect(document.querySelector('details summary')?.textContent).toContain('2 files');
});
