// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { FolderPicker } from './FolderPicker';
afterEach(unmountPages);
const button = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === label || each.getAttribute('aria-label') === label);
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: string) => act(() => button(label).click());
const rows = () => Array.from(document.querySelectorAll('ul[aria-label="Folders"] li'), (each) => each.textContent);
const typeInto = (label: string, text: string) =>
  act(() => {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const LISTING = {
  path: '/home/me/projects',
  homeDir: '/home/me',
  isGitRepo: false,
  entries: [
    { name: 'app', isDir: true, isGitRepo: true },
    { name: 'docs', isDir: true, isGitRepo: false },
    { name: 'old', isDir: true, isGitRepo: true, hasLegacyRelay: true },
    { name: 'taken', isDir: true, isGitRepo: true, alreadyAdded: true },
    { name: '.cache', isDir: true, isGitRepo: false },
    { name: 'notes.md', isDir: false },
  ],
};
function mount(props: { allowCreate?: boolean; projectsDir?: string; selected?: string; repositories?: 'open'; onCancel?: () => void } = {}) {
  const onPick = vi.fn();
  const wire = renderOnWire(<FolderPicker start="~" onPick={onPick} {...props} />);
  return { wire, onPick };
}
test('it opens at the start folder, shows the resolved path as breadcrumbs that jump, and the quick jumps go home and to projects', async () => {
  const { wire } = mount({ projectsDir: '/srv/projects' });
  expect(wire.calls('global.projects.browse')).toEqual([{ op: 'list', path: '~' }]);
  await wire.answer('global.projects.browse', LISTING);
  const crumbs = Array.from(document.querySelectorAll('nav[aria-label="Path"] button'), (each) => each.textContent);
  expect(crumbs).toEqual(['~', 'projects']);
  click('~');
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'list', path: '/home/me' });
  click('Projects');
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'list', path: '/srv/projects' });
  click('Home');
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'list', path: '/home/me' });
});
test('Projects is offered only when the host has a projects folder', async () => {
  const { wire } = mount();
  await wire.answer('global.projects.browse', LISTING);
  expect(Array.from(document.querySelectorAll('button'), (each) => each.textContent)).not.toContain('Projects');
});
test('dotfolders are hidden until shown, and typing filters the folders', async () => {
  const { wire } = mount();
  await wire.answer('global.projects.browse', LISTING);
  const shown = ['app', 'docs', 'oldLegacy .relay', 'takenAdded'];
  expect(rows()).toEqual(shown);
  act(() => document.querySelector<HTMLElement>('button[role="checkbox"]')?.click());
  expect(rows()).toEqual([...shown, '.cache']);
  typeInto('Filter folders', 'DO');
  expect(rows()).toEqual(['docs']);
  typeInto('Filter folders', 'zzz');
  expect(rows()).toEqual(['No folders here']);
});
const row = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('ul[aria-label="Folders"] button')).find((each) => each.textContent?.startsWith(name)) as HTMLButtonElement;
test('a repository is picked in one click and lit as pressed, an added one is refused, a plain folder is opened', async () => {
  const { wire, onPick } = mount({ selected: '~/projects/app/' });
  await wire.answer('global.projects.browse', LISTING);
  expect(row('app').getAttribute('aria-pressed')).toBe('true');
  expect(row('old').getAttribute('aria-pressed')).toBe('false');
  act(() => row('app').click());
  expect(onPick).toHaveBeenCalledWith('/home/me/projects/app');
  expect(row('taken').disabled).toBe(true);
  expect(Array.from(document.querySelectorAll('button'), (each) => each.textContent)).not.toContain('Use this folder');
  click('Open docs');
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'list', path: '/home/me/projects/docs' });
});
test('when choosing where something goes, a repository opens like any folder', async () => {
  const { wire, onPick } = mount({ repositories: 'open' });
  await wire.answer('global.projects.browse', LISTING);
  expect(row('taken').disabled).toBe(false);
  click('Open app');
  expect(onPick).not.toHaveBeenCalled();
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'list', path: '/home/me/projects/app' });
});
test('+ New folder is offered only when creating is allowed', async () => {
  const { wire } = mount();
  await wire.answer('global.projects.browse', LISTING);
  unmountPages();
  const created = mount({ allowCreate: true });
  await created.wire.answer('global.projects.browse', LISTING);
  expect(document.querySelector('input[aria-label="New folder name"]')).toBeNull();
  click('New folder');
  expect(document.querySelector('input[aria-label="New folder name"]')).not.toBeNull();
});
