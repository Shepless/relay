// @vitest-environment jsdom
import { renderEngineeringStandards, type EngineeringStandard } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { RpcFailure } from '../transport/rpc';
import { StandardsEditor } from './StandardsEditor';

afterEach(unmountPages);

const original = { do: 'Use public interfaces.', dont: 'Reach into internals.' };
const input = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const button = (label: string) => [...document.querySelectorAll('button')].find(
  b => (b.getAttribute('aria-label') ?? b.textContent) === label,
)!;
const edit = (label: string, value: string) => act(() => {
  const field = input(label);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

test('reorders and saves only complete project rows even over the combined token target', async () => {
  const inherited = Array.from({ length: 4 }, () => ({ do: '|'.repeat(240), dont: '*'.repeat(240) }));
  const saved = { rev: 3, rows: [original, { do: 'Remove', dont: 'Keep' }] };
  const onSave = vi.fn(async ({ expectedRev, rows }: { expectedRev: number; rows: EngineeringStandard[] }) => ({ rev: expectedRev + 1, rows }));
  act(() => pageRoot().render(<StandardsEditor saved={saved} inherited={inherited} onSave={onSave} />));
  act(() => button('Remove row 2').click());
  act(() => button('Add row').click());
  edit('Do 2', ' Reuse ');
  expect(button('Save').disabled).toBe(true);
  edit('Don’t 2', 'Duplicate');
  expect(document.querySelector('[role="status"]')).toBeNull();
  edit('Don’t 2', 'Duplicate'.repeat(8));
  act(() => button('Move row 2 up').click());
  const rows = [{ do: 'Reuse', dont: 'Duplicate'.repeat(8) }, original];
  expect(document.querySelector('output')?.textContent).toContain(renderEngineeringStandards(inherited, rows).tokens.toLocaleString());
  expect(document.querySelector('[role="status"]')).not.toBeNull();
  await act(async () => button('Save').click());
  expect(onSave).toHaveBeenCalledWith({ expectedRev: 3, rows });
  expect(input('Do 1').value).toBe('Reuse');
  expect(document.querySelector('[role="region"]')).toBeNull();
});

test('a stale host draft requires review of each new revision before saving or can be discarded', async () => {
  const root = pageRoot();
  const onSave = vi.fn().mockRejectedValueOnce(new RpcFailure('conflict', 'Revision changed'));
  const render = (rev: number, row: EngineeringStandard) => act(() =>
    root.render(<StandardsEditor saved={{ rev, rows: [row] }} onSave={onSave} />));
  render(1, original);
  edit('Do 1', 'Local change');
  await act(async () => button('Save').click());
  expect(onSave).toHaveBeenCalledWith({ expectedRev: 1, rows: [{ ...original, do: 'Local change' }] });
  expect(document.querySelector('[aria-label="Changes not saved"]')).not.toBeNull();
  expect(button('Save').disabled).toBe(true);
  render(2, { ...original, do: 'Remote change' });
  expect(input('Do 1').value).toBe('Local change');
  edit('Don’t 1', 'Local addition');
  expect(button('Save').disabled).toBe(true);
  act(() => button('Review changes').click());
  expect(button('Save').disabled).toBe(false);
  render(3, { ...original, do: 'Another change' });
  expect(button('Save').disabled).toBe(true);
  act(() => button('Review changes').click());
  const rows = [{ do: 'Local change', dont: 'Local addition' }];
  onSave.mockResolvedValueOnce({ rev: 4, rows });
  await act(async () => button('Save').click());
  expect(onSave).toHaveBeenLastCalledWith({ expectedRev: 3, rows });
  expect(document.querySelector('[role="region"]')).toBeNull();

  edit('Do 1', 'Discard this');
  render(5, { ...original, do: 'Remote change' });
  act(() => button('Discard').click());
  expect(input('Do 1').value).toBe('Remote change');
});
