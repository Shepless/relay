import { expect, test } from 'vitest';
import { attachmentUrl } from './attachments';

const fileUrl = (path: string) => `/api/project-file?path=${path}`;

test('a sent file in the project\'s uploads or records is served by its own file route, any other by the project file route', () => {
  expect(attachmentUrl('/srv/relay/projects/p-a/records/qa/annotate-1.png', fileUrl)).toBe('/api/file/p-a@records/qa/annotate-1.png');
  expect(attachmentUrl('/srv/relay/projects/p-a/uploads/shot one.png', fileUrl)).toBe('/api/file/p-a@uploads/shot%20one.png');
  expect(attachmentUrl('/srv/relay/projects/p-a/records/secrets/x.png', fileUrl)).toBe(fileUrl('/srv/relay/projects/p-a/records/secrets/x.png'));
  expect(attachmentUrl('src/a.png', fileUrl)).toBe(fileUrl('src/a.png'));
});
