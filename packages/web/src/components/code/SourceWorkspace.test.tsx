// @vitest-environment jsdom
import type { MilestoneId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../../transport/fake-wire';
import { pendingLeadDraft, setPendingLeadDraft } from '../lead-draft-handoff';
import type { Diff, DiffFileData } from '../diff/diff-state';
import { SourceWorkspace } from './SourceWorkspace';

afterEach(() => { unmountPages(); setPendingLeadDraft('p', null); vi.unstubAllGlobals(); });

const milestoneId = '2c6d4b2f-8e3a-4f9b-8d7c-2b3c4d5e6f7a' as MilestoneId;
const file: DiffFileData = {
  path: 'web/src/file.ts', oldPath: null, status: 'modified', binary: false, truncated: false, truncatedReason: null,
  additions: 1, deletions: 1, slices: [], hunks: [{
    header: '@@ -1,2 +1,2 @@', oldStart: 1, newStart: 1, oldLines: 2, newLines: 2,
    lines: [{ kind: 'context', text: 'keep', oldLine: 1, newLine: 1 }, { kind: 'del', text: 'old', oldLine: 2, newLine: null },
      { kind: 'add', text: 'new', oldLine: null, newLine: 2 }],
  }],
};
const clean: Diff = {
  source: 'worktree', baseCommit: null, headCommit: null, worktree: { path: '/repo', branch: 'main' },
  totalFiles: 0, totalAdditions: 0, totalDeletions: 0, truncatedFiles: false, slices: [], files: [], commits: [],
  paths: ['web/src/file.ts', 'docs/notes.md'],
};
const dirty: Diff = { ...clean, totalFiles: 1, totalAdditions: 1, totalDeletions: 1, files: [file] };

const unavailable: Diff = { ...clean, source: 'none', worktree: null };
const milestoneWorktrees = [{ milestoneId, code: 'M3', title: 'Engine', branch: 'relay/milestone-M3' }];

const onPhone = () => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }));
const pickMilestone = async () => {
  await act(async () => { query('[aria-label="Branch / Worktree: main"]')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })); });
  await act(async () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(item => item.textContent === 'M3 · relay/milestone-M3')!.click());
};
const query = (selector: string) => document.querySelector<HTMLElement>(selector);
const click = (selector: string) => act(async () => query(selector)!.click());
const press = (text: string) => act(async () => Array.from(document.querySelectorAll('button')).find(button => button.textContent === text)!.click());
const tabs = () => Array.from(document.querySelectorAll('[aria-label="Source list"] [role="radio"]')).map(tab => tab.textContent);
const openFile = async () => {
  await click('[aria-label="web"]');
  await click('[aria-label="src"]');
  await click('[aria-label$="web/src/file.ts"]');
};

test('a clean checkout offers only Files and Commits; changes add the Changes tab, which leaves again with them', async () => {
  const wire = renderOnWire(<SourceWorkspace projectId="p" />);
  await wire.show('source', clean);
  expect(tabs()).toEqual(['Files', 'Commits']);
  await wire.show('source', dirty);
  expect(tabs()).toEqual(['Files', 'Changes1', 'Commits']);
  await press('Changes1');
  expect(query('[aria-label="modified web/src/file.ts"]')).not.toBeNull();
  await wire.show('source', clean);
  expect(tabs()).toEqual(['Files', 'Commits']);
  expect(query('[aria-label="web"]')).not.toBeNull();
  await wire.show('source', dirty);
  expect(query('[aria-label="web"]')).not.toBeNull();
  await wire.show('source', { ...clean, commits: [{ sha: 'abcdef123', subject: '**Release**', committedAt: 0 }] });
  await press('Commits');
  expect(document.body.textContent).toContain('Releaseabcdef1');
});

test('filtering narrows the tree and opens matching folders; clearing a dead end restores it', async () => {
  const wire = renderOnWire(<SourceWorkspace projectId="p" />);
  await wire.show('source', clean);
  const type = (value: string) => act(async () => {
    const input = query('[aria-label="Filter files"]') as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await type('FILE.TS');
  expect(query('[aria-label="web/src/file.ts"]')).not.toBeNull();
  expect(query('[aria-label="docs"]')).toBeNull();
  await click('[aria-label="web"]');
  await type('');
  expect(query('[aria-label="web"]')!.getAttribute('aria-expanded')).toBe('false');
  await type('nothing');
  expect(document.body.textContent).toContain('No files match');
  await press('Clear filter');
  expect(query('[aria-label="docs"]')).not.toBeNull();
});

test('a modified file loads with a Raw and Diff toggle, and offers its path and a Lead draft', async () => {
  const writeText = vi.fn(() => Promise.resolve());
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const wire = renderOnWire(<SourceWorkspace projectId="p" />);
  await wire.show('source', dirty);
  await openFile();
  expect(wire.calls('git.diff')).toEqual([{ target: 'working', path: file.path, fullFile: true }]);
  await wire.answer('git.diff', { ...clean, files: [file] });
  const viewer = () => query('[aria-label="File"]')!.textContent;
  expect(viewer()).toContain('−old');
  await press('Raw');
  expect(viewer()).not.toContain('old');
  expect(viewer()).toContain('new');
  await press('Copy path');
  expect(writeText).toHaveBeenCalledWith(file.path);
  expect(viewer()).toContain('Copied');
  await press('Ask Lead');
  expect(pendingLeadDraft('p')).toBe(`About \`${file.path}\`:`);
});

test('a given file and line open raw, highlighted and scrolled to, with the tree expanded to it', async () => {
  const scrolled = vi.fn();
  Element.prototype.scrollIntoView = scrolled;
  const wire = renderOnWire(<SourceWorkspace projectId="p" path={file.path} line={2} />);
  await wire.show('source', dirty);
  await wire.answer('git.diff', { ...clean, files: [file] });
  expect(query('[aria-label="modified web/src/file.ts"]')?.getAttribute('aria-current')).toBe('true');
  expect(query('#source-L2')?.firstElementChild?.className).toContain('bg-primary/15');
  expect(scrolled).toHaveBeenCalled();
  expect(query('[aria-label="File"]')!.textContent).not.toContain('old');
});

test('a folder asked from Architecture filters the tree and stays filtered when a file in it is opened', async () => {
  const wire = renderOnWire(<SourceWorkspace projectId="p" path="web" />);
  await wire.show('source', clean);
  const filter = () => (query('[aria-label="Filter files"]') as HTMLInputElement).value;
  expect(filter()).toBe('web/');
  expect(query('[aria-label="docs"]')).toBeNull();
  await click('[aria-label$="web/src/file.ts"]');
  expect(query('[aria-label="File"] h2')).not.toBeNull();
  expect(filter()).toBe('web/');
  expect(query('[aria-label="docs"]')).toBeNull();
});

test('switching from clean main to a changed worktree reveals Changes and reads files from it', async () => {
  const wire = renderOnWire(<SourceWorkspace projectId="p" />);
  await wire.show('source', { ...clean, milestoneWorktrees });
  expect(tabs()).toEqual(['Files', 'Commits']);
  await pickMilestone();
  await wire.show('source', { ...dirty, milestoneWorktrees });
  expect(tabs()).toEqual(['Files', 'Changes1', 'Commits']);
  await openFile();
  expect(wire.calls('git.diff')).toEqual([{ target: 'milestone', milestoneId, path: file.path, fullFile: true }]);
});

test('on a phone the list drills into the file and Back returns', async () => {
  onPhone();
  const wire = renderOnWire(<SourceWorkspace projectId="p" />);
  await wire.show('source', dirty);
  expect(query('[aria-label="File"]')).toBeNull();
  await openFile();
  expect(query('[aria-label="Source files"]')!.hidden).toBe(true);
  await click('[aria-label="Back to Files"]');
  expect(query('[aria-label="File"]')).toBeNull();
  expect(query('[aria-label="Source files"]')!.hidden).toBe(false);
});

test('a phone link to a file shows the source loading, then its error, and Retry opens the file', async () => {
  onPhone();
  const wire = renderOnWire(<SourceWorkspace projectId="p" path={file.path} line={2} />);
  const pane = () => query('[aria-label="File"]')!;
  expect(pane().querySelector('[aria-label="Reading project files"]')).not.toBeNull();
  await wire.failView('source', 'Connection interrupted');
  expect(pane().querySelector('[role="alert"]')).not.toBeNull();
  expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(pane().textContent).not.toContain('Connection interrupted');
  await press('Technical details');
  expect(pane().querySelector('pre')?.textContent).toBe('Connection interrupted');
  await press('Try again');
  await wire.show('source', dirty);
  expect(pane().querySelector('h2')!.textContent).toBe('file.ts');
});

test('a file picked by hand stays open through a failed read and its Retry', async () => {
  const wire = renderOnWire(<SourceWorkspace projectId="p" />);
  await wire.show('source', dirty);
  await openFile();
  await wire.show('source', unavailable);
  expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
  await press('Try again');
  await wire.show('source', dirty);
  expect(query('[aria-label="File"] h2')!.textContent).toBe('file.ts');
});

test('a worktree that disappears closes its open file instead of reading it from main', async () => {
  const wire = renderOnWire(<SourceWorkspace projectId="p" />);
  await wire.show('source', { ...clean, milestoneWorktrees });
  await pickMilestone();
  await wire.show('source', { ...dirty, milestoneWorktrees });
  await openFile();
  await wire.show('source', { ...unavailable, milestoneWorktrees: [] });
  await wire.show('source', { ...clean, milestoneWorktrees: [] });
  expect(query('[aria-label="File"]')!.textContent).toContain('Pick a file');
  expect(wire.calls('git.diff')).toEqual([{ target: 'milestone', milestoneId, path: file.path, fullFile: true }]);
});

test('only a slice with a live build is offered, and a failed read of it retries that build', async () => {
  const wire = renderOnWire(<SourceWorkspace projectId="p" />);
  const slice = { sliceId: '1b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f', sliceCode: 'M127-2', title: 'Build', state: 'active', hold: null, nextRetryAt: null,
    currentStep: 'build', workflowSlug: 'feature', milestoneId, milestoneCode: 'M127', milestoneTitle: 'Source', queuedSeq: null, updatedAt: 0 };
  const held = { ...slice, sliceId: '2c6d4b2f-8e3a-4f9b-8d7c-2b3c4d5e6f70', sliceCode: 'M127-3', state: 'queued', queuedSeq: 1 };
  const worktrees = [{ sliceId: slice.sliceId, title: 'Build', code: 'M127/01', branch: 'relay/build' }];
  await wire.show('workRail', { active: [slice, held], queued: [], playbooks: [], gates: [] });
  await wire.show('source', { ...clean, worktrees });
  await act(async () => { query('[aria-label="Branch / Worktree: main"]')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })); });
  const items = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  expect(items().map((item) => item.textContent)).toEqual(['main', 'M127-2 · Build']);
  await act(async () => items()[1]!.click());
  const reads = () => wire.views().filter((name) => name === 'source').length;
  await wire.show('source', { ...unavailable, worktrees });
  const before = reads();
  await press('Try again');
  expect(reads()).toBe(before + 1);
  await wire.show('source', { ...clean, worktree: { path: '/build', branch: 'relay/build' }, worktrees });
  expect(query('[aria-label="Branch / Worktree: M127-2"]')).not.toBeNull();
});
