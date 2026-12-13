// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { PageHeader } from '../components/relay/Shell';
import { Button } from '../ui/button';
import { AppShell } from './AppShell';
import { parseHash, type ProjectScreen } from './nav';
import { SettingsShell, useSettingsHeaderTitle } from './SettingsShell';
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
  readonly onOpenSwitcher?: () => void;
}

/** A phone: every media query matches, so `md` and up do not. Returns a switcher to simulate widening/narrowing the viewport. */
const stubPhone = () => {
  let matches = true;
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return matches;
    },
    media: query,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
  return (next: boolean) => {
    matches = next;
    act(() => listeners.forEach((listener) => listener()));
  };
};

/** The shell at `hash`, running v3.20.0, with a page that opens the slide-over. */
function shellAt(hash: string, { unread = new Set(), updateTo = '3.21.0', children = <OpensSlideOver />, closeHref = '#/home', onOpenSwitcher }: ShellOptions = {}) {
  return (
    <SlideOverProvider>
      <AppShell location={parseHash(hash)} sidebarHeader={<div>Context switcher</div>} projectTitle="Relay" onOpenProjectSwitcher={onOpenSwitcher} unreadScreens={unread} version="3.20.0" updateTo={updateTo} settingsCloseHref={closeHref}>
        {children}
      </AppShell>
    </SlideOverProvider>
  );
}

function renderShell(hash: string, options?: ShellOptions) {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(shellAt(hash, options)));
  return root;
}

/** A migrated Settings screen: its own page header, titled by the shell's section picker. */
function OwnsHeader() {
  return <PageHeader title={useSettingsHeaderTitle('Workflows')} meta="3 workflows" />;
}

function find(selector: string, within: ParentNode = document): HTMLElement {
  const element = within.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`nothing matches ${selector}`);
  return element;
}

const buttons = (within: ParentNode): HTMLButtonElement[] => Array.from(within.querySelectorAll('button'));
const links = (within: ParentNode): HTMLAnchorElement[] => Array.from(within.querySelectorAll('a'));
const click = (element: HTMLElement) => act(() => element.click());
const dots = (within: ParentNode, label: string) => within.querySelectorAll(`[aria-label="${label}"]`).length;

afterEach(() => {
  document.body.innerHTML = '';
  window.location.hash = '';
  vi.unstubAllGlobals();
});

test('the desktop sidebar is fixed on Home, a project and Settings: switcher on top, System settings and the version pinned below, and the top bar holds only the screens\' slot', () => {
  for (const hash of ['#/home', '#/p/p1/work', '#/settings/workflows?from=p1']) {
    const root = renderShell(hash, { closeHref: '#/p/p1/lead' });
    const sidebar = find('aside[aria-label="Sidebar"]');
    expect(sidebar.className).toContain('w-rail-nav');
    expect(sidebar.firstElementChild?.textContent).toBe('Context switcher');
    expect(find('header').textContent).not.toMatch(/Context switcher|v3\.2[01]\.0|Update/);
    expect(document.querySelector('header button[aria-label="Settings"]')).toBeNull();
    const system = buttons(sidebar).find((button) => button.textContent === 'System settings') as HTMLButtonElement;
    expect(system.querySelector('svg.lucide-settings')).not.toBeNull();
    expect(dots(system, 'Update available')).toBe(1);
    expect(system.getAttribute('aria-current')).toBe(hash.startsWith('#/settings') ? 'page' : null);
    expect(sidebar.lastElementChild?.textContent).toContain('v3.20.0');
    expect(links(sidebar).find((link) => link.textContent === 'Update to v3.21.0')?.getAttribute('href')).toBe(hash === '#/home' ? '#/settings/server' : '#/settings/server?from=p1');
    act(() => root.unmount());
    document.body.innerHTML = '';
  }
  const root = renderShell('#/p/p1/lead', { updateTo: null });
  expect(dots(document.body, 'Update available')).toBe(0);
  click(buttons(find('aside')).find((button) => button.textContent === 'System settings') as HTMLElement);
  expect(window.location.hash).toBe('#/settings/general?from=p1');
  act(() => root.unmount());
});

test('a desktop project has three space-separated page groups with a wrench for Project settings, and a contextual slide-over', () => {
  const root = renderShell('#/p/p1/work', { unread: new Set<ProjectScreen>(['triggers']) });
  const rail = find('nav[aria-label="Navigation"]');
  expect(Array.from(rail.children).map((group) => buttons(group).map((button) => button.textContent))).toEqual([['Lead', 'Work', 'Releases', 'Preview'], ['Triggers', 'Documents', 'Efficiency'], ['Project settings']]);
  expect(find('[aria-current="page"]', rail).textContent).toBe('Work');
  expect(buttons(rail).filter((button) => dots(button, 'Unread') > 0).map((button) => button.textContent)).toEqual(['Triggers']);
  expect(buttons(rail).find((button) => button.textContent === 'Project settings')?.querySelector('svg.lucide-wrench')).not.toBeNull();
  expect(rail.querySelector('svg.lucide-settings')).toBeNull();
  expect(document.querySelector('nav[aria-label="Primary navigation"]')).toBeNull();

  click(buttons(rail).find((button) => button.textContent === 'Efficiency') ?? rail);
  expect(window.location.hash).toBe('#/p/p1/efficiency');

  click(buttons(document.body).find((button) => button.textContent === 'Details') ?? document.body);
  expect(find('[role="dialog"]').textContent).toContain('Its plan');
  act(() => root.unmount());
});

test('desktop Settings has a Back to the project (or Home) and the five sections, keeping the project it was opened from; Home shows a hint', () => {
  const root = renderShell('#/settings/workflows?from=p1', { closeHref: '#/p/p1/work' });
  const rail = find('nav[aria-label="Settings"]');
  const [back, ...sections] = buttons(rail);
  expect(back?.textContent).toBe('Back to RelayEsc');
  expect(sections.map((button) => button.textContent)).toEqual(['General', 'Subscriptions', 'Integrations', 'Workflows', 'Server & Updates']);
  expect(find('[aria-current="page"]', rail).textContent).toBe('Workflows');
  expect(dots(rail, 'Update available')).toBe(1);
  click(sections[4] as HTMLElement);
  expect(window.location.hash).toBe('#/settings/server?from=p1');
  click(back as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/work');
  act(() => root.unmount());
  document.body.innerHTML = '';

  const fromHome = renderShell('#/settings/general');
  expect(buttons(find('nav[aria-label="Settings"]'))[0]?.textContent).toBe('Back to HomeEsc');
  act(() => fromHome.unmount());
  document.body.innerHTML = '';

  const home = renderShell('#/home');
  expect(find('nav[aria-label="Navigation"]').textContent).toContain('Pick a project');
  act(() => home.unmount());
});

test('bare Escape leaves desktop Settings, but not from a field, with a dialog open, with a modifier, or outside Settings', () => {
  const press = (init: KeyboardEventInit = {}, target: EventTarget = document.body) => act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, ...init })));
  const root = renderShell('#/settings/general?from=p1', { closeHref: '#/p/p1/work', children: <input aria-label="Field" /> });
  window.location.hash = '#/settings/general?from=p1';
  press({ ctrlKey: true });
  press({}, find('input'));
  const dialog = document.body.appendChild(document.createElement('div'));
  dialog.setAttribute('role', 'dialog');
  press();
  dialog.remove();
  expect(window.location.hash).toBe('#/settings/general?from=p1');
  press();
  expect(window.location.hash).toBe('#/p/p1/work');
  act(() => root.unmount());
  document.body.innerHTML = '';

  const project = renderShell('#/p/p1/work');
  press();
  expect(window.location.hash).toBe('#/p/p1/work');
  act(() => project.unmount());
});

test('Settings\' page is its chosen section alone, with no frame, gutter or rail of its own', () => {
  const root = renderShell('#/settings/workflows?from=p1', {
    children: (
      <SettingsShell section="workflows" fromProjectId="p1" updateAvailable>
        <p>Workflows page</p>
      </SettingsShell>
    ),
  });
  const section = find('section[aria-label="Workflows"]');
  expect(section.textContent).toBe('Workflows page');
  expect(section.parentElement?.className).not.toMatch(/rounded|border|(^| )p[xy]?-/);
  expect(document.querySelectorAll('nav[aria-label="Settings"]')).toHaveLength(1);
  expect(document.querySelector('button[aria-haspopup="dialog"]')).toBeNull();
  act(() => root.unmount());
});

test('on a phone a project has a menu button and project chip, no tab bar, and a left drawer with the same groups, System settings and the version', () => {
  stubPhone();
  const opened = vi.fn();
  const root = renderShell('#/p/p1/work', { unread: new Set<ProjectScreen>(['triggers']), onOpenSwitcher: opened });
  expect(document.querySelector('nav, aside')).toBeNull();
  const header = find('header');
  const menu = find('button[aria-label="Open navigation"]', header);
  expect(dots(menu, 'Needs attention')).toBe(1);
  expect(menu.getAttribute('aria-expanded')).toBe('false');
  expect(find('button[aria-label="Switch project: Relay"]', header).getAttribute('aria-haspopup')).toBe('dialog');
  click(find('button[aria-label="Switch project: Relay"]', header));
  expect(opened).toHaveBeenCalledOnce();

  click(menu);
  const drawer = find('[role="dialog"]');
  expect(drawer.getAttribute('data-side')).toBe('left');
  expect(Array.from(find('nav', drawer).children).map((group) => buttons(group).map((button) => button.textContent))).toEqual([['Lead', 'Work', 'Releases', 'Preview'], ['Triggers', 'Documents', 'Efficiency'], ['Project settings']]);
  expect(find('[aria-current="page"]', drawer).textContent).toBe('Work');
  expect(drawer.textContent).toContain('v3.20.0');
  click(buttons(drawer).find((button) => button.textContent === 'Documents') as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/documents');
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  click(menu);
  click(find('button[aria-label="Switch project"]', find('[role="dialog"]')));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(opened).toHaveBeenCalledTimes(2);

  click(menu);
  click(buttons(find('[role="dialog"]')).find((button) => button.textContent === 'System settings') as HTMLElement);
  expect(window.location.hash).toBe('#/settings/general?from=p1');
  act(() => root.unmount());
});

test('on a phone Home has the menu button and no chip, with a hint in the drawer; Settings has a Back instead of a menu', () => {
  stubPhone();
  const root = renderShell('#/home', { updateTo: null });
  const header = find('header');
  expect(header.querySelector('button[aria-label^="Switch project"]')).toBeNull();
  expect(dots(find('button[aria-label="Open navigation"]', header), 'Needs attention')).toBe(0);
  click(find('button[aria-label="Open navigation"]', header));
  expect(find('[role="dialog"]').textContent).toContain('All projects');
  expect(find('[role="dialog"]').textContent).toContain('Pick a project');
  act(() => root.unmount());
  document.body.innerHTML = '';

  const settings = renderShell('#/settings/general?from=p1', { closeHref: '#/p/p1/work' });
  expect(document.querySelector('button[aria-label="Open navigation"]')).toBeNull();
  click(find('button[aria-label="Back to Relay"]', find('header')));
  expect(window.location.hash).toBe('#/p/p1/work');
  act(() => settings.unmount());
});

test('on a phone Settings\' sections are a picker in the page header, not a rail', () => {
  stubPhone();
  const root = renderShell('#/settings/workflows?from=p1', {
    children: (
      <SettingsShell section="workflows" fromProjectId="p1" updateAvailable>
        <p>Workflows page</p>
      </SettingsShell>
    ),
  });
  expect(document.querySelector('nav')).toBeNull();
  const title = find('header button[aria-haspopup="dialog"]');
  expect(title.textContent).toBe('Workflows');
  click(title);
  const sheet = find('[role="dialog"]');
  expect(sheet.getAttribute('data-side')).toBe('bottom');
  const rows = buttons(sheet).filter((button) => button.getAttribute('aria-label') !== 'Close');
  expect(rows.map((button) => button.textContent)).toEqual(['General', 'Subscriptions', 'Integrations', 'Workflows', 'Server & Updates']);
  expect(dots(sheet, 'Update available')).toBe(1);
  expect(rows.find((button) => button.getAttribute('aria-current') === 'true')?.textContent).toBe('Workflows');
  click(rows[4] ?? sheet);
  expect(window.location.hash).toBe('#/settings/server?from=p1');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => root.unmount());
});

test('a Settings screen with its own page header takes the section picker as its title, so the top bar holds one header', () => {
  const page = (
    <SettingsShell section="workflows" fromProjectId="p1" updateAvailable={false}>
      <OwnsHeader />
    </SettingsShell>
  );
  const desktop = renderShell('#/settings/workflows?from=p1', { children: page });
  expect(find('header h1').textContent).toBe('Workflows');
  expect(document.querySelector('header button[aria-haspopup="dialog"]')).toBeNull();
  act(() => desktop.unmount());
  document.body.innerHTML = '';

  stubPhone();
  const root = renderShell('#/settings/workflows?from=p1', { children: page });
  const header = find('header');
  expect(header.querySelectorAll('button[aria-haspopup="dialog"]')).toHaveLength(1);
  expect(header.querySelectorAll('span.flex-1')).toHaveLength(1);
  expect(header.textContent).toContain('3 workflows');
  click(find('button[aria-haspopup="dialog"]', header));
  expect(find('[role="dialog"]').textContent).toContain('Server & Updates');
  act(() => root.unmount());
});

test('the drawer and Settings section picker do not reopen after closing via navigation or widening past md', () => {
  const setPhone = stubPhone();
  const root = renderShell('#/p/p1/work');
  click(find('button[aria-label="Open navigation"]'));
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  setPhone(false);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  setPhone(true);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => root.unmount());
  document.body.innerHTML = '';

  const settings = renderShell('#/settings/workflows?from=p1', {
    children: (
      <SettingsShell section="workflows" fromProjectId="p1" updateAvailable={false}>
        <p>Workflows page</p>
      </SettingsShell>
    ),
  });
  click(find('header button[aria-haspopup="dialog"]'));
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  setPhone(false);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  setPhone(true);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => settings.unmount());
});
