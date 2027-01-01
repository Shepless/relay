// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageRoot, unmountPages } from '../../transport/fake-wire';
import { SaveBar, saveNotice } from './SaveBar';

afterEach(unmountPages);

const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(name));

test('lists unsaved sections and fires Save and Discard', () => {
  const onSave = vi.fn();
  const onDiscard = vi.fn();
  act(() => pageRoot().render(<SaveBar sections={['Checks', 'Machine setup']} onSave={onSave} onDiscard={onDiscard} />));
  expect(document.body.textContent).toContain('Checks, Machine setup');
  act(() => button('Save')?.click());
  act(() => button('Discard')?.click());
  expect(onSave).toHaveBeenCalledOnce();
  expect(onDiscard).toHaveBeenCalledOnce();
});

test('Save is off while invalid or saving, Discard is off while saving, and errors show inline', () => {
  const noop = () => undefined;
  act(() => pageRoot().render(<SaveBar sections={['Checks']} invalid error={saveNotice('Fix the highlighted field')} onSave={noop} onDiscard={noop} />));
  expect(document.querySelector('[role="region"]')?.getAttribute('aria-label')).toBe('Changes not saved');
  expect(document.body.textContent).toContain('Fix the highlighted field');
  expect((button('Save') as HTMLButtonElement).disabled).toBe(true);
  unmountPages();
  act(() => pageRoot().render(<SaveBar sections={['Checks']} saving onSave={noop} onDiscard={noop} />));
  expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect((button('Saving') as HTMLButtonElement).disabled).toBe(true);
  expect((button('Discard') as HTMLButtonElement).disabled).toBe(true);
});

test('renders nothing when there is nothing to save', () => {
  act(() => pageRoot().render(<SaveBar sections={[]} onSave={() => undefined} onDiscard={() => undefined} />));
  expect(document.querySelector('[role="region"]')).toBeNull();
});
