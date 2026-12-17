// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from '../App';
import { navigate, parseHash, projectHref } from '../layouts/nav';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { useTransport } from '../transport/react';
import { useLeadThread } from './lead-chat-state';
import { QuickSwitcher } from './QuickSwitcher';
import { buildQuickSwitcherItems, filterQuickSwitcherItems } from './quick-switcher-items';
import type { ThemePreference } from './theme-preference';

vi.mock('../screens/Home', () => ({ Home: () => null }));
vi.mock('../screens/LeadChat', () => ({ LeadChat: function LeadChat({ projectId }: { projectId: string }) { return <output>{useLeadThread(projectId).opened}</output>; } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECTS = [
  project('p1', 'Alpha', 2),
  project('p2', '', 0),
];

function project(projectId: string, title: string, needs: number) {
  return { projectId, engine: 'cold', summary: { title, active: 0, queued: 0, needs, releaseReady: 0, updatedAt: 1 } };
}

const LEAD = parseHash('#/p/p1/lead?chat=c1');
const HOME = parseHash('#/home');

afterEach(() => {
  unmountPages();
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
    <QuickSwitcher offline={offline} open={open} onOpenChange={setOpen} projects={PROJECTS} unreadProjects={null} projectId="p1" location={LEAD} updateTo="3.21.0" />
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
const dialog = () => document.querySelector('[role="dialog"]');
const type = (value: string) => {
  const field = input()!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

function LiveApp() {
  return <App socket={useTransport()} themePreference={{} as ThemePreference} />;
}

async function mountApp(hash: string) {
  window.history.replaceState(null, '', hash);
  const wire = renderOnWire(<LiveApp />);
  await wire.show('host', { version: '3.20.0', updateAvailable: null });
  return wire;
}

test('Lead opens the latest thread and follows chat links without listing chats in the sidebar', async () => {
  const wire = await mountApp('#/p/p1/lead');
  await wire.show('projects', { projects: PROJECTS });
  const latest = '11111111-2222-4333-8444-555555555555';
  const earlierId = '22222222-2222-4333-8444-555555555555';
  const summary = { role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0 };
  await wire.show('chats', { folders: [], more: false, chats: [
    { ...summary, role: 'worker', sessionId: '33333333-2222-4333-8444-555555555555', title: 'Worker' },
    { ...summary, sessionId: latest, title: 'Latest' },
    { ...summary, sessionId: earlierId, title: 'Earlier' },
  ] });
  const nav = document.querySelector('nav[aria-label="Navigation"]')!;
  expect(nav.textContent).not.toMatch(/Recent chats|Latest|Earlier|Worker/);
  expect(document.querySelector('output')?.textContent).toBe(latest);
  act(() => navigate(projectHref('p1', 'lead', { chat: earlierId }), { replace: true }));
  expect(document.querySelector('output')?.textContent).toBe(earlierId);
});

test('the project popover reflects live project summaries and opens Add project', async () => {
  const wire = await mountApp('#/p/p1/lead?chat=c1');
  await wire.show('projects', { projects: PROJECTS });
  act(() => document.querySelector<HTMLButtonElement>('[data-slot="popover-trigger"]')!.click());
  const picker = dialog()!;
  expect(picker.textContent).toContain('Alpha');
  expect(picker.textContent).toContain('p2');
  expect(picker.querySelector('[aria-label="2 waiting"]')).toBeTruthy();
  await wire.show('projects', { projects: [project('p1', 'Alpha', 0), project('p2', '', 4)] });
  expect(picker.querySelector('[aria-label="2 waiting"]')).toBeNull();
  expect(picker.querySelector('[aria-label="4 waiting"]')).toBeTruthy();
  const add = Array.from(picker.querySelectorAll('button')).find(button => button.textContent === 'Add project')!;
  await act(async () => add.click());
  expect(window.location.hash).toBe('#/home?add=1');
  expect(input()).toBeNull();
});

test('the workspace picker distinguishes loading, failure and an empty list, and keeps projects on a lost read', async () => {
  const open = () => act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Quick switcher"]')!.click());
  const unread = await mountApp('#/home');
  open();
  expect(dialog()?.querySelector('[role="status"]')?.textContent).toBe('Loading projects…');
  type('Alpha');
  await unread.failView('projects', 'The connection dropped');
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('The connection dropped');
  expect(dialog()?.textContent).not.toContain('No matching places');
  unmountPages();

  const wire = await mountApp('#/home');
  await wire.show('projects', { projects: [] });
  open();
  expect(dialog()?.querySelector('[role="status"]')?.textContent).toBe('No projects yet');
  await wire.show('projects', { projects: PROJECTS });
  await wire.failView('projects', 'The connection dropped again');
  expect(dialog()?.textContent).toContain('Alpha');
  expect(dialog()?.querySelector('[role="status"], [role="alert"]')).toBeNull();
});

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
