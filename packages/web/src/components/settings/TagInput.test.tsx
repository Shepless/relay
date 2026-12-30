// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, expect, test } from 'vitest';
import { pageRoot, unmountPages } from '../../transport/fake-wire';
import { TagInput } from './TagInput';

afterEach(unmountPages);

function Harness() {
  const [value, setValue] = useState<string[]>(['.env']);
  return <TagInput aria-label="Local files" value={value} onChange={setValue} />;
}

const chips = () => [...document.querySelectorAll('[role="group"] > span')].map((c) => c.textContent);
function type(text: string, key: string) {
  const input = document.querySelector('input') as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => void input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
}

test('adds trimmed unique entries on Enter or comma, ignores blanks and duplicates, and removes cleanly', () => {
  act(() => pageRoot().render(<Harness />));
  type('  .env.local ', 'Enter');
  type('x.json', ',');
  type('.env', 'Enter');
  type('   ', 'Enter');
  expect(chips()).toEqual(['.env', '.env.local', 'x.json']);
  act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Remove .env.local"]')?.click());
  expect(chips()).toEqual(['.env', 'x.json']);
});
