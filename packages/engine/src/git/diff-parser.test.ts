import { expect, test } from 'vitest';
import { addedFile, BudgetSpender, listChanges, parseDiff, patchPage, textLines, textPage, wantsPatch, type DiffBudget } from './diff-parser';

// Verbatim `git diff --no-ext-diff --no-color -M --unified=3` output (and its `-z` numstat / name-status) of one commit that
// modifies, deletes, adds (also empty and non-ASCII), renames, edits without a trailing newline, and changes a binary file.
const NUMSTAT = '2\t1\ta.txt\0' + '0\t0\tempty.txt\0' + '0\t1\tgone.txt\0' + '-\t-\timg.bin\0' + '0\t0\t\0old.txt\0new.txt\0' + '2\t1\tnoeol.txt\0' + '1\t0\tsp ace.txt\0' + '1\t0\tuni.txt\0';
const NAME_STATUS = 'M\0a.txt\0A\0empty.txt\0D\0gone.txt\0M\0img.bin\0R100\0old.txt\0new.txt\0M\0noeol.txt\0M\0sp ace.txt\0A\0uni.txt\0';
const PATCH = `diff --git a/a.txt b/a.txt
index 4cb29ea..6addb9b 100644
--- a/a.txt
+++ b/a.txt
@@ -1,3 +1,4 @@
 one
-two
+TWO
 three
+four
diff --git a/empty.txt b/empty.txt
new file mode 100644
index 0000000..e69de29
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
index 2fa992c..0000000
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-keep
diff --git a/img.bin b/img.bin
index 88768ef..f68ed80 100644
Binary files a/img.bin and b/img.bin differ
diff --git a/old.txt b/new.txt
similarity index 100%
rename from old.txt
rename to new.txt
diff --git a/noeol.txt b/noeol.txt
index f8be7bb..e64015c 100644
--- a/noeol.txt
+++ b/noeol.txt
@@ -1,2 +1,3 @@
 line1
-line2
\\ No newline at end of file
+line2
+line3
\\ No newline at end of file
diff --git a/sp ace.txt b/sp ace.txt
index a470291..442f4e2 100644
--- a/sp ace.txt\t
+++ b/sp ace.txt\t
@@ -2,3 +2,4 @@ x
 y
 z
 w
+v
diff --git a/uni.txt b/uni.txt
new file mode 100644
index 0000000..5fb50d3
--- /dev/null
+++ b/uni.txt
@@ -0,0 +1 @@
+héllo
`;
const ROOMY: DiffBudget = { maxFileBytes: 10_000, maxFileLines: 100, maxTotalBytes: 100_000 };
const parsed = (budget: DiffBudget) => {
  const { changes, additions, deletions } = listChanges({ numstat: NUMSTAT, nameStatus: NAME_STATUS });
  return { files: parseDiff(changes, PATCH, new BudgetSpender(budget)), additions, deletions, total: changes.length };
};

test('every kind of change keeps its status, paths, counts and numbered lines, the totals counting every file', () => {
  const { files, additions, deletions, total } = parsed(ROOMY);
  expect({ additions, deletions, total }).toEqual({ additions: 6, deletions: 3, total: 8 });
  expect(files.map(({ path, oldPath, status, binary, additions: a, deletions: d }) => [path, oldPath, status, binary, a, d])).toEqual([
    ['a.txt', null, 'modified', false, 2, 1], ['empty.txt', null, 'added', false, 0, 0], ['gone.txt', null, 'deleted', false, 0, 1], ['img.bin', null, 'modified', true, 0, 0],
    ['new.txt', 'old.txt', 'renamed', false, 0, 0], ['noeol.txt', null, 'modified', false, 2, 1], ['sp ace.txt', null, 'modified', false, 1, 0], ['uni.txt', null, 'added', false, 1, 0],
  ]);
  const byPath = Object.fromEntries(files.map((file) => [file.path, file]));
  expect(byPath['a.txt']?.hunks).toEqual([{
    header: '@@ -1,3 +1,4 @@', oldStart: 1, oldLines: 3, newStart: 1, newLines: 4,
    lines: [
      { kind: 'context', oldLine: 1, newLine: 1, text: 'one' }, { kind: 'del', oldLine: 2, newLine: null, text: 'two' }, { kind: 'add', oldLine: null, newLine: 2, text: 'TWO' },
      { kind: 'context', oldLine: 3, newLine: 3, text: 'three' }, { kind: 'add', oldLine: null, newLine: 4, text: 'four' },
    ],
  }]);
  // `\ No newline` markers are not lines; the next line's number is unaffected
  expect(byPath['noeol.txt']?.hunks[0]?.lines.map((line) => `${line.kind}:${line.oldLine}:${line.newLine}:${line.text}`)).toEqual(['context:1:1:line1', 'del:2:null:line2', 'add:null:2:line2', 'add:null:3:line3']);
  expect(byPath['sp ace.txt']?.hunks[0]).toMatchObject({ header: '@@ -2,3 +2,4 @@ x', oldStart: 2 });
  expect(byPath['uni.txt']?.hunks[0]?.lines).toEqual([{ kind: 'add', oldLine: null, newLine: 1, text: 'héllo' }]);
  expect([byPath['img.bin'], byPath['empty.txt'], byPath['new.txt']].map((file) => file?.hunks)).toEqual([[], [], []]);
});

test('a file over the line or byte budget, and any file past the total budget, keeps its counts but loses its hunks', () => {
  const { files } = parsed({ maxFileBytes: 500, maxFileLines: 8, maxTotalBytes: 150 });
  expect(files.map((file) => [file.path, file.truncated, file.truncatedReason, file.hunks.length])).toEqual([
    ['a.txt', true, 'file_too_large', 0], ['empty.txt', false, null, 0], ['gone.txt', false, null, 1], ['img.bin', false, null, 0], ['new.txt', false, null, 0],
    ['noeol.txt', true, 'file_too_large', 0], ['sp ace.txt', true, 'file_too_large', 0], ['uni.txt', true, 'diff_budget_exceeded', 0],
  ]);
  expect(files[0]).toMatchObject({ additions: 2, deletions: 1 });
});

const textOf = (content: string, startLine = 1, maxLines = 100) =>
  textPage([Buffer.from(content)], startLine, { maxLines, maxBytes: 1000 });

test('a file read as text is shown wholly added, kept whole among many only when it fits, and paged when read alone', async () => {
  const spender = new BudgetSpender(ROOMY);
  expect(addedFile('n.txt', await textOf('a\nb\n'), 1, spender)).toMatchObject({
    status: 'added', additions: 2, truncated: false,
    hunks: [{ header: '@@ -0,0 +1,2 @@', newLines: 2, lines: [{ kind: 'add', newLine: 1, text: 'a' }, { kind: 'add', newLine: 2, text: 'b' }] }],
  });
  expect(addedFile('one.txt', await textOf('x'), 1, spender).hunks[0]?.header).toBe('@@ -0,0 +1 @@');
  expect(addedFile('e.txt', await textOf(''), 1, spender)).toMatchObject({ additions: 0, hunks: [] });
  expect(addedFile('b.bin', await textOf('a\0b'), 1, spender)).toMatchObject({ binary: true, hunks: [] });
  expect(addedFile('big.txt', await textOf('a\nb\n', 1, 1), 1, spender)).toMatchObject({ additions: 2, truncated: true, truncatedReason: 'file_too_large', hunks: [] });
  expect(addedFile('big.txt', await textOf('a\nb\nc', 2, 1), 2, null)).toMatchObject({ additions: 3, truncated: false, nextLine: 3, hunks: [{ lines: [{ newLine: 2, text: 'b' }] }] });
});

test('lines split across chunks are joined, and a final newline starts no line', async () => {
  const lines: string[] = [];
  const bytes = Buffer.from('h\u00e9llo\n\nlast\n');
  for await (const line of textLines([bytes.subarray(0, 2), bytes.subarray(2, 8), bytes.subarray(8)])) lines.push(line);
  expect(lines).toEqual(['h\u00e9llo', '', 'last']);
});

test('a patch is paged by diff line across its hunks, and a page always takes at least one line', () => {
  const page = (startLine: number, maxLines: number, maxBytes = 1000) => {
    const collector = patchPage('a.txt', startLine, { maxLines, maxBytes });
    for (const line of PATCH.split('\n')) if (!collector.push(line)) break;
    const { hunks, nextLine } = collector.result();
    return { lines: hunks.flatMap((hunk) => hunk.lines), nextLine };
  };
  const all = parsed(ROOMY).files[0]!.hunks.flatMap((hunk) => hunk.lines);
  expect(page(1, 100)).toEqual({ lines: all, nextLine: undefined });
  expect(page(1, 2)).toEqual({ lines: all.slice(0, 2), nextLine: 3 });
  expect(page(3, 100)).toEqual({ lines: all.slice(2), nextLine: undefined });
  expect(page(2, 100, 1)).toEqual({ lines: all.slice(1, 2), nextLine: 3 });
});

// Verbatim: a file turned into a symlink (`T`: one name-status entry, two patch blocks) beside a modified file, then a path git
// C-quotes, all with `-c core.quotePath=false --src-prefix=a/ --dst-prefix=b/`.
const TYPECHANGE = {
  numstat: '1\t1\tlink\0' + '1\t0\tz.txt\0' + '1\t0\tta\tb"x.txt\0',
  nameStatus: 'T\0link\0' + 'M\0z.txt\0' + 'A\0ta\tb"x.txt\0',
};
const TYPECHANGE_PATCH = `diff --git a/link b/link
deleted file mode 100644
index 587be6b..0000000
--- a/link
+++ /dev/null
@@ -1 +0,0 @@
-x
diff --git a/link b/link
new file mode 120000
index 0000000..7c89efe
--- /dev/null
+++ b/link
@@ -0,0 +1 @@
+z.txt
\\ No newline at end of file
diff --git a/z.txt b/z.txt
index 975fbec..bee5e06 100644
--- a/z.txt
+++ b/z.txt
@@ -1 +1,2 @@
 y
+w
diff --git "a/ta\\tb\\"x.txt" "b/ta\\tb\\"x.txt"
new file mode 100644
index 0000000..bca70f3
--- /dev/null
+++ "b/ta\\tb\\"x.txt"
@@ -0,0 +1 @@
+q
`;

test('patch blocks are matched to files by path: a typechange gets both its blocks, a quoted path its own, and a file left out of the patch none of another', () => {
  const { changes } = listChanges(TYPECHANGE);
  const files = parseDiff(changes, TYPECHANGE_PATCH, new BudgetSpender(ROOMY));
  expect(files.map((file) => [file.path, file.status, file.hunks.map((hunk) => hunk.lines.map((line) => `${line.kind}:${line.text}`))])).toEqual([
    ['link', 'modified', [['del:x'], ['add:z.txt']]], ['z.txt', 'modified', [['context:y', 'add:w']]], ['ta\tb"x.txt', 'added', [['add:q']]],
  ]);
  // Patched without `link` (as when it was left out, or vanished between commands): the others keep their own hunks.
  const withoutLink = parseDiff(changes, TYPECHANGE_PATCH.slice(TYPECHANGE_PATCH.indexOf('diff --git a/z.txt')), new BudgetSpender(ROOMY));
  expect(withoutLink.map((file) => file.hunks.length)).toEqual([0, 1, 1]);
});

test('only text files with lines that fit the line bound are worth a patch; a copy names no old path', () => {
  const { changes } = listChanges({ numstat: '3\t0\ta\0-\t-\tb.bin\0' + '0\t0\tc\0' + '1\t0\t\0src\0dup\0', nameStatus: 'M\0a\0M\0b.bin\0A\0c\0C075\0src\0dup\0' });
  expect(changes.map((change) => [change.path, change.oldPath, wantsPatch(change, 2)])).toEqual([['a', null, false], ['b.bin', null, false], ['c', null, false], ['dup', null, true]]);
  expect(changes.filter((change) => wantsPatch(change, 3)).map((change) => change.path)).toEqual(['a', 'dup']);
});
