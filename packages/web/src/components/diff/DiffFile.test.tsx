import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { Hunks } from './DiffFile';
import type { DiffFileData } from './diff-state';

test('a deletion alone keeps the full-file hunk header', () => {
  const header = '@@ -1,1 +0,0 @@';
  const file: DiffFileData = {
    path: 'a', oldPath: null, status: 'deleted', binary: false, truncated: false, truncatedReason: null,
    additions: 0, deletions: 1, slices: [],
    hunks: [{ header, oldStart: 1, oldLines: 1, newStart: 0, newLines: 0,
      lines: [{ kind: 'del', text: 'removed', oldLine: 1, newLine: null }] }],
  };
  expect(renderToStaticMarkup(<Hunks id="source" file={file} controls={null} />)).toContain(header);
});
