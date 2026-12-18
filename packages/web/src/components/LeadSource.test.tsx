// @vitest-environment jsdom
import type { SliceId } from '@relay-v3/contract';
import { act, type ComponentProps } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import type { Diff, DiffFileData } from './diff/diff-state';
import { LeadSource } from './LeadSource';
import { useLoadFullFile } from './diff/SourceDiffSheet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });

function Source(input: Omit<ComponentProps<typeof LeadSource>, 'loadFullFile'>) {
  const loadFullFile = useLoadFullFile(input.projectId, input.sliceId);
  return <LeadSource {...input} loadFullFile={loadFullFile} />;
}

const file: DiffFileData = {
  path: 'web/src/file.ts', oldPath: null, status: 'modified', binary: false, truncated: false, truncatedReason: null,
  additions: 1, deletions: 1, slices: [], hunks: [{
    header: '@@ -3 +4 @@', oldStart: 3, newStart: 4, oldLines: 1, newLines: 1,
    lines: [{ kind: 'del', text: 'old', oldLine: 3, newLine: null }, { kind: 'add', text: 'new', oldLine: null, newLine: 4 }],
  }],
};
const sliceId = '1b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f' as SliceId;
const props = { projectId: 'p', active: [], sliceId: null, onTarget: () => undefined, refresh: () => undefined };
const snapshot: Diff = {
  source: 'worktree', baseCommit: null, headCommit: null, worktree: { path: '/repo', branch: 'main' },
  totalFiles: 3, totalAdditions: 2, totalDeletions: 2, truncatedFiles: false, slices: [],
  files: [
    file, { ...file, status: 'added', path: 'art.png', binary: true, hunks: [], deletions: 0 },
    { ...file, status: 'deleted', path: 'big.txt', truncated: true, hunks: [], additions: 0 },
  ], commits: [{ sha: 'abcdef123', subject: '**Release**', committedAt: 0 }],
} as const;

const click = (selector: string) => act(() => document.querySelector<HTMLElement>(selector)!.click());
const dialog = () => document.querySelector('[role="dialog"]');
const close = () => click('[aria-label="Close"]');

test('empty source views fill the column below the view switch', () => {
  renderOnWire(<Source {...props} source={{ ...snapshot, files: [], paths: [], totalFiles: 0, commits: [] }} />);
  const tabs = document.querySelectorAll<HTMLButtonElement>('[aria-label="Source view"] button');
  const state = () => document.querySelector('[aria-label="Source view"] + [data-empty-state="page"]');
  expect(state()?.parentElement?.className.split(' ')).toEqual(expect.arrayContaining(['flex', 'flex-auto', 'flex-col']));
  expect(state()?.textContent).toContain('No files');
  act(() => tabs[1]!.click());
  expect(state()?.textContent).toContain('No local changes');
  act(() => tabs[2]!.click());
  expect(state()?.textContent).toContain('No commits yet');
});

test('missing history is distinct from an empty commit list', () => {
  const source = { ...snapshot };
  delete source.commits;
  renderOnWire(<Source {...props} sliceId={sliceId} source={source} />);
  click('[aria-label="Source view"] button:last-child');
  expect(document.querySelector('[data-empty-state="page"]')?.textContent).toContain('Commit history unavailable for this worktree');
});

test('recent commit subjects and ages are formatted', () => {
  vi.spyOn(Date, 'now').mockReturnValue(3600000);
  renderOnWire(<Source {...props} source={snapshot} />);
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Source view"] button'));
  expect(tabs.map(tab => tab.textContent)).toEqual(['Files', 'Changes', 'Commits']);
  expect(tabs[0]?.dataset.state).toBe('on');
  expect(document.body.textContent).not.toContain('Release');
  act(() => tabs[2]!.click());
  expect(document.querySelector('details, [aria-label="web"]')).toBeNull();
  expect(document.body.textContent).toContain('Releaseabcdef11h ago');
  vi.restoreAllMocks();
});

test('the target and totals share a row above the view switch', () => {
  const select = vi.fn();
  const title = 'Build ' + 'a very long title '.repeat(6).trim();
  renderOnWire(<Source {...props} active={[{ sliceId, sliceCode: 'M130-2', title: `**${title}** (M130-2)` }]} onTarget={select} source={snapshot} />);
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="Branch / Worktree: main"]')!;
  expect(document.querySelector('[aria-label="Source view"]')?.classList.contains('h-7')).toBe(true);
  expect(trigger.parentElement?.textContent).toBe('main+2−2');
  expect(Array.from(trigger.classList)).toEqual(expect.arrayContaining(['justify-between', 'border-edge', 'bg-track']));
  expect(document.querySelector('input, [aria-label="Refresh"]')).toBeNull();
  act(() => void trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(document.querySelector('[role="menu"]')?.textContent).toBe(`BranchesmainWorktreesM130-2 · ${title}`);
  const worktree = document.querySelector('[role="menuitem"] [title]');
  expect(worktree?.getAttribute('title')).toBe(`M130-2 · ${title}`);
  expect(worktree?.classList.contains('truncate')).toBe(true);
  click('[role="menuitem"]:last-child');
  expect(select).toHaveBeenCalledWith(sliceId);
});

test('a detached checkout is identified in the trigger and menu', () => {
  renderOnWire(<Source {...props} source={{ ...snapshot, worktree: { path: '/repo', branch: null } }} />);
  const trigger = document.querySelector('[aria-label="Branch / Worktree: Detached HEAD"]')!;
  act(() => void trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(document.querySelector('[role="menuitem"]')?.textContent).toBe('Detached HEAD');
});

test.each([
  { path: 'a b.png', binary: true },
  { path: 'lock.png', binary: false },
])('Files previews working-tree images in the drawer including oversized $path', async ({ path, binary }) => {
  const image = { ...file, path, binary, truncated: !binary, truncatedReason: binary ? null : 'file_too_large', hunks: [] };
  const wire = renderOnWire(<Source {...props} source={{ ...snapshot, paths: [path] }} />);
  click(`[aria-label="${path}"]`);
  await wire.answer('git.diff', { ...snapshot, files: [image] });
  expect(dialog()?.querySelector('img')?.getAttribute('src')).toBe(`/api/file/p/${encodeURIComponent(path)}`);
});

test('Files reads an unchanged file and returns focus after close', async () => {
  vi.useFakeTimers();
  try {
    const path = 'notes.txt';
    const wire = renderOnWire(<Source {...props} source={{ ...snapshot, paths: [path] }} />);
    const row = '[aria-label="notes.txt"]';
    const opener = document.querySelector<HTMLElement>(row)!;
    opener.focus();
    click(row);
    expect(dialog()?.querySelector('[role="status"]')).not.toBeNull();
    expect(wire.calls('git.diff')).toEqual([{ target: 'working', path, fullFile: true }]);
    await wire.answer('git.diff', { ...snapshot, files: [{ ...file, path, additions: 0, deletions: 0,
      hunks: [{ ...file.hunks[0], lines: [{ kind: 'context', text: 'unchanged', oldLine: 1, newLine: 1 }] }] }] });
    expect(dialog()?.textContent).toContain('unchanged');
    close();
    act(() => { vi.runOnlyPendingTimers(); });
    expect(document.activeElement).toBe(opener);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  { target: null, status: 'deleted' as const },
  { target: sliceId, status: 'modified' as const },
])('Files keeps $status binaries outside the project viewer when unavailable there', async ({ target, status }) => {
  const binary = { ...file, status, binary: true, path: 'art.png', hunks: [] };
  const wire = renderOnWire(<Source {...props} sliceId={target} source={{ ...snapshot, files: [binary] }} />);
  click(`[aria-label="${status} art.png"]`);
  await wire.answer('git.diff', { ...snapshot, files: [binary] });
  expect(dialog()?.textContent).toContain('Binary file, no text diff.');
});

test('a slice lists changed paths and loads the full diff from the same worktree', async () => {
  const wire = renderOnWire(<Source {...props} sliceId={sliceId} source={{ ...snapshot, truncatedFiles: true, files: [{ ...file, truncated: true }] }} />);
  expect(document.body.textContent).toContain('List truncated');
  expect(document.querySelector('[aria-label="src"]')).toBeNull();
  click('[aria-label="web"]');
  click('[aria-label="src"]');
  const row = '[aria-label="modified web/src/file.ts"]';
  const button = document.querySelector(row)!;
  expect(button.className).toContain('h-6 pointer-coarse:h-11');
  expect(button.parentElement?.classList.contains('border-l')).toBe(true);
  expect(button.querySelector('svg')?.classList.contains('text-info')).toBe(true);
  click(row);
  expect(wire.calls('git.diff')).toEqual([{ target: 'slice', sliceId, path: file.path, fullFile: true }]);
  await wire.answer('git.diff', { ...snapshot, files: [file] });
  expect(dialog()?.textContent).not.toContain('excerpt');
  expect(dialog()?.textContent).toContain('3−old4+new');
  expect(dialog()?.querySelectorAll('button')).toHaveLength(1);
  close();
  expect(document.querySelector(row)).not.toBeNull();
});

test('Changes expands in place, preserves the row across pop-out, and folds away', async () => {
  const hunks = [...file.hunks, {
    header: '@@ -8 +9 @@', oldStart: 8, newStart: 9, oldLines: 1, newLines: 1,
    lines: [{ kind: 'context' as const, oldLine: 8, newLine: 9, text: 'tail' }],
  }];
  const wire = renderOnWire(<Source {...props} source={{ ...snapshot, files: [{ ...file, hunks }] }} />);
  const row = '[aria-label="modified web/src/file.ts"]';
  click('[aria-label="Source view"] button:nth-of-type(2)');
  expect(document.querySelector(row)?.textContent).toBe('Mfile.tsweb/src/+1−1');
  expect(document.body.textContent).not.toContain('unchanged lines');
  click(row);
  expect(dialog()).toBeNull();
  expect(document.body.textContent).toContain('2 unchanged lines3−old4+new4 unchanged lines9');
  expect(document.body.textContent).not.toContain('@@');
  click('[aria-label="Open full diff for web/src/file.ts"]');
  expect(wire.calls('git.diff')).toEqual([{ target: 'working', path: file.path, fullFile: true }]);
  await wire.answer('git.diff', { ...snapshot, files: [{ ...file, hunks }] });
  expect(dialog()?.textContent).toContain('@@ -8 +9 @@89');
  close();
  expect(document.querySelector(row)?.getAttribute('aria-expanded')).toBe('true');
  click(row);
  expect(document.body.textContent).not.toContain('unchanged lines');
});

test('binary and oversized changes can stay open together with inline explanations', () => {
  renderOnWire(<Source {...props} source={snapshot} />);
  click('[aria-label="Source view"] button:nth-of-type(2)');
  click('[aria-label="added art.png"]');
  click('[aria-label="deleted big.txt"]');
  expect(document.body.textContent).toContain('Binary file');
  expect(document.body.textContent).toContain('too large');
});
