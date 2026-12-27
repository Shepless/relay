import { expect, test } from 'vitest';
import { describeFailure } from './error';
import { uploadFile } from './uploads';

const file = new File(['hi'], 'notes.md');
const failureOf = (http: (url: string, init: RequestInit) => Promise<Response>) => uploadFile('p-a', file, http).then(
    () => { throw new Error('the upload should have failed'); },
    describeFailure,
  );

test('upload refusals and dropped connections are worded plainly, with the raw text only in the details', async () => {
  const refused = await failureOf(async () => new Response(JSON.stringify({ error: 'name taken', reason: 'file_exists', params: { file: 'notes.md' }, detail: 'EEXIST' }), { status: 409 }));
  expect(refused).toEqual({ message: 'That file is already here. notes.md is already in this project.', nextStep: 'Rename it or replace the existing file.', details: 'EEXIST' });
  const plain = await failureOf(async () => new Response(JSON.stringify({ error: 'bytes exceeds the limit' }), { status: 400 }));
  expect([plain.message, plain.details]).toEqual(['This page is out of date. Relay couldn’t understand what this page sent.', 'bytes exceeds the limit']);
  const dropped = await failureOf(() => Promise.reject(new TypeError('Failed to fetch')));
  expect([dropped.message, dropped.details]).toEqual(['Relay can’t be reached. This page lost its connection to Relay.', 'TypeError: Failed to fetch']);
  const garbled = await failureOf(async () => new Response('<html>', { status: 200 }));
  expect(garbled.message).toBe('Relay couldn’t do that. Something went wrong on Relay’s side.');
});
