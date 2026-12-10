import { expect, test } from 'vitest';
import { isRecordPath, recordKindOf } from './index';

test('a record path names one visible file directly inside its kind\'s folder, with that kind\'s extension', () => {
  expect(['designs/m60-v2.html', 'reports/audit notes.md', 'qa/home-mobile.png', 'designs/a..b.html'].map(recordKindOf))
    .toEqual(['design', 'report', 'screenshot', 'design']);

  const refused = [
    '../designs/x.html', 'designs/../x.html', 'designs/..', '/designs/x.html', // climbing out or absolute
    'designs/sub/x.html', 'qa/a/b.png', // nested folders
    'designs/.x.html', 'reports/.md', // hidden files
    'designs\\x.html', 'reports/a\\b.md', // backslashes
    'designs/x.md', 'reports/x.html', 'qa/x.jpg', 'designs/x.HTML', 'designs/x.html ', // wrong extensions
    'notes/x.md', 'designs/', 'designs/x\n.html', `designs/${'a'.repeat(201)}.html`, '',
  ];
  expect(refused.filter(isRecordPath)).toEqual([]);
});
