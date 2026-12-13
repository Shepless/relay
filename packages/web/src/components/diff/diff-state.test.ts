import { expect, test } from 'vitest';
import { extend, formatDrafts, lineAnchor, lineLabel, type Anchor, type Draft } from './diff-state';

const anchor: Anchor = { path: 'src/a.ts', side: 'new', from: 84, to: 84 };
const draft = (over: Partial<Draft>): Draft => ({ ...anchor, id: 'd', text: 'Fix it', ...over });

test('a row anchors to the numbering it has: removed lines to the old side, the rest to the new', () => {
  expect(lineAnchor({ kind: 'del', oldLine: 7, newLine: null, text: '' })).toEqual({ side: 'old', n: 7 });
  expect(lineAnchor({ kind: 'context', oldLine: 7, newLine: 9, text: '' })).toEqual({ side: 'new', n: 9 });
  expect(lineAnchor({ kind: 'add', oldLine: null, newLine: null, text: '' })).toBeNull();
});

test('a range widens on the same file and side only, and is labelled L84–85', () => {
  const widened = extend(anchor, 'src/a.ts', 'new', 85);
  expect(lineLabel(widened)).toBe('L84–85');
  expect(extend(widened, 'src/a.ts', 'new', 80)).toMatchObject({ from: 80, to: 85 });
  expect(extend(anchor, 'src/b.ts', 'new', 90)).toBe(anchor);
  expect(extend(anchor, 'src/a.ts', 'old', 90)).toBe(anchor);
  expect(lineLabel({ ...anchor, side: 'old' })).toBe('L84 (removed)');
});

test('the drafts become one note grouped by file', () => {
  expect(formatDrafts([draft({ id: '1' }), draft({ id: '2', path: 'src/b.ts', text: ' Rename ', from: 3, to: 5 }), draft({ id: '3', from: 90, to: 90, text: 'Again' })])).toBe(
    ['Review comments on the diff:', '', 'src/a.ts', '- L84: Fix it', '- L90: Again', '', 'src/b.ts', '- L3–5: Rename'].join('\n'),
  );
});
