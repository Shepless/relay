// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { navigate } from '../layouts/nav';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { BELOW_MD } from '../ui/use-media-query';
import { AddProjectModal } from './AddProjectModal';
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
const radio = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((each) => each.textContent?.includes(label));
  if (found === undefined) throw new Error(`no radio ${label}`);
  return found;
};
const choose = (label: string) => act(() => radio(label).click());
const checked = (label: string) => radio(label).getAttribute('aria-checked') === 'true';
const toggle = (label: string) => {
  const found = dialog()?.querySelector<HTMLElement>(`[role="switch"][aria-label^="${label}"]`)
    ?? Array.from(dialog()?.querySelectorAll('label') ?? []).find((each) => each.textContent?.startsWith(label))?.querySelector<HTMLElement>('[role="checkbox"]');
  if (!found) throw new Error(`no toggle ${label}`);
  return found;
};
const heading = () => dialog()?.querySelector('h3')?.textContent;
const progress = () => dialog()?.textContent?.match(/\d of \d/)?.[0];
const alert = () => dialog()?.querySelector('[role="alert"]')?.textContent;
const HOST = { version: '3.0.0', updateAvailable: null, projectsDir: '/home/me/dev' };
const inspection = (over: object = {}) => ({
  path: '/home/me/dev/shop', name: 'shop', branch: 'main',
  branches: ['main', 'dev'], envFiles: ['.env.local'], legacyRelay: null, ...over,
});
type Wire = ReturnType<typeof renderOnWire>;
const inspected = (over: object = {}) => ({ path: '/home/me/dev/shop', entries: [], inspection: inspection(over) });
const settle = () => act(async () => void vi.advanceTimersByTime(300));
// jsdom has no scrollIntoView, so a test that gives it one takes it away again.
afterEach(() => { Reflect.deleteProperty(Element.prototype, 'scrollIntoView'); vi.useRealTimers(); vi.unstubAllGlobals(); unmountPages(); window.location.hash = ''; });
// Radix's Checkbox and Switch measure themselves inside a form, which jsdom cannot.
beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
const open = async () => {
  window.location.hash = '#/home?add=1';
  const wire = renderOnWire(<AddProjectModal />);
  await wire.show('host', HOST);
  return wire;
};
/** Walks to Step 3 of the local folder path, typed with `~/`. */
const review = async (wire: Wire, over: object = {}) => {
  vi.useFakeTimers();
  click('Continue');
  type(field('Folder'), '~/dev/shop');
  await settle();
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'inspect', path: '~/dev/shop' });
  await wire.answer('global.projects.browse', inspected(over));
  click('Continue');
};

test('it opens only at ?add=1 on the starting choice, and Cancel replaces the query away', () => {
  window.location.hash = '#/home';
  const wire = renderOnWire(<AddProjectModal />);
  expect(dialog()).toBeNull();
  act(() => navigate('#/home?add=1'));
  expect(dialog()?.querySelector('[role="radiogroup"]')).not.toBeNull();
  expect(checked('Existing project')).toBe(true);
  expect(progress()).toBe('1 of 3');
  const before = window.history.length;
  click('Cancel');
  expect(dialog()).toBeNull();
  expect(window.location.hash).toBe('#/home');
  expect(window.history.length).toBe(before);
  expect(wire.calls('global.projects.add')).toEqual([]);
});

test('Start blank finishes in two steps: it previews the folder, inits it and opens Lead chat', async () => {
  const wire = await open();
  choose('Start blank');
  expect(progress()).toBe('1 of 2');
  click('Continue');
  expect(progress()).toBe('2 of 2');
  expect(document.activeElement?.textContent).toBe('Name your project');
  expect(button('Create & open Lead').disabled).toBe(true);
  type(field('Project name'), 'a/b');
  expect(button('Create & open Lead').disabled).toBe(true);
  type(field('Project name'), 'notes');
  expect(dialog()?.querySelector('[role="status"]')?.textContent).toBe('Creates/home/me/dev/notes');
  type(field('Initial branch (optional)'), 'trunk');
  click('Create & open Lead');
  expect(wire.calls('global.projects.add')).toEqual([{ op: 'init', path: '/home/me/dev/notes', branch: 'trunk' }]);
  await wire.answer('global.projects.add', { projectId: 'p1', said: null });
  expect(window.location.hash).toBe('#/p/p1/lead');
});

test('Browse picks the parent folder of a blank project, walking into repositories too', async () => {
  const wire = await open();
  choose('Start blank');
  click('Continue');
  click('Browse');
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'list', path: '/home/me/dev' });
  await wire.answer('global.projects.browse', { path: '/home/me/dev', entries: [{ name: 'mono', isDir: true, isGitRepo: true }] });
  click('Open mono');
  await wire.answer('global.projects.browse', { path: '/home/me/dev/mono', entries: [] });
  click('Use this folder');
  expect(field('Parent folder').value).toBe('/home/me/dev/mono');
});

test('a folder that is not a repository is said under the field and cannot be continued', async () => {
  const wire = await open();
  vi.useFakeTimers();
  click('Continue');
  expect(button('Continue').disabled).toBe(true);
  type(field('Folder'), '/work/plain');
  await settle();
  await wire.fail('global.projects.browse', 'connection lost');
  expect(alert()).toContain('Something went wrong on Relay’s side.');
  type(field('Folder'), '/work/plain/');
  await settle();
  await wire.fail('global.projects.browse', 'No git repository at /work/plain/.', 'notFound');
  expect(alert()).toContain('The folder isn’t a Git project Relay can use.');
  expect(button('Continue').disabled).toBe(true);
  click('start blank');
  expect(heading()).toBe('Name your project');
});

test('a typed repository that is already a project is refused under the field', async () => {
  const wire = await open();
  vi.useFakeTimers();
  click('Continue');
  type(field('Folder'), '~/dev/shop');
  await settle();
  await wire.answer('global.projects.browse', { ...inspected(), alreadyAdded: true });
  expect(alert()).toContain('This folder is already a project');
  expect(alert()).toContain('Open the existing project or choose another folder.');
  expect(alert()).not.toContain('/home/me/dev/shop');
  click('Technical details');
  expect(alert()).toContain('/home/me/dev/shop');
  expect(button('Continue').disabled).toBe(true);
});

test.each([
  ['found', 'Review shop', (wire: Wire) => wire.answer('global.projects.browse', inspected())],
  ['refused', 'Could not inspect shop', (wire: Wire) => wire.fail('global.projects.browse', 'No git repository at /home/me/dev/shop.', 'notFound')],
])('continuing before the folder is read keeps focus on the review heading once it is %s', async (_, title, settleInspection) => {
  const wire = await open();
  vi.useFakeTimers();
  click('Continue');
  type(field('Folder'), '~/dev/shop');
  click('Continue');
  expect(document.activeElement?.textContent).toBe('Inspecting shop');
  await settle();
  await settleInspection(wire);
  expect(document.activeElement?.tagName).toBe('H3');
  expect(document.activeElement?.textContent).toBe(title);
});

test('a clean repository is reviewed with its defaults, and the chosen setup is what gets added', async () => {
  const wire = await open();
  await review(wire);
  expect(progress()).toBe('3 of 3');
  expect(document.activeElement?.textContent).toBe('Review shop');
  expect(toggle('Copy gitignored .env files').getAttribute('aria-checked')).toBe('true');
  expect(toggle('Architecture map').getAttribute('aria-checked')).toBe('false');
  expect(dialog()?.textContent).not.toContain('Import CLAUDE.md');
  expect(toggle('Start onboarding with Lead').getAttribute('aria-checked')).toBe('true');
  expect(button('Add & start onboarding').disabled).toBe(false);
  act(() => toggle('Architecture map').click());
  click('Add & start onboarding');
  expect(wire.calls('global.projects.add')).toEqual([{
    op: 'folder',
    path: '/home/me/dev/shop',
    setup: { targetBranch: 'main', copyEnvFiles: true, enableArchitecture: true, startOnboarding: true },
  }]);
  const revealed: unknown[] = [];
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { revealed.push(this.textContent); };
  await wire.fail('global.projects.add', '/home/me/dev/shop is already a project (shop)');
  expect(alert()).toContain('Something went wrong on Relay’s side.');
  expect(revealed).toEqual([alert()]);
  click('Add & start onboarding');
  await wire.answer('global.projects.add', { projectId: 'p2', said: null });
  expect(window.location.hash).toBe('#/p/p2/lead?onboard=1');
});

test('a legacy .relay repository defaults to modernizing with onboarding; keeping it skips onboarding', async () => {
  const wire = await open();
  await review(wire, { envFiles: [], legacyRelay: { releaseFile: true, knowledgeCount: 6, files: [] } });
  const copy = dialog()?.textContent;
  expect(copy).toContain('It holds 6 knowledge docs, release.json.');
  expect(copy).toContain('Engineering Standards');
  expect(copy).toContain('Living Docs');
  expect(copy).not.toMatch(/house rules|legacy rules|rules\.md/i);
  expect(checked('Modernize & migrate with Lead')).toBe(true);
  expect(button('Add & start onboarding').disabled).toBe(false);
  choose('Ignore .relay/ for now');
  expect(button('Add project').disabled).toBe(false);
  choose('Keep using the release file');
  expect(dialog()?.querySelector('[role="checkbox"]')).toBeNull();
  click('Add project');
  expect(wire.calls('global.projects.add')).toEqual([{
    op: 'folder',
    path: '/home/me/dev/shop',
    setup: { targetBranch: 'main', copyEnvFiles: false, legacyRelayMode: 'keep', enableArchitecture: false, startOnboarding: false },
  }]);
});

test('Clone & inspect retries a failure, reviews the clone, adds it as a folder, and Back discards it', async () => {
  const wire = await open();
  click('Continue');
  choose('Clone URL');
  expect(button('Clone & inspect').disabled).toBe(true);
  type(field('Repository URL'), 'git@github.com:acme/shop.git');
  expect(field('Destination').value).toBe('shop');
  click('Clone & inspect');
  expect(button('Cloning…').disabled).toBe(true);
  expect(radio('Local folder').disabled).toBe(true);
  await wire.fail('global.projects.browse', 'Authentication failed');
  expect(alert()).toContain('Something went wrong on Relay’s side.');
  click('Try again');
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'clone', url: 'git@github.com:acme/shop.git', folder: 'shop' });
  await wire.answer('global.projects.browse', inspected());
  expect(heading()).toBe('Review shop');
  click('Back');
  expect(wire.calls('global.projects.browse').at(-1)).toEqual({ op: 'discardClone', path: '/home/me/dev/shop' });
  click('Clone & inspect');
  await wire.answer('global.projects.browse', inspected());
  click('Add & start onboarding');
  const [added] = wire.calls('global.projects.add') as { setup: object }[];
  expect(added?.setup).not.toHaveProperty('checks');
  expect(wire.calls('global.projects.browse').some((call) => (call as { op: string }).op === 'trial')).toBe(false);
});

test('closing discards a finished clone, and one still running is discarded when it lands', async () => {
  const wire = await open();
  const start = () => {
    click('Continue');
    choose('Clone URL');
    type(field('Repository URL'), 'https://github.com/acme/shop');
    click('Clone & inspect');
  };
  const discards = () => wire.calls('global.projects.browse').filter((call) => (call as { op: string }).op === 'discardClone');
  start();
  await wire.answer('global.projects.browse', inspected());
  click('Close');
  expect(discards()).toHaveLength(1);
  act(() => navigate('#/home?add=1'));
  start();
  click('Close');
  await wire.answer('global.projects.browse', inspected());
  expect(discards()).toHaveLength(2);
});

/** Opens the wizard on a phone or a desktop and drags its head 200px down: past half of the 320px a sheet without layout counts as. */
const dragHeadDown = async (phone: boolean) => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: phone && query === BELOW_MD, addEventListener() {}, removeEventListener() {} }));
  await open();
  vi.useFakeTimers();
  const head = dialog()?.querySelector('[data-slot="sheet-head"]');
  const pointer = (kind: string, clientY: number) => head?.dispatchEvent(new MouseEvent(kind, { bubbles: true, cancelable: true, button: 0, clientY }));
  act(() => {
    pointer('pointerdown', 100);
    pointer('pointermove', 300);
    pointer('pointerup', 300);
  });
  act(() => void vi.advanceTimersByTime(1000));
};

test('on a phone the dialog is a sheet: dragging its head past half its height closes it', async () => {
  await dragHeadDown(true);
  expect(dialog()).toBeNull();
  expect(window.location.hash).toBe('#/home');
});

test('from md up the dialog is no sheet: dragging its head leaves it open', async () => {
  await dragHeadDown(false);
  expect(dialog()?.querySelector('footer')?.contains(button('Continue'))).toBe(true);
});
