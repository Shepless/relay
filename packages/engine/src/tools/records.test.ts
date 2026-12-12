import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { assertSavedRecord, projectFileLocation, projectUploadsDir } from './records';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function dataDir() {
  const data = mkdtempSync(join(tmpdir(), 'relay-records-'));
  dirs.push(data);
  const recordsDir = join(data, 'records');
  for (const folder of [join(recordsDir, 'docs'), join(data, 'uploads'), join(data, 'outside')]) mkdirSync(folder, { recursive: true });
  return { data, recordsDir };
}

test('uploads resolve under the uploads folder beside records, every other kind under records, and a non-file path nowhere', () => {
  const { data, recordsDir } = dataDir();
  expect(projectUploadsDir(recordsDir)).toBe(join(data, 'uploads'));
  expect(projectFileLocation(recordsDir, 'uploads/a b.png')).toEqual({ root: join(data, 'uploads'), file: join(data, 'uploads', 'a b.png') });
  expect(projectFileLocation(recordsDir, 'docs/x.md')).toEqual({ root: recordsDir, file: join(recordsDir, 'docs', 'x.md') });
  expect(['uploads/../x', 'uploads/x.relay-media', 'notes/x.md'].map((path) => projectFileLocation(recordsDir, path))).toEqual([undefined, undefined, undefined]);
});

test('a saved doc or upload passes; a missing file, a folder and a link out of its root are refused', async () => {
  const { data, recordsDir } = dataDir();
  writeFileSync(join(recordsDir, 'docs', 'rules.md'), '# Rules');
  writeFileSync(join(data, 'uploads', 'brief.pdf'), 'pdf');
  writeFileSync(join(data, 'outside', 'secret.md'), 'secret');
  symlinkSync(join(data, 'outside', 'secret.md'), join(recordsDir, 'docs', 'link.md'));
  symlinkSync(join(data, 'outside', 'secret.md'), join(data, 'uploads', 'link.pdf'));
  mkdirSync(join(data, 'uploads', 'dir.d'));

  await expect(Promise.all([assertSavedRecord(recordsDir, 'docs/rules.md'), assertSavedRecord(recordsDir, 'uploads/brief.pdf')])).resolves.toBeDefined();
  for (const path of ['docs/none.md', 'uploads/none.pdf', 'uploads/dir.d', 'docs/link.md', 'uploads/link.pdf']) {
    await expect(assertSavedRecord(recordsDir, path)).rejects.toThrow(`no saved record at ${path}`);
  }
});
