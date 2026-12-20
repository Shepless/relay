// @vitest-environment jsdom
import type { SliceId } from '@relay-v3/contract';
import { act, type ComponentProps } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import type { Diff, DiffFileData } from './diff/diff-state';
import { LeadSource } from './LeadSource';
import { useLoadFullFile } from './diff/SourceDiffSheet';
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });
function Source(input: Omit<ComponentProps<typeof LeadSource>, 'loadFullFile'>) {
  const loadFullFile = useLoadFullFile(input.projectId, input.sliceId === null ? { target: 'working' } : { target: 'slice', sliceId: input.sliceId });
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

test.each([ { path: 'a b.png', binary: true }, { path: 'lock.png', binary: false }])('Files previews working-tree images in the drawer including oversized $path', async ({ path, binary }) => {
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
    close();
    act(() => { vi.runOnlyPendingTimers(); });
    expect(document.activeElement).toBe(opener);
  } finally { vi.useRealTimers(); }
});
test('a slice lists changed paths and loads the full diff from the same worktree', async () => {
  const wire = renderOnWire(<Source {...props} sliceId={sliceId} source={{ ...snapshot, truncatedFiles: true, files: [{ ...file, truncated: true }] }} />);
  expect(document.querySelector('[aria-label="src"]')).toBeNull();
  click('[aria-label="web"]');
  click('[aria-label="src"]');
  const row = '[aria-label="modified web/src/file.ts"]';
  click(row);
  expect(wire.calls('git.diff')).toEqual([{ target: 'slice', sliceId, path: file.path, fullFile: true }]);
  await wire.answer('git.diff', { ...snapshot, files: [file] });
  expect(dialog()?.textContent).toContain('3−old4+new');
  expect(dialog()?.querySelectorAll('button')).toHaveLength(1);
  close();
  expect(document.querySelector(row)).not.toBeNull();
});
