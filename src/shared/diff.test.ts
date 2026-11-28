import * as assert from 'node:assert';
import { BIG_FILE_LINES, parsePatch } from './diff';

suite("A change is read from git's own diff", () => {
  test('a changed file: its hunks, each line numbered before and after, and its counts', () => {
    const [file] = parsePatch(['diff --git a/src/app.ts b/src/app.ts', 'index 1111111..2222222 100644', '--- a/src/app.ts', '+++ b/src/app.ts', '@@ -3,3 +3,4 @@ export function start() {', ' const a = 1;', '-const b = 2;', '+const b = 3;', '+const c = 4;', ' return a;', ''].join('\n'));
    assert.deepEqual({ ...file, hunks: undefined }, { path: 'src/app.ts', from: null, status: 'changed', added: 2, removed: 1, binary: false, big: false, who: null, why: null, hunks: undefined });
    assert.equal(file.hunks[0].header, 'export function start() {');
    assert.deepEqual(file.hunks[0].lines, [
      { kind: ' ', old: 3, new: 3, text: 'const a = 1;' },
      { kind: '-', old: 4, new: null, text: 'const b = 2;' },
      { kind: '+', old: null, new: 4, text: 'const b = 3;' },
      { kind: '+', old: null, new: 5, text: 'const c = 4;' },
      { kind: ' ', old: 5, new: 6, text: 'return a;' },
    ]);
  });

  test('added, removed, moved and binary files, and a path with spaces', () => {
    const files = parsePatch(
      [
        'diff --git a/new file.md b/new file.md',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/new file.md',
        '@@ -0,0 +1 @@',
        '+hello',
        '\\ No newline at end of file',
        'diff --git a/old.txt b/old.txt',
        'deleted file mode 100644',
        '--- a/old.txt',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-bye',
        'diff --git a/a/x.ts b/b/x.ts',
        'similarity index 90%',
        'rename from a/x.ts',
        'rename to b/x.ts',
        'diff --git a/logo.png b/logo.png',
        'Binary files a/logo.png and b/logo.png differ',
      ].join('\n'),
    );
    assert.deepEqual(
      files.map((file) => [file.path, file.status, file.from, file.added, file.removed, file.binary]),
      [
        ['new file.md', 'added', null, 1, 0, false],
        ['old.txt', 'removed', null, 0, 1, false],
        ['b/x.ts', 'moved', 'a/x.ts', 0, 0, false],
        ['logo.png', 'changed', null, 0, 0, true],
      ],
    );
  });

  test('a file too long to show line by line keeps its numbers only', () => {
    const many = Array.from({ length: BIG_FILE_LINES + 1 }, (_, i) => `+line ${i}`);
    const [file] = parsePatch(['diff --git a/package-lock.json b/package-lock.json', '--- a/package-lock.json', '+++ b/package-lock.json', `@@ -1,0 +1,${many.length} @@`, ...many].join('\n'));
    assert.equal(file.big, true);
    assert.equal(file.added, BIG_FILE_LINES + 1);
    assert.deepEqual(file.hunks, []);
  });
});
