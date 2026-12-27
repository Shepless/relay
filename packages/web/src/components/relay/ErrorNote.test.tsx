// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { pageRoot, unmountPages } from '../../transport/fake-wire';
import { RpcFailure } from '../../transport/rpc';
import { ErrorNote } from './ErrorNote';

afterEach(unmountPages);

test('shows the plain sentence and next step, and keeps raw text folded until Technical details opens', () => {
  act(() => pageRoot().render(<ErrorNote prefix="Not saved" failure={new RpcFailure('failed', 'EACCES /home/me/x.db', { reason: 'project_slow' })} />));
  const note = document.querySelector('[role="alert"]');
  expect(note?.textContent).toContain('Not saved: This project took too long to answer.');
  expect(note?.textContent).not.toContain('EACCES');
  act(() => document.querySelector<HTMLButtonElement>('button')?.click());
  expect(note?.textContent).toContain('EACCES /home/me/x.db');
});
