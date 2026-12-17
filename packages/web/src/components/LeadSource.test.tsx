// @vitest-environment jsdom
import type { SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import type { Diff, DiffFileData } from './diff/diff-state';
import { LeadSource } from './LeadSource';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });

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

test('recent commit subjects and ages are formatted', () => {
  vi.spyOn(Date, 'now').mockReturnValue(3600000);
  renderOnWire(<LeadSource {...props} source={snapshot} />);
  click('details summary');
  expect(document.querySelector('details[open]')?.textContent).toContain('Releaseabcdef11h ago');
  vi.restoreAllMocks();
});

test('one source row pairs the active target and totals with the view switch', () => {
  const select = vi.fn();
  renderOnWire(<LeadSource {...props} active={[{ sliceId, title: 'Build' }]} onTarget={select} source={snapshot} />);
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="Branch / Worktree: main"]')!;
  expect(trigger.parentElement?.textContent).toBe('main+2−2ChangesFiles');
  expect(document.querySelector('input, [aria-label="Refresh"]')).toBeNull();
  act(() => void trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  click('[role="menuitem"]:last-child');
  expect(select).toHaveBeenCalledWith(sliceId);
});

test.each([
  ['a b.png', '/api/file/p/a%20b.png'],
  ['added art.png', '/api/file/p/art.png'],
])('Files opens the working-tree image %s in the project file viewer', async (label, url) => {
  vi.stubGlobal('fetch', async () => new Response(null, { headers: { 'content-type': 'image/png' } }));
  renderOnWire(<LeadSource {...props} source={{ ...snapshot, paths: ['a b.png', 'art.png'] }} />);
  click('[data-slot="toggle-group-item"]:last-child');
  await act(async () => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  expect(dialog()?.querySelector('img')?.getAttribute('src')).toBe(url);
});

test.each(['art.png', 'lock.png'])('Files opens an oversized untracked %s even when the diff skips binary detection', async (path) => {
  const oversized: DiffFileData = {
    path, oldPath: null, status: 'added', binary: false, truncated: true, truncatedReason: 'file_too_large',
    additions: 0, deletions: 0, slices: [], hunks: [],
  };
  vi.stubGlobal('fetch', async () => new Response(null, { headers: { 'content-type': 'image/png' } }));
  renderOnWire(<LeadSource {...props} source={{ ...snapshot, files: [oversized], paths: [oversized.path] }} />);
  click('[data-slot="toggle-group-item"]:last-child');
  await act(async () => document.querySelector<HTMLButtonElement>(`[aria-label="added ${path}"]`)!.click());
  expect(dialog()?.querySelector('img')?.getAttribute('src')).toBe(`/api/file/p/${path}`);
});

test.each([
  { target: null, status: 'deleted' as const },
  { target: sliceId, status: 'modified' as const },
])('Files keeps $status binaries outside the project viewer when unavailable there', ({ target, status }) => {
  const binary = { ...file, status, binary: true, path: 'art.png', hunks: [] };
  renderOnWire(<LeadSource {...props} sliceId={target} source={{ ...snapshot, files: [binary] }} />);
  click('[data-slot="toggle-group-item"]:last-child');
  click(`[aria-label="${status} art.png"]`);
  expect(dialog()?.textContent).toContain('Binary file, no text diff.');
});

test('a slice lists changed paths and loads the full diff from the same worktree', async () => {
  const wire = renderOnWire(<LeadSource {...props} sliceId={sliceId} source={{ ...snapshot, truncatedFiles: true, files: [{ ...file, truncated: true }] }} />);
  click('[data-slot="toggle-group-item"]:last-child');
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
  expect(wire.calls('git.diff')).toEqual([{ target: 'slice', sliceId, path: file.path }]);
  await wire.answer('git.diff', { ...snapshot, files: [file] });
  expect(dialog()?.textContent).not.toContain('excerpt');
  expect(dialog()?.textContent).toContain('3−old4+new');
  expect(dialog()?.querySelectorAll('button')).toHaveLength(1);
  close();
  expect(document.querySelector(row)).not.toBeNull();
});

test('Changes expands in place, preserves the row across pop-out, and folds away', () => {
  const hunks = [...file.hunks, {
    header: '@@ -8 +9 @@', oldStart: 8, newStart: 9, oldLines: 1, newLines: 1,
    lines: [{ kind: 'context' as const, oldLine: 8, newLine: 9, text: 'tail' }],
  }];
  const wire = renderOnWire(<LeadSource {...props} source={{ ...snapshot, files: [{ ...file, hunks }] }} />);
  const row = '[aria-label="modified web/src/file.ts"]';
  expect(document.body.textContent).not.toContain('unchanged lines');
  click(row);
  expect(dialog()).toBeNull();
  expect(document.body.textContent).toContain('2 unchanged lines3−old4+new4 unchanged lines9');
  expect(document.body.textContent).not.toContain('@@');
  click('[aria-label="Open full diff for web/src/file.ts"]');
  expect(wire.calls('git.diff')).toEqual([]);
  expect(dialog()?.textContent).toContain('@@ -8 +9 @@89');
  close();
  expect(document.querySelector(row)?.getAttribute('aria-expanded')).toBe('true');
  click(row);
  expect(document.body.textContent).not.toContain('unchanged lines');
});

test('binary and oversized changes can stay open together with inline explanations', () => {
  renderOnWire(<LeadSource {...props} source={snapshot} />);
  click('[aria-label="added art.png"]');
  click('[aria-label="deleted big.txt"]');
  expect(document.body.textContent).toContain('Binary file');
  expect(document.body.textContent).toContain('too large');
});
