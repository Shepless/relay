import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import { contentOf, isBinary, isTestFile, limitOf, lineCount, oversized, rulesOf, sizeBrief, sizeRules, skipped, SIZES_FILE } from './fileSizes';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const lines = (n: number) => 'x\n'.repeat(n);

suite('File sizes: the pure rules', () => {
  let dir: string;
  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sizes-'));
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, text: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const change = (file: string, status: FileChange['status'], added: number | null, removed: number | null = 0): FileChange => ({ path: file, status, added, removed });

  test('a new file over 400 lines, or a test file over 700, fails with its name and the limit; at the limit it passes', () => {
    put('src/big.ts', lines(401));
    put('src/ok.ts', lines(400));
    put('src/big.test.ts', lines(701));
    put('src/fine.test.ts', lines(700));
    const said = oversized({ cwd: dir, rules: sizeRules(undefined, undefined), files: [change('src/big.ts', 'added', 401), change('src/ok.ts', 'added', 400), change('src/big.test.ts', 'added', 701), change('src/fine.test.ts', 'added', 700)] });
    assert.deepEqual(said, ['file size: src/big.ts has 401 lines (limit 400): split it', 'file size: src/big.test.ts has 701 lines (limit 700): split it']);
  });

  test('a file that crosses the limit fails as a new one would; a listed file may shrink with no edit to the list, and may not grow', () => {
    put('a.ts', lines(420));
    assert.deepEqual(oversized({ cwd: dir, rules: sizeRules(undefined, undefined), files: [change('a.ts', 'modified', 30, 5)] }), ['file size: a.ts has 420 lines (limit 400): split it']);
    const listed = sizeRules(undefined, JSON.stringify({ over: { 'a.ts': 450 } }));
    assert.deepEqual(oversized({ cwd: dir, rules: listed, files: [change('a.ts', 'modified', 2, 32)] }), [], 'shrunk from 450 to 420');
    assert.deepEqual(oversized({ cwd: dir, rules: listed, files: [change('a.ts', 'modified', 10, 10)] }), [], 'the same size');
    assert.deepEqual(oversized({ cwd: dir, rules: listed, files: [change('a.ts', 'modified', 15, 5)] }), ['file size: a.ts has 420 lines (limit 400) and was already over the limit at 410: it may only shrink, so split it']);
  });

  test('a file already over the limit that is not listed, or listed below its size, is reported with the line to add', () => {
    put('a.ts', lines(420));
    const add = 'file size: a.ts has 420 lines (limit 400) and was already over the limit, but .relay-sizes.json does not list it at that size: add "a.ts": 420 to its "over" list';
    assert.deepEqual(oversized({ cwd: dir, rules: sizeRules(undefined, undefined), files: [change('a.ts', 'modified', 1, 1)] }), [add]);
    assert.deepEqual(oversized({ cwd: dir, rules: sizeRules(undefined, JSON.stringify({ over: { 'a.ts': 410 } })), files: [change('a.ts', 'modified', 1, 1)] }), [add]);
  });

  test('a test file is one whose name or folder says test or spec', () => {
    for (const file of ['src/a.test.ts', 'src/a.spec.js', 'tests/helpers.py', 'test/x.go', 'pkg/foo_test.go', 'app/__tests__/b.tsx', 'spec/models/user_spec.rb', 'src/testing/harness.ts', 'Test-Utils/x.cs']) {
      assert.equal(isTestFile(file), true, file);
      assert.equal(limitOf(file), 700, file);
    }
    for (const file of ['src/contest.ts', 'src/latest.py', 'src/inspector.ts', 'src/protest/x.ts', 'README.md']) {
      assert.equal(isTestFile(file), false, file);
      assert.equal(limitOf(file), 400, file);
    }
  });

  test('generated, vendored, lock, binary and data files are skipped by default; the project adds its own skips', () => {
    const rules = sizeRules(JSON.stringify({ skip: ['webview/**'] }), undefined);
    for (const file of ['node_modules/x/index.js', 'a/vendor/b.go', 'third_party/c.c', 'dist/main.js', 'pkg/build/x.js', 'out/a.js', 'target/x.rs', 'src/generated/api.ts', 'src/api.generated.ts', 'x.gen.go', 'app.min.js', 'app.js.map', '__snapshots__/a.snap', 'yarn.lock', 'Cargo.lock', 'package-lock.json', 'pnpm-lock.yaml', 'go.sum', 'data.json', 'log.jsonl', 'a.csv', 'b.tsv', 'icon.svg', 'webview/App.tsx']) {
      assert.equal(skipped(file, rules), true, file);
    }
    for (const file of ['src/a.ts', 'build.gradle', 'webviewer/a.ts']) {
      assert.equal(skipped(file, rules), false, file);
    }
    put('blob.bin', Buffer.concat([Buffer.from(lines(500)), Buffer.from([0])]));
    put('pic.dat', lines(500));
    assert.equal(isBinary(contentOf(dir, 'blob.bin') as Buffer), true);
    assert.deepEqual(oversized({ cwd: dir, rules, files: [change('blob.bin', 'added', 500), change('pic.dat', 'added', null, null), change('gone.ts', 'deleted', 0, 900)] }), [], 'binary by a NUL byte or by a diff with no line counts; a deleted file is not judged');
  });

  test('skip is read from the project folder and over from the copy, so a builder cannot loosen the skips; no file gives the defaults', () => {
    const project = path.join(dir, 'project');
    const copy = path.join(dir, 'copy');
    fs.mkdirSync(project);
    fs.mkdirSync(copy);
    fs.writeFileSync(path.join(project, SIZES_FILE), JSON.stringify({ skip: ['docs/**'], over: { 'old.ts': 999 } }));
    fs.writeFileSync(path.join(copy, SIZES_FILE), JSON.stringify({ skip: ['**'], over: { 'a.ts': 500 } }));
    const rules = rulesOf(project, copy);
    assert.equal(skipped('docs/x.md', rules), true);
    assert.equal(skipped('src/a.ts', rules), false, 'the copy\'s skip is not read');
    assert.deepEqual(rules.over, { 'a.ts': 500 });
    const none = rulesOf(path.join(dir, 'nowhere'), path.join(dir, 'nowhere'));
    assert.deepEqual(none.over, {});
    assert.equal(skipped('src/a.ts', none), false);
    assert.deepEqual(sizeRules('not json', '[1]').over, {});
  });

  test('lines are counted as newline characters, as wc -l does; the brief states the limits in one sentence', () => {
    assert.equal(lineCount(Buffer.from('a\nb\nc')), 2);
    assert.equal(lineCount(Buffer.from('')), 0);
    assert.equal(sizeBrief({ over: {} }), 'Keep every file you leave at 400 lines or fewer (700 for a test file), or Relay sends it back like a failed test.');
    assert.match(sizeBrief({ over: { 'a.ts': 500 } }), /a file already over the limit \(listed in \.relay-sizes\.json\) may only shrink\.$/);
  });
});

suite('File sizes: Relay\'s own list', () => {
  test('checks the screens, skips the docs, the codicons and the single-file scripts, and lists every other tracked file over its limit at or above its size', () => {
    const rules = rulesOf(ROOT, ROOT);
    assert.ok(!rules.skip.includes('webview/**'), 'the screens are checked like any other code');
    for (const glob of ['docs/**', 'resources/codicons/**', 'scripts/install-server.sh', 'scripts/server/app-updater.mjs', 'scripts/server/host-terminal-proxy.py', 'scripts/live-core.mjs']) {
      assert.ok(rules.skip.includes(glob), glob);
    }
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
    const missing: string[] = [];
    for (const file of tracked) {
      const content = skipped(file, rules) ? undefined : contentOf(ROOT, file);
      if (!content || isBinary(content)) {
        continue;
      }
      const now = lineCount(content);
      if (now > limitOf(file) && !((rules.over[file] ?? 0) >= now)) {
        missing.push(`"${file}": ${now}`);
      }
    }
    assert.deepEqual(missing, [], `add these to ${SIZES_FILE}'s "over" list`);
  });

  test('every listed file is over its limit at exactly its listed size, so the list says what is true', () => {
    const rules = rulesOf(ROOT, ROOT);
    const wrong: string[] = [];
    for (const [file, listed] of Object.entries(rules.over)) {
      const content = contentOf(ROOT, file);
      const now = content ? lineCount(content) : undefined;
      if (now === undefined || now <= limitOf(file) || now !== listed) {
        wrong.push(`"${file}": listed ${listed}, has ${now ?? 'no file'}`);
      }
    }
    assert.deepEqual(wrong, [], `correct or remove these in ${SIZES_FILE}'s "over" list`);
  });
});
