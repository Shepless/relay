import { problem } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { describeFailure, messageOf } from './error';
import { RpcFailure } from './rpc';

test('a failure is worded by its reason, else its category, and raw text stays in the details', () => {
  const restarting = new RpcFailure('failed', 'ECONNRESET /home/x', { reason: 'project_restarting', detail: 'socket hang up' });
  expect(describeFailure(restarting)).toEqual({
    message: 'This project is restarting. Relay couldn’t reach the project just now.',
    nextStep: 'Try again in a moment.',
    details: 'socket hang up',
  });
  const byCategory = describeFailure(new RpcFailure('invalid', 'roadmap.get: $.x expected string'));
  expect(byCategory.message).toBe('This page is out of date. Relay couldn’t understand what this page sent.');
  expect(byCategory.details).toBe('roadmap.get: $.x expected string');
  expect(messageOf(new RpcFailure('conflict', 'SQLITE_BUSY'))).toBe('Relay couldn’t do that. Something went wrong on Relay’s side.');
  // a message a screen wrote itself is already plain; system errors and anything unknown get the safe fallback
  expect(messageOf(new Error('Choose a folder first'))).toBe('Choose a folder first');
  const crash = describeFailure(new TypeError('Cannot read properties of undefined'));
  expect([crash.message, crash.details]).toEqual(['Relay couldn’t do that. Something went wrong on Relay’s side.', 'Cannot read properties of undefined']);
  expect(messageOf(new TypeError('Failed to fetch'))).toBe('Relay couldn’t do that. Something went wrong on Relay’s side.');
  expect(messageOf(problem('file_exists', { file: 'notes.md' }))).toBe('That file is already here. notes.md is already in this project.');
  expect(describeFailure({ weird: true }).message).toBe('Relay couldn’t do that. Something went wrong on Relay’s side.');
});
