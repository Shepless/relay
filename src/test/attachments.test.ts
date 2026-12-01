import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { attach } from '../host/attachments';

suite('Attaching files to a message', () => {
  let dir: string;
  setup(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-attach-'))));
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a picture on disk is shown as a picture; a document, or a picture too large, is a file to read; a missing file is said', () => {
    fs.writeFileSync(path.join(dir, 'shot.png'), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(dir, 'brief.pdf'), 'pdf');
    fs.writeFileSync(path.join(dir, 'huge.jpg'), Buffer.alloc(6 * 1024 * 1024));
    const out = attach({ paths: [path.join(dir, 'shot.png'), path.join(dir, 'brief.pdf'), path.join(dir, 'huge.jpg'), path.join(dir, 'gone.txt')] }, path.join(dir, 'saved'));
    assert.deepStrictEqual(out.images, [{ mimeType: 'image/png', data: Buffer.from([1, 2, 3]).toString('base64'), name: 'shot.png' }]);
    assert.deepStrictEqual(out.files.map((file) => file.name), ['brief.pdf', 'huge.jpg']);
    assert.deepStrictEqual(out.skipped, ['gone.txt (not found)']);
  });

  test('a file dropped from outside VS Code is saved for the agent to read, under a safe name; a dropped picture stays a picture', () => {
    const out = attach({ data: [{ name: '../../notes?.md', data: Buffer.from('# hi').toString('base64') }, { name: 'pic.webp', data: 'AAAA' }] }, path.join(dir, 'saved'));
    assert.equal(out.files.length, 1);
    assert.equal(out.files[0].name, 'notes_.md');
    assert.ok(out.files[0].path.startsWith(path.join(dir, 'saved')));
    assert.equal(fs.readFileSync(out.files[0].path, 'utf8'), '# hi');
    assert.deepStrictEqual(out.images, [{ mimeType: 'image/webp', data: 'AAAA', name: 'pic.webp' }]);
  });

  test('a dropped folder (it arrives empty) is not attached as an empty file, and says why', () => {
    const out = attach({ data: [{ name: 'designs', data: '' }] }, path.join(dir, 'saved'));
    assert.deepStrictEqual([out.files, out.images, out.skipped], [[], [], ['designs (a folder, or empty)']]);
  });

  test('a folder or unreadable path passed in paths is skipped cleanly instead of throwing or attaching', () => {
    const sub = path.join(dir, 'folder');
    fs.mkdirSync(sub);
    const out = attach({ paths: [sub, 'bad\0path.png'] }, path.join(dir, 'saved'));
    assert.deepStrictEqual(out.files, []);
    assert.deepStrictEqual(out.images, []);
    assert.deepStrictEqual(out.skipped, ['folder (a folder, or not a file)', 'bad\0path.png (not found)']);
  });
});
