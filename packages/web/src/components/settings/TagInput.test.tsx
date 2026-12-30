// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageRoot, unmountPages } from '../../transport/fake-wire';
import { OsChips, type OsName } from './OsChips';
import { SettingRow, SettingSectionHeader } from './SettingRow';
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

function OsHarness({ onChange, disabled = false }: { readonly onChange: (next: OsName[]) => void; readonly disabled?: boolean }) {
  const [value, setValue] = useState<OsName[]>([]);
  return <OsChips value={value} disabled={disabled} onChange={(next) => { setValue(next); onChange(next); }} />;
}
const osChip = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;

test('OS chips toggle several systems and report them in canonical contract order', () => {
  const onChange = vi.fn();
  act(() => pageRoot().render(<OsHarness onChange={onChange} />));
  act(() => osChip('Windows').click());
  act(() => osChip('Linux').click());
  expect(onChange).toHaveBeenLastCalledWith(['linux', 'win32']);
  act(() => osChip('Windows').click());
  expect(onChange).toHaveBeenLastCalledWith(['linux']);
});

test('disabled OS chips ignore clicks', () => {
  const onChange = vi.fn();
  act(() => pageRoot().render(<OsHarness onChange={onChange} disabled />));
  act(() => osChip('macOS').click());
  expect(osChip('macOS').disabled).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
});

test('a section header marks unsaved edits only while dirty, above its setting rows', () => {
  const page = (dirty: boolean) => (
    <>
      <SettingSectionHeader title="Checks" dirty={dirty} />
      <SettingRow label="Check command" hint="Runs before merge"><input aria-label="Check command" /></SettingRow>
    </>
  );
  const root = pageRoot();
  act(() => root.render(page(true)));
  expect(document.querySelector('[aria-label="Unsaved changes"]')).not.toBeNull();
  expect(document.body.textContent).toContain('Runs before merge');
  expect(document.querySelector('input[aria-label="Check command"]')).not.toBeNull();
  act(() => root.render(page(false)));
  expect(document.querySelector('[aria-label="Unsaved changes"]')).toBeNull();
});
