// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { parseHash } from '../layouts/nav';
import { QuickSwitcher } from './QuickSwitcher';
import { buildQuickSwitcherItems, filterQuickSwitcherItems } from './quick-switcher-items';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECTS = [
  { projectId: 'p1', summary: { title: 'Alpha', needs: 2 } },
  { projectId: 'p2', summary: { title: '', needs: 0 } },
];

const LEAD = parseHash('#/p/p1/lead?chat=c1');
const HOME = parseHash('#/home');

afterEach(() => {
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '#');
});

test('items: Home and projects always, screens only inside a project, update only when offered', () => {
  const labels = (projectId: string | null, updateTo: string | null) => buildQuickSwitcherItems({ projects: PROJECTS, projectId, location: projectId === null ? HOME : LEAD, updateTo }).map((item) => `${item.group}/${item.label}`);
  const outside = labels(null, null);
  expect(outside.slice(0, 3)).toEqual(['Go to/Home', 'Go to/Alpha', 'Go to/p2']);
  expect(outside.filter((label) => label.startsWith('This project'))).toEqual([]);
  expect(outside.filter((label) => label.startsWith('System settings'))).toHaveLength(5);
  expect(outside.some((label) => label.startsWith('Update'))).toBe(false);
  const inside = buildQuickSwitcherItems({ projects: PROJECTS, projectId: 'p1', location: LEAD, updateTo: '3.21.0' });
  expect(inside.filter((item) => item.group === 'This project')).toHaveLength(8);
  expect(inside.find((item) => item.id === 'update')).toMatchObject({ label: 'Update to v3.21.0', href: '#/p/p1/lead?chat=c1&settings=server.updates' });
  expect(inside.find((item) => item.id === 'project:p1')?.needsYou).toBe(true);
});

test('items: Settings links open over the current page, keeping its parameters', () => {
  const href = (location: typeof LEAD) => buildQuickSwitcherItems({ projects: PROJECTS, projectId: null, location, updateTo: null }).find((item) => item.id === 'settings:subscriptions')?.href;
  expect(href(LEAD)).toBe('#/p/p1/lead?chat=c1&settings=subscriptions');
  expect(href(HOME)).toBe('#/home?settings=subscriptions');
});

test('filter keeps items containing every token, ignoring case', () => {
  const items = buildQuickSwitcherItems({ projects: PROJECTS, projectId: 'p1', location: LEAD, updateTo: null });
  expect(filterQuickSwitcherItems(items, '  SERVER up ').map((item) => item.label)).toEqual(['Server & Updates']);
  expect(filterQuickSwitcherItems(items, '').length).toBe(items.length);
  expect(filterQuickSwitcherItems(items, 'zzz')).toEqual([]);
});

function Harness({ offline }: { offline: boolean }) {
  const [open, setOpen] = useState(false);
  return <>
    <button onClick={() => setOpen(true)}>Open</button>
    <QuickSwitcher offline={offline} open={open} onOpenChange={setOpen} projects={PROJECTS} projectId="p1" location={LEAD} updateTo="3.21.0" />
  </>;
}

function mount(offline = false) {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<Harness offline={offline} />));
  return root;
}
const key = (init: KeyboardEventInit, target: EventTarget = document) => act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })));
const input = () => document.querySelector<HTMLInputElement>('input[role="combobox"]');
const selected = () => document.querySelector('[role="option"][aria-selected="true"]')?.textContent;

test('offline the switcher keeps project navigation but omits host settings and updates', () => {
  const root = mount(true);
  key({ key: 'k', ctrlKey: true });
  const list = document.querySelector('[role="listbox"]')!;
  expect(list.textContent).toContain('Project settings');
  expect(list.textContent).not.toMatch(/System settings|Update to/);
  act(() => root.unmount());
});

test('Cmd/Ctrl+K toggles, and never opens over another dialog', () => {
  const root = mount();
  key({ key: 'k', metaKey: true });
  expect(input()).not.toBeNull();
  expect(document.body.textContent).toContain('Needs you');
  key({ key: 'k', metaKey: true, repeat: true }, input()!);
  expect(input()).not.toBeNull();
  key({ key: 'k', ctrlKey: true }, input()!);
  expect(input()).toBeNull();
  const other = document.body.appendChild(document.createElement('div'));
  other.setAttribute('role', 'alertdialog');
  key({ key: 'k', ctrlKey: true });
  expect(input()).toBeNull();
  act(() => root.unmount());
});

test('arrows, Home and End move the selection (wrapping), and Enter navigates and closes', () => {
  const root = mount();
  key({ key: 'k', ctrlKey: true });
  const press = (name: string) => key({ key: name }, input()!);
  expect(selected()).toBe('Home');
  press('ArrowUp');
  expect(selected()).toBe('Update to v3.21.0');
  press('Home');
  press('ArrowDown');
  expect(selected()).toContain('Alpha');
  press('End');
  expect(selected()).toBe('Update to v3.21.0');
  press('Enter');
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1&settings=server.updates');
  expect(input()).toBeNull();
  act(() => root.unmount());
});

test('typing filters live, shows the empty state, and closing by Esc or the shortcut resets query and selection', () => {
  const root = mount();
  key({ key: 'k', ctrlKey: true });
  const type = (value: string) => {
    const field = input()!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  type('effic');
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
  type('nothing here');
  expect(document.body.textContent).toContain('No matching places');
  key({ key: 'Escape' }, input()!);
  expect(input()).toBeNull();
  act(() => document.querySelector('button')!.click());
  expect(input()?.value).toBe('');
  type('settings');
  key({ key: 'End' }, input()!);
  key({ key: 'k', ctrlKey: true }, input()!);
  expect(input()).toBeNull();
  act(() => document.querySelector('button')!.click());
  expect(input()?.value).toBe('');
  expect(selected()).toBe('Home');
  act(() => root.unmount());
});
