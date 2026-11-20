import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, kindOf } from '../host/viewer';

suite('The Relay Viewer', () => {
  let dir: string;
  setup(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-viewer-'))));
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('every kind of file is shown as what it is', () => {
    assert.deepStrictEqual(
      ['a.md', 'index.html', 'shot.PNG', 'logo.svg', 'r.pdf', 'd.csv', 'd.tsv', 'p.json', 'clip.mp4', 'v.mp3', 'a.ts', 'Dockerfile', 'notes.txt', 'archive.zip'].map(kindOf),
      ['markdown', 'html', 'image', 'image', 'pdf', 'csv', 'csv', 'json', 'video', 'audio', 'text', 'text', 'text', 'other'],
    );
  });

  test('text is read with its language; a file of unknown kind is text when it is text, and described when it is not; a large one is cut', () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'notes.weird'), 'just words\n');
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([1, 0, 2, 0]));
    fs.writeFileSync(path.join(dir, 'big.log'), 'x'.repeat(2 * 1024 * 1024 + 10));
    const code = describe(path.join(dir, 'a.ts'), { where: 'In a copy', changed: true });
    assert.deepStrictEqual([code.kind, code.text, code.language, code.where, code.changed], ['text', 'export const a = 1;\n', 'typescript', 'In a copy', true]);
    assert.deepStrictEqual([describe(path.join(dir, 'notes.weird')).kind, describe(path.join(dir, 'blob.bin')).kind, describe(path.join(dir, 'blob.bin')).text], ['text', 'other', null]);
    const big = describe(path.join(dir, 'big.log'));
    assert.deepStrictEqual([big.cut, big.text?.length], [true, 2 * 1024 * 1024]);
  });

  test('a file that is not there says so, with where it was looked for', () => {
    const missing = describe(path.join(dir, 'gone.md'), { looked: ['/work/app', '/work/app-copy'] });
    assert.deepStrictEqual([missing.kind, missing.name, missing.looked], ['missing', 'gone.md', ['/work/app', '/work/app-copy']]);
  });
});
