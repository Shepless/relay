// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { PathLink } from './PathLink';

const cleanups: (() => void)[] = [];
beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});
afterEach(() => cleanups.splice(0).forEach((done) => done()));

test('PathLink opens the target file and optional line number', () => {
  const onOpen = vi.fn();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  act(() => root.render(
    <>
      <PathLink path="src/app.ts" line={42} onOpen={onOpen} />
      <PathLink path="src/lib" label="lib folder" onOpen={onOpen} />
    </>,
  ));
  act(() => host.querySelectorAll<HTMLButtonElement>('[data-open-path]').forEach((link) => link.click()));
  expect(onOpen.mock.calls).toEqual([['src/app.ts', 42], ['src/lib', undefined]]);
});
