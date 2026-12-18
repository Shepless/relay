// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { Home } from './Home';
const summary = (extra: object = {}) => ({ title: '', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1, ...extra });
const RELAY = { projectId: 'p1', path: '/home/me/relay', engine: 'active', summary: summary({ title: 'Relay', active: 2, queued: 5, needs: 2 }) };
const LEDGER = { projectId: 'p3', path: '/home/me/ledger', engine: 'cold', summary: summary({ title: 'Ledger' }) };
const button = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === label || each.getAttribute('aria-label') === label);
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: string) => act(() => button(label).click());
/** Radix opens a menu on pointer down or Enter, never on a bare click. */
const openMenu = (label: string) => act(() => void button(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
afterEach(() => { vi.unstubAllGlobals(); unmountPages(); window.location.hash = ''; });
test('Remove project… asks first, keeps files unless ticked, and says a failure inside the dialog', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [RELAY, LEDGER] });
  openMenu('More actions for Ledger');
  act(() => void Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent === 'Remove project…')?.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
  click('Remove');
  expect(wire.calls('global.projects.remove')).toEqual([{ projectId: 'p3', deleteFiles: false }]);
  await wire.fail('global.projects.remove', 'Folder is busy');
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Folder is busy');
  act(() => (dialog.querySelector('[role="checkbox"]') as HTMLElement).click());
  click('Remove and delete files');
  expect(wire.calls('global.projects.remove').at(-1)).toEqual({ projectId: 'p3', deleteFiles: true });
  await wire.answer('global.projects.remove', { ok: true });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
