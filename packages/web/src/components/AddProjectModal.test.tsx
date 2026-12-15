// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { navigate } from '../layouts/nav';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { AddProjectModal } from './AddProjectModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === label || each.getAttribute('aria-label') === label);
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: string) => act(() => button(label).click());
const field = (label: string) => {
  const found = Array.from(document.querySelectorAll('label')).find((each) => each.firstElementChild?.textContent === label);
  const input = found?.querySelector('input') ?? null;
  if (!(input instanceof HTMLInputElement)) throw new Error(`no field ${label}`);
  return input;
};
const type = (input: HTMLInputElement, text: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const radios = () => Array.from(document.querySelectorAll('[aria-label="Source"] [role="radio"]')).map((each) => `${each.textContent}${each.getAttribute('aria-checked') === 'true' ? '*' : ''}`);
const alert = () => dialog()?.querySelector('[role="alert"]')?.textContent;

afterEach(() => {
  vi.useRealTimers();
  unmountPages();
  window.location.hash = '';
});

const open = () => {
  window.location.hash = '#/home?add=1';
  return renderOnWire(<AddProjectModal />);
};

test('it opens only at ?add=1, offers a folder, a clone or a new repository, and closing replaces the query away', () => {
  window.location.hash = '#/home';
  const wire = renderOnWire(<AddProjectModal />);
  expect(dialog()).toBeNull();
  act(() => navigate('#/home?add=1'));
  expect(dialog()?.textContent).toContain('Add project');
  expect(radios()).toEqual(['Existing folder*', 'Clone URL', 'New repository']);
  const before = window.history.length;
  click('Cancel');
  expect(dialog()).toBeNull();
  expect(window.location.hash).toBe('#/home');
  expect(window.history.length).toBe(before);
  expect(wire.calls('global.projects.add')).toEqual([]);
});

test('an existing folder is added by its typed path and opens its Lead chat, without leaving ?add=1 behind', async () => {
  const wire = open();
  expect(button('Add project').disabled).toBe(true);
  type(field('Folder'), ' /work/argus ');
  act(() => button('Add project').click());
  expect(wire.calls('global.projects.add')).toEqual([{ op: 'folder', path: '/work/argus' }]);
  expect(button('Adding…').disabled).toBe(true);
  await wire.answer('global.projects.add', { projectId: 'p9', said: 'Added argus' });
  expect(window.location.hash).toBe('#/p/p9/lead');
  expect(dialog()).toBeNull();
});

test('an existing folder is inspected once typed, showing its repository and detected checks without changing what is added', async () => {
  vi.useFakeTimers();
  const wire = open();
  type(field('Folder'), '/work/argus');
  expect(wire.calls('global.projects.browse')).toEqual([]);
  await act(async () => void vi.advanceTimersByTime(300));
  expect(wire.calls('global.projects.browse')).toEqual([{ op: 'inspect', path: '/work/argus' }]);
  await wire.answer('global.projects.browse', { path: '/work/argus', entries: [], inspection: { path: '/work/argus', name: 'argus', branch: 'main', checkCommand: null, detectedChecks: [{ cwd: 'ticket fetcher', command: 'npm test' }] } });
  expect(dialog()?.textContent).toContain('Found argus');
  expect(dialog()?.textContent).toContain('Branch main · check ticket fetcher: npm test');
  click('Add project');
  expect(wire.calls('global.projects.add')).toEqual([{ op: 'folder', path: '/work/argus' }]);
});

test('a folder that is not a repository is said under the field, and leaving the Existing folder tab inspects nothing', async () => {
  vi.useFakeTimers();
  const wire = open();
  type(field('Folder'), '/work/plain');
  await act(async () => void vi.advanceTimersByTime(300));
  await wire.answer('global.projects.browse', { path: '/work/plain', entries: [] });
  expect(dialog()?.textContent).toContain('No git repository at /work/plain.');
  click('Clone URL');
  expect(dialog()?.textContent).not.toContain('No git repository');
});

test('a duplicate or a bad folder is said inside the dialog, which stays open to try again', async () => {
  const wire = open();
  type(field('Folder'), '/work/argus');
  click('Add project');
  await wire.fail('global.projects.add', '/work/argus is already a project (argus)');
  expect(alert()).toContain('already a project');
  expect(button('Add project').disabled).toBe(false);
  expect(window.location.hash).toBe('#/home?add=1');
  click('Add project');
  await wire.answer('global.projects.add', { projectId: null, said: 'Not a repository' });
  expect(alert()).toBe('Not a repository');
});

test('a new repository joins its parent folder and name into one path to init', async () => {
  const wire = open();
  click('New repository');
  expect(radios()).toEqual(['Existing folder', 'Clone URL', 'New repository*']);
  type(field('Parent folder'), '/work/');
  type(field('Repository name'), 'a/b');
  expect(button('Add project').disabled).toBe(true);
  type(field('Repository name'), 'fresh');
  click('Add project');
  expect(wire.calls('global.projects.add')).toEqual([{ op: 'init', path: '/work/fresh' }]);
  await wire.answer('global.projects.add', { projectId: 'p10', said: null });
  expect(window.location.hash).toBe('#/p/p10/lead');
});

test('Clone URL derives the folder from the URL under the host\'s projects folder, sends the optional branch, shows cloning, and opens Lead chat', async () => {
  const wire = open();
  await wire.show('host', { version: '3.0.0', updateAvailable: null, projectsDir: '/home/relay/Development' });
  click('Clone URL');
  expect(dialog()?.textContent).toContain('/home/relay/Development/');
  expect(button('Clone & add').disabled).toBe(true);
  type(field('Repository URL'), 'git@github.com:acme/billing-api.git');
  expect(field('Destination').value).toBe('billing-api');
  type(field('Branch (optional)'), 'develop');
  await act(async () => button('Clone & add').click());
  expect(wire.calls('global.projects.add')).toEqual([{ op: 'clone', url: 'git@github.com:acme/billing-api.git', folder: 'billing-api', branch: 'develop' }]);
  expect(button('Cloning…').disabled).toBe(true);
  expect(button('Existing folder').disabled).toBe(true);
  expect(dialog()?.querySelector('[role="status"]')?.textContent).toContain('Cloning billing-api');
  await wire.answer('global.projects.add', { projectId: 'p11', said: null });
  expect(window.location.hash).toBe('#/p/p11/lead');
});

test('a clone folder edit wins over the derived one, and no branch is sent when blank; a failure offers Try again in the open dialog', async () => {
  const wire = open();
  await wire.show('host', { version: '3.0.0', updateAvailable: null, projectsDir: '/srv/p' });
  click('Clone URL');
  type(field('Repository URL'), 'https://github.com/acme/billing-api/');
  type(field('Destination'), 'billing');
  click('Clone & add');
  expect(wire.calls('global.projects.add')).toEqual([{ op: 'clone', url: 'https://github.com/acme/billing-api/', folder: 'billing' }]);
  await wire.fail('global.projects.add', 'Authentication failed');
  expect(alert()).toContain('Authentication failed');
  type(field('Destination'), 'a/b');
  expect(button('Try again').disabled).toBe(true);
  type(field('Destination'), 'billing');
  click('Try again');
  expect(wire.calls('global.projects.add')).toHaveLength(2);
  expect(alert()).toBeUndefined();
  await wire.answer('global.projects.add', { projectId: 'p12', said: null });
  expect(window.location.hash).toBe('#/p/p12/lead');
});

test('Browse opens at the projects folder, never "/", and a new repository may make its folder on the way', async () => {
  const wire = open();
  click('New repository');
  click('Browse');
  expect(wire.calls('global.projects.browse')).toEqual([{ op: 'list', path: '~' }]);
  await wire.answer('global.projects.browse', { path: '/home/me', entries: [] });
  click('New folder');
  type(document.querySelector<HTMLInputElement>('input[aria-label="New folder name"]') as HTMLInputElement, 'src');
  click('Create folder');
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'mkdir', path: '/home/me/src' });
  await wire.answer('global.projects.browse', { path: '/home/me/src', entries: [] });
  await wire.answer('global.projects.browse', { path: '/home/me/src', entries: [] });
  click('Use this folder');
  expect(field('Parent folder').value).toBe('/home/me/src');
});

test('an existing folder is browsed from where it is typed, with no way to make a folder', async () => {
  const wire = open();
  type(field('Folder'), '/work');
  click('Browse');
  expect(wire.calls('global.projects.browse')).toEqual([{ op: 'list', path: '/work' }]);
  await wire.answer('global.projects.browse', { path: '/work', entries: [{ name: 'argus', isDir: true }] });
  expect(Array.from(document.querySelectorAll('button'), (each) => each.textContent)).not.toContain('New folder');
  click('argus');
  await wire.answer('global.projects.browse', { path: '/work/argus', entries: [] });
  click('Use this folder');
  expect(field('Folder').value).toBe('/work/argus');
});

test('a folder that cannot be listed is said, and the picker can still climb out of it', async () => {
  const wire = open();
  type(field('Folder'), '/nowhere');
  click('Browse');
  await wire.fail('global.projects.browse', 'ENOENT: no such directory');
  expect(alert()).toContain('ENOENT');
  click('Go up one folder');
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'list', path: '/' });
  expect(alert()).toBeUndefined();
});
