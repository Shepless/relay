import { expect, test } from 'vitest';
import { isImageRecordPath, isRecordPath, RECORD_FOLDER_KIND, RECORD_FOLDERS, recordKindOf, recordUrlOf } from './index';

test('a record path names one visible file directly inside its kind\'s folder, with that kind\'s extension', () => {
  expect(['designs/m60-v2.html', 'reports/audit notes.md', 'qa/home-mobile.png', 'qa/annotate-8.jpg', 'designs/a..b.html', 'docs/house-rules.md', 'uploads/Photo 1.JPG', 'uploads/data'].map(recordKindOf))
    .toEqual(['design', 'report', 'screenshot', 'screenshot', 'design', 'doc', 'upload', 'upload']);

  const refused = [
    '../designs/x.html', 'designs/../x.html', 'designs/..', '/designs/x.html', // climbing out or absolute
    'designs/sub/x.html', 'qa/a/b.png', // nested folders
    'designs/.x.html', 'reports/.md', // hidden files
    'designs\\x.html', 'reports/a\\b.md', // backslashes
    'designs/x.md', 'reports/x.html', 'qa/x.svg', 'qa/x.jpeg', 'designs/x.HTML', 'designs/x.html ', // wrong extensions
    'docs/x.html', 'docs/.md', 'uploads/.env', 'uploads/a/b.png', 'uploads/chat.png.relay-media', 'uploads/', '.relay-media/x', // docs and uploads
    'notes/x.md', 'designs/', 'designs/x\n.html', `designs/${'a'.repeat(201)}.html`, '',
  ];
  expect(refused.filter(isRecordPath)).toEqual([]);
});

test('a record URL encodes the project and each path segment, and every folder maps to the kind its files have', () => {
  expect(recordUrlOf('p a', 'reports/audit notes.md')).toBe('/api/file/p%20a@records/reports/audit%20notes.md');
  expect(recordUrlOf('p-a', 'qa')).toBe('/api/file/p-a@records/qa');
  expect(RECORD_FOLDERS.map((folder) => recordKindOf(`${folder}/x.${{ docs: 'md', reports: 'md', designs: 'html', qa: 'png', uploads: 'txt' }[folder]}`))).toEqual(RECORD_FOLDERS.map((folder) => RECORD_FOLDER_KIND[folder]));
});

test('uploads stay in the project\'s uploads folder, so their URL names it, not records', () => {
  expect(recordUrlOf('p a', 'uploads/Photo 1.png')).toBe('/api/file/p%20a@uploads/Photo%201.png');
  expect(recordUrlOf('p-a', 'uploads')).toBe('/api/file/p-a@uploads');
  expect(recordUrlOf('p-a', 'docs/rules.md')).toBe('/api/file/p-a@records/docs/rules.md');
});

test('only screenshots and uploads with a browser image extension are image records', () => {
  expect(['qa/a.png', 'qa/a.jpg', 'uploads/a.JPEG', 'uploads/a.webp', 'uploads/a.pdf', 'uploads/a.svg', 'reports/a.md', 'uploads/.png'].map(isImageRecordPath))
    .toEqual([true, true, true, true, false, false, false, false]);
  expect(isImageRecordPath('docs/a.png')).toBe(false);
});
