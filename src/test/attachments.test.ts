import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';

import { promptWithAttachments, resolvePromptAttachments } from '../chat/Attachments';
import { asBinaryReference } from '../chat/proposed';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

/** A prompt reference as VS Code hands it over. */
const ref = (id: string, value: unknown, range?: [number, number]) => ({ id, value, range }) as vscode.ChatPromptReference;
/** A pasted blob, shaped like `ChatReferenceBinaryData`. */
const pasted = (mimeType: string, bytes: Uint8Array, reference?: vscode.Uri) => ({ mimeType, data: () => Promise.resolve(bytes), reference });

suite('Attachments', () => {
  let dir: string;
  let tempDir: string;

  setup(() => {
    dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-attach-test-'));
    tempDir = nodePath.join(dir, 'pasted');
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('asBinaryReference: duck-typed, anything else is not one', async () => {
    const uri = vscode.Uri.file('/tmp/a.png');
    const bin = asBinaryReference(pasted('image/png', PNG, uri));
    assert.ok(bin);
    assert.strictEqual(bin.mimeType, 'image/png');
    assert.strictEqual(bin.uri?.toString(), uri.toString());
    assert.strictEqual((await bin.data()).byteLength, PNG.length);
    assert.strictEqual(asBinaryReference({ mimeType: 'image/png' }), undefined);
    assert.strictEqual(asBinaryReference('text'), undefined);
    assert.strictEqual(asBinaryReference(undefined), undefined);
    assert.strictEqual(asBinaryReference(uri), undefined);
  });

  test('a pasted PNG: an image block, and a copy on disk only its owner can read', async () => {
    const out = await resolvePromptAttachments([ref('vscode.image', pasted('image/png', PNG))], { tempDir });
    assert.strictEqual(out.blocks.length, 1);
    const block = out.blocks[0];
    assert.strictEqual(block.type, 'image');
    if (block.type !== 'image') { return; }
    assert.strictEqual(block.mimeType, 'image/png');
    assert.deepStrictEqual(Buffer.from(block.data, 'base64'), PNG);
    assert.strictEqual(out.savedTempFiles.length, 1);
    const saved = out.savedTempFiles[0];
    assert.ok(nodePath.basename(saved).startsWith('paste-') && saved.endsWith('.png'), saved);
    assert.deepStrictEqual(fs.readFileSync(saved), PNG);
    assert.strictEqual(fs.statSync(saved).mode & 0o777, 0o600);
    assert.strictEqual(block.uri, vscode.Uri.file(saved).toString());
    assert.ok(out.textNote.includes(`- image: ${saved} (image/png)`), out.textNote);
    // (the note names paths only: never the bytes)
    assert.ok(!out.textNote.includes(PNG.toString('base64')));
  });

  test('a pasted image from a file on disk is not copied', async () => {
    const file = nodePath.join(dir, 'shot.png');
    fs.writeFileSync(file, PNG);
    const out = await resolvePromptAttachments([ref('vscode.image', pasted('image/png', PNG, vscode.Uri.file(file)))], { tempDir });
    assert.strictEqual(out.savedTempFiles.length, 0);
    assert.ok(out.textNote.includes(`- image: ${file}`));
  });

  test('an oversized image is left out with a line in the note, not an error', async () => {
    const out = await resolvePromptAttachments([ref('vscode.image', pasted('image/png', new Uint8Array(2048)))], { tempDir, maxImageBytes: 1024 });
    assert.strictEqual(out.blocks.length, 0);
    assert.strictEqual(out.savedTempFiles.length, 0);
    assert.ok(/not attached, .* over the .* limit/.test(out.textNote), out.textNote);
  });

  test('pasted text and binary data: a text resource, or a blob saved to disk', async () => {
    const out = await resolvePromptAttachments([
      ref('notes', pasted('text/plain', Buffer.from('hello there'))),
      ref('doc', pasted('application/pdf', Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]))),
    ], { tempDir });
    const [text, blob] = out.blocks;
    assert.ok(text.type === 'resource' && 'text' in text.resource && text.resource.text === 'hello there');
    assert.ok(blob.type === 'resource' && 'blob' in blob.resource && blob.resource.mimeType === 'application/pdf');
    assert.strictEqual(out.savedTempFiles.length, 1);
    assert.ok(out.savedTempFiles[0].endsWith('.pdf'));
  });

  test('file Uris: a .png as an image, a .ts as text, a folder by name, a big file as a link', async () => {
    const png = nodePath.join(dir, 'a.png');
    const ts = nodePath.join(dir, 'b.ts');
    const big = nodePath.join(dir, 'big.log');
    fs.writeFileSync(png, PNG);
    fs.writeFileSync(ts, 'export const x = 1;\n');
    fs.writeFileSync(big, 'x'.repeat(4096));
    const out = await resolvePromptAttachments([
      ref('vscode.file', vscode.Uri.file(png)),
      ref('vscode.file', vscode.Uri.file(ts)),
      ref('vscode.folder', vscode.Uri.file(dir)),
      ref('vscode.file', vscode.Uri.file(big)),
    ], { tempDir, maxTextBytes: 1024 });
    assert.deepStrictEqual(out.blocks.map(b => b.type), ['image', 'resource', 'resource_link']);
    const [image, text, link] = out.blocks;
    assert.ok(image.type === 'image' && image.mimeType === 'image/png' && Buffer.from(image.data, 'base64').equals(PNG));
    assert.ok(text.type === 'resource' && 'text' in text.resource && text.resource.text === 'export const x = 1;\n' && text.resource.uri === vscode.Uri.file(ts).toString());
    assert.ok(link.type === 'resource_link' && link.name === 'big.log' && link.size === 4096);
    assert.ok(out.textNote.includes(`- folder: ${dir}`));
    assert.ok(out.textNote.includes(`- file: ${big} (4096 bytes)`));
    assert.strictEqual(out.savedTempFiles.length, 0, 'files on disk are not copied');
  });

  test('a Location: only the selected lines, with the range in the uri', async () => {
    const file = nodePath.join(dir, 'c.py');
    fs.writeFileSync(file, 'one\ntwo\nthree\nfour\n');
    const uri = vscode.Uri.file(file);
    const out = await resolvePromptAttachments([ref('vscode.selection', new vscode.Location(uri, new vscode.Range(1, 0, 2, 5)))], { tempDir });
    const [block] = out.blocks;
    assert.ok(block.type === 'resource' && 'text' in block.resource);
    assert.strictEqual(block.resource.text, 'two\nthree');
    assert.strictEqual(block.resource.uri, `${uri.toString()}#L2-L3`);
    assert.ok(out.textNote.includes(`- selection: ${file}#L2-L3`));
  });

  test('text a variable stands for, and Relay\'s own #pack references are skipped', async () => {
    const out = await resolvePromptAttachments([
      ref('relay.knowledge:chat-surface', 'chat-surface'),
      ref('vscode.terminalSelection', '$ npm test\n1 failing'),
    ], { tempDir });
    assert.strictEqual(out.blocks.length, 1);
    const [block] = out.blocks;
    assert.ok(block.type === 'resource' && 'text' in block.resource && block.resource.text === '$ npm test\n1 failing');
    assert.strictEqual(block.resource.uri, 'attachment:vscode.terminalSelection');
    assert.ok(!out.textNote.includes('chat-surface'));
  });

  test('no references: nothing to send, the prompt unchanged', async () => {
    const out = await resolvePromptAttachments(undefined, { tempDir });
    assert.deepStrictEqual(out, { blocks: [], textNote: '', savedTempFiles: [] });
    assert.deepStrictEqual(promptWithAttachments('hi', { blocks: [], note: '' }, undefined), { text: 'hi', blocks: [] });
    assert.ok(!fs.existsSync(tempDir), 'the temp folder is made only when needed');
  });

  test('runner capabilities: images and embedded text only where taken, text inlined otherwise', () => {
    const attachments = {
      blocks: [
        { type: 'image' as const, mimeType: 'image/png', data: PNG.toString('base64') },
        { type: 'resource' as const, resource: { uri: 'file:///w/b.ts#L1-L1', mimeType: 'text/plain', text: 'const y = 2;' } },
        { type: 'resource_link' as const, uri: 'file:///w/big.log', name: 'big.log' },
      ],
      note: '- image: /tmp/paste-1.png (image/png)\n- selection: /w/b.ts#L1-L1',
    };
    const full = promptWithAttachments('look', attachments, { image: true, embeddedContext: true });
    assert.deepStrictEqual(full.blocks.map(b => b.type), ['image', 'resource', 'resource_link']);
    assert.ok(full.text.startsWith('look\n\n<attachments>\n- image: /tmp/paste-1.png'));
    assert.ok(!full.text.includes('<attached-context'));

    const unsaid = promptWithAttachments('look', attachments, undefined);
    assert.strictEqual(unsaid.blocks.length, 3, 'a runner that declares nothing gets everything');

    const plain = promptWithAttachments('look', attachments, { image: false, embeddedContext: false });
    assert.deepStrictEqual(plain.blocks.map(b => b.type), ['resource_link']);
    assert.ok(plain.text.includes('<attachments>\n- image: /tmp/paste-1.png'), 'the note still names the saved image');
    assert.ok(plain.text.includes('<attached-context uri="file:///w/b.ts#L1-L1">\nconst y = 2;\n</attached-context>'), plain.text);
    assert.ok(!plain.text.includes(PNG.toString('base64')), 'image bytes never go into the text');
  });
});
