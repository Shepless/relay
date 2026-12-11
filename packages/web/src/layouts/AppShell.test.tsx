// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { Button } from '../ui/button';
import { AppShell } from './AppShell';
import { HeaderSlot } from './header-slot';
import { parseHash, type ProjectScreen } from './nav';
import { SettingsShell } from './SettingsShell';
import { SlideOverProvider, useSlideOver } from './slide-over';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function OpensSlideOver() {
  const slideOver = useSlideOver();
  return <Button onClick={() => slideOver.open({ title: 'Slice detail', description: 'One slice', body: 'Its plan' })}>Details</Button>;
}

interface ShellOptions {
  readonly unread?: ReadonlySet<ProjectScreen>;
  readonly updateTo?: string | null;
  readonly children?: ReactNode;
  readonly closeHref?: string;
}

/** The shell at `hash`, running v3.20.0, with a page that opens the slide-over. */
function renderShell(hash: string, { unread = new Set(), updateTo = '3.21.0', children = <OpensSlideOver />, closeHref = '#/home' }: ShellOptions = {}) {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() =>
    root.render(
      <SlideOverProvider>
        <AppShell location={parseHash(hash)} contextSwitcher={<div>Context switcher</div>} unreadScreens={unread} version="3.20.0" updateTo={updateTo} settingsCloseHref={closeHref}>
          {children}
        </AppShell>
      </SlideOverProvider>,
    ),
  );
  return root;
}

function find(selector: string, within: ParentNode = document): HTMLElement {
  const element = within.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`nothing matches ${selector}`);
  return element;
}

const links = (within: ParentNode): HTMLAnchorElement[] => Array.from(within.querySelectorAll('a'));
const click = (element: HTMLElement) => act(() => element.click());
const dots = (within: ParentNode, label: string) => within.querySelectorAll(`[aria-label="${label}"]`).length;

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

test('the slim top bar links home, holds the switcher, and keeps only the Settings gear on the right, dotted while an update waits', () => {
  for (const hash of ['#/home', '#/p/p1/work', '#/settings/workflows?from=p1']) {
    const root = renderShell(hash);
    const header = find('header');
    expect(find('a[aria-label="Relay home"]', header).getAttribute('href')).toBe('#/home');
    expect(header.textContent).toContain('Context switcher');
    expect(header.textContent).not.toMatch(/v?3\.2[01]\.0|Update/);
    const gear = hash.startsWith('#/settings') ? 'Close settings' : 'Settings';
    expect(header.lastElementChild?.getAttribute('aria-label')).toBe(gear);
    expect(dots(find(`a[aria-label="${gear}"]`, header), 'Update available')).toBe(1);
    act(() => root.unmount());
    document.body.innerHTML = '';
  }
  const root = renderShell('#/p/p1/lead', { updateTo: null });
  expect(dots(find('a[aria-label="Settings"]'), 'Update available')).toBe(0);
  expect(find('a[aria-label="Settings"]').getAttribute('href')).toBe('#/settings/general?from=p1');
  act(() => root.unmount());
});

test('while Settings is open the gear is a Close settings link to where Settings was opened from', () => {
  const root = renderShell('#/settings/workflows?from=p1', { closeHref: '#/p/p1/work?tab=roadmap' });
  const gear = find('header a[aria-label="Close settings"]');
  expect(gear.getAttribute('href')).toBe('#/p/p1/work?tab=roadmap');
  expect(gear.getAttribute('aria-current')).toBe('page');
  expect(document.querySelector('header a[aria-label="Settings"]')).toBeNull();
  act(() => root.unmount());
});

test('Home and Settings have no sidebar and no menu button', () => {
  for (const hash of ['#/home', '#/settings/general']) {
    const root = renderShell(hash);
    expect(document.querySelector('aside')).toBeNull();
    expect(document.querySelector('button[aria-label="Open project menu"]')).toBeNull();
    act(() => root.unmount());
  }
});

test('a project has the eight-page sidebar with its version footer, the same in the phone drawer, and a contextual slide-over', () => {
  const root = renderShell('#/p/p1/work', { unread: new Set<ProjectScreen>(['triggers']) });
  const sidebar = find('aside[aria-label="Sidebar"]');
  const nav = find('nav[aria-label="Project"]', sidebar);
  expect(links(nav).map((link) => link.textContent)).toEqual(['Lead', 'Work', 'Releases', 'Preview', 'Triggers', 'Documents', 'Efficiency', 'Project settings']);
  expect(links(nav).map((link) => link.getAttribute('href'))).toEqual(
    ['lead', 'work', 'releases', 'preview', 'triggers', 'documents', 'efficiency', 'settings'].map((screen) => `#/p/p1/${screen}`),
  );
  expect(find('[aria-current="page"]', sidebar).textContent).toBe('Work');
  expect(links(nav).filter((link) => dots(link, 'Unread') > 0).map((link) => link.textContent)).toEqual(['Triggers']);
  expect(sidebar.textContent).toContain('v3.20.0');
  expect(links(sidebar).find((link) => link.textContent === 'Update to v3.21.0')?.getAttribute('href')).toBe('#/settings/server?from=p1');

  const menu = find('button[aria-label="Open project menu"]');
  expect(dots(menu, 'Unread')).toBe(1);
  click(menu);
  const drawer = find('[role="dialog"]');
  expect(links(find('nav[aria-label="Project"]', drawer))).toHaveLength(8);
  expect(drawer.textContent).toContain('v3.20.0');
  click(links(drawer).find((link) => link.textContent === 'Update to v3.21.0') ?? drawer);
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  click(Array.from(document.querySelectorAll<HTMLElement>('button')).find((button) => button.textContent === 'Details') ?? document.body);
  expect(find('[role="dialog"]').textContent).toContain('Its plan');
  act(() => root.unmount());
});

test('Settings is a bordered rail-and-pane split on a desktop and a sticky section switcher over a bottom sheet on a phone', () => {
  const settings = (
    <SettingsShell section="workflows" fromProjectId="p1" updateAvailable>
      <p>Workflows page</p>
    </SettingsShell>
  );
  const root = renderShell('#/settings/workflows?from=p1', { children: settings });
  const rail = find('nav[aria-label="Settings"]');
  expect(rail.className).toMatch(/(^| )hidden( |$).*md:flex/);
  expect(rail.parentElement?.className).toMatch(/md:grid .*md:rounded-\[14px\] md:border/);
  const frame = rail.parentElement?.parentElement;
  expect(frame?.className).toMatch(/(^| )w-full( |$)/);
  expect(frame?.className).not.toMatch(/max-w-/);
  expect(find('section[aria-label="Workflows"]').className).toContain('md:overflow-y-auto');
  expect(links(rail).map((link) => link.textContent)).toEqual(['General', 'Subscriptions', 'Integrations', 'Workflows', 'Server & Updates']);
  expect(links(rail).every((link) => link.getAttribute('href')?.endsWith('?from=p1'))).toBe(true);
  expect(find('[aria-current="page"]', rail).textContent).toBe('Workflows');
  expect(dots(rail, 'Update available')).toBe(1);
  expect(document.querySelectorAll('section[aria-label="Workflows"]')).toHaveLength(1);

  const switcher = find('button[aria-label="Switch settings section: Workflows"]');
  expect(switcher.parentElement?.className).toMatch(/sticky .*md:hidden/);
  click(switcher);
  const sheet = find('[role="dialog"]');
  expect(sheet.getAttribute('data-side')).toBe('bottom');
  const server = links(sheet).find((link) => link.textContent === 'Server & Updates');
  expect(server?.getAttribute('href')).toBe('#/settings/server?from=p1');
  click(server ?? sheet);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => root.unmount());
});

test('the top bar\'s project column is as wide as the sidebar, and a HeaderSlot portals into its middle on a desktop, else shows its fallback', () => {
  const page = (
    <HeaderSlot fallback={<p>Inline fallback</p>}>
      <button type="button">Slotted control</button>
    </HeaderSlot>
  );
  const root = renderShell('#/p/p1/work', { children: page });
  const bar = find('header');
  const column = find('a[aria-label="Relay home"]', bar).parentElement;
  expect(column?.className).toMatch(/md:w-56 .*md:border-r/);
  expect(find('aside[aria-label="Sidebar"]').className).toMatch(/(^| )w-56( |$)/);
  expect(find('main').textContent).not.toContain('Inline fallback');
  const slotted = Array.from(bar.querySelectorAll('button')).find((button) => button.textContent === 'Slotted control');
  expect(slotted).toBeDefined();
  expect(column?.contains(slotted ?? null)).toBe(false);
  act(() => root.unmount());
  document.body.innerHTML = '';

  vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  const phone = renderShell('#/p/p1/work', { children: page });
  expect(find('main').textContent).toContain('Inline fallback');
  expect(find('header').textContent).not.toContain('Slotted control');
  act(() => phone.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();

  const bare = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => bare.render(page));
  expect(document.body.textContent).toBe('Inline fallback');
  act(() => bare.unmount());
});
