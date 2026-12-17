// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Button } from '../ui/button';
import { AppShell } from './AppShell';
import { parseHash, type ProjectScreen } from './nav';
import { SlideOverProvider, useSlideOver } from './slide-over';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no layout: the tooltip's arrow only needs the observer to exist.
beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

function OpensSlideOver() {
  const slideOver = useSlideOver();
  return <Button onClick={() => slideOver.open({ title: 'Slice detail', description: 'One slice', body: 'Its plan' })}>Details</Button>;
}

interface ShellOptions {
  readonly unread?: ReadonlySet<ProjectScreen>;
  readonly updateTo?: string | null;
  readonly children?: ReactNode;
  readonly offline?: boolean;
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
function shellAt(hash: string, { unread = new Set(), updateTo = '3.21.0', children = <OpensSlideOver />, offline = false, onOpenSwitcher }: ShellOptions = {}) {
  return (
    <SlideOverProvider>
      <AppShell location={parseHash(hash)} projectTitle="Relay" projectChoices={{ error: null, projects: [
        { projectId: 'p1', engine: 'cold', summary: { title: 'Relay', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 } },
        { projectId: 'p2', engine: 'cold', summary: { title: 'TikTok', active: 3, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 } },
      ] }} onOpenQuickSwitcher={onOpenSwitcher ?? vi.fn()} unreadScreens={unread} version="3.20.0" updateTo={updateTo} offline={offline}>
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
  localStorage.clear();
  vi.unstubAllGlobals();
});

const DOCK = ['General', 'Subscriptions', 'Connections', 'Workflows', 'Server & Updates'];
const dock = (within: ParentNode = document) => buttons(find('[role="toolbar"][aria-label="System settings"]', within));

test('the host rail holds Search and the settings dock beside the inset canvas and project tree', () => {
  for (const [hash, updateHref] of [['#/home', '#/home?settings=server.updates'], ['#/p/p1/work?tab=board', '#/p/p1/work?tab=board&settings=server.updates']] as const) {
    const open = vi.fn();
    const root = renderShell(hash, { onOpenSwitcher: open });
    const sidebar = find('aside[aria-label="Sidebar"]');
    expect(sidebar.className).toContain('w-[var(--project-tree-width)]');
    const host = find('aside[aria-label="Host"]');
    expect(host.className).toContain('w-[var(--host-rail-width)]');
    expect(find('main').parentElement?.parentElement?.className).toContain('md:m-2 md:rounded-xl md:border md:border-hairline');
    expect(buttons(host)).toHaveLength(7);
    click(find('button[aria-label="Quick switcher"]', host));
    expect(open).toHaveBeenCalledTimes(1);
    expect(find('[aria-live="polite"]', sidebar).textContent).toBe('Connected');
    expect(find('header').textContent).not.toMatch(/Ctrl\+K|⌘K|v3\.2[01]\.0|Update/);
    expect(document.querySelector('header button[aria-label="Settings"]')).toBeNull();
    expect(buttons(sidebar).some((button) => button.textContent === 'System settings')).toBe(false);
    const icons = dock(host);
    expect(icons.map((button) => button.getAttribute('aria-label'))).toEqual([...DOCK.slice(0, 4), 'Server & Updates, update available']);
    expect(icons.map((button) => button.dataset.settingsSection)).toEqual(['general', 'subscriptions', 'connections', 'workflows', 'server']);
    for (const button of icons) {
      expect(button.className).toContain('size-9');
      expect(button.hasAttribute('title')).toBe(false);
      expect(button.getAttribute('aria-haspopup')).toBe('dialog');
      expect(button.getAttribute('aria-expanded')).toBe('false');
      expect(button.className).toContain('text-muted-foreground');
      expect(button.querySelector('svg')?.getAttribute('fill')).toBe('currentColor');
    }
    expect(icons.map((button) => button.querySelector('[aria-hidden="true"].bg-primary') !== null)).toEqual([false, false, false, false, true]);
    expect(find('[data-settings-dock]', host).className).toContain('pointer-events-auto');
    expect(sidebar.lastElementChild?.textContent).toContain('v3.20.0');
    expect(links(sidebar).find((link) => link.getAttribute('aria-label') === 'v3.20.0, Update to v3.21.0')?.getAttribute('href')).toBe(updateHref);
    act(() => root.unmount());
    document.body.innerHTML = '';
  }
  const root = renderShell('#/p/p1/lead', { updateTo: null });
  expect(dock().map((button) => button.getAttribute('aria-label'))).toEqual(DOCK);
  expect(find('[data-settings-dock]').querySelector('.bg-primary')).toBeNull();
  expect(links(document.body)).toHaveLength(0);
  act(() => root.unmount());
});

test('a dock icon is named by a tooltip on focus, opens its area over the page keeping its parameters, and another icon switches in place while the open one toggles closed', () => {
  const root = renderShell('#/p/p1/lead?chat=c1');
  act(() => dock()[0]?.focus());
  expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('General');
  const length = window.history.length;
  click(dock()[3] as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1&settings=workflows');
  expect(window.history.length).toBe(length + 1);
  // the entry says the owner opened it, so closing steps Back over it instead of stacking another copy of the page
  expect(window.history.state).toEqual({ relaySettingsPushed: true });
  act(() => root.unmount());
  document.body.innerHTML = '';

  window.history.replaceState(null, '', '#/p/p1/lead?chat=c1&settings=server.updates'); // a link that arrived with Settings open
  const open = renderShell('#/p/p1/lead?chat=c1&settings=server.updates');
  expect(dock().map((button) => button.getAttribute('aria-expanded'))).toEqual(['false', 'false', 'false', 'false', 'true']);
  expect(dock()[4]?.className).toContain('text-primary');
  const opened = window.history.length;
  click(dock()[1] as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1&settings=subscriptions');
  click(dock()[4] as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1');
  expect(window.history.length).toBe(opened);
  act(() => open.unmount());
});

test('the version line opens Updates in place when Settings is already open; offline the dock is disabled, named so, undotted, and the update is no link', () => {
  const root = renderShell('#/home?settings=general');
  click(links(document.body)[0] as HTMLElement);
  expect(window.location.hash).toBe('#/home?settings=server.updates');
  act(() => root.unmount());
  document.body.innerHTML = '';

  const offline = renderShell('#/home', { offline: true });
  expect(dock().map((button) => [button.disabled, button.getAttribute('aria-label')])).toEqual(DOCK.map((name) => [true, `${name}, unavailable while offline`]));
  expect(find('[data-settings-dock]').querySelector('.bg-primary')).toBeNull();
  expect(links(document.body)).toHaveLength(0);
  expect(find('[aria-live="polite"]').textContent).toBe('Offline');
  act(() => offline.unmount());
});

test('the current branch shows all project pages and supports a contextual slide-over', () => {
  const root = renderShell('#/p/p1/work', { unread: new Set<ProjectScreen>(['triggers']) });
  const rail = find('nav[aria-label="Navigation"]');
  const pages = find('[aria-current="page"]', rail).parentElement!;
  expect(buttons(pages).map(button => button.textContent)).toEqual(['Lead', 'Work', 'Releases', 'Preview', 'Triggers', 'Documents', 'Efficiency', 'Project settings']);
  expect(find('[aria-current="page"]', rail).textContent).toBe('Work');
  expect(buttons(rail).filter((button) => dots(button, 'Unread') > 0).map((button) => button.textContent)).toEqual(['Triggers']);
  expect(find('[aria-current] svg', rail).getAttribute('class')).toContain('text-primary');
  expect(buttons(pages).every(button => button.classList.contains('h-7') && button.querySelector('svg[fill="currentColor"]'))).toBe(true);
  expect(document.querySelector('nav[aria-label="Primary navigation"]')).toBeNull();

  click(buttons(rail).find((button) => button.textContent === 'Efficiency') ?? rail);
  expect(window.location.hash).toBe('#/p/p1/efficiency');

  click(buttons(document.body).find((button) => button.textContent === 'Details') ?? document.body);
  expect(find('[role="dialog"]').textContent).toContain('Its plan');
  act(() => root.unmount());
});

test('logo returns Home, sibling branches expand independently and the tree stays folded across mounts', () => {
  const root = renderShell('#/p/p1/work');
  expect(find('[aria-label="3 active"]').textContent).toBe('3');
  click(find('[aria-label="Expand TikTok"]'));
  expect(find('[aria-label="Collapse Relay"]').getAttribute('aria-expanded')).toBe('true');
  click(buttons(find('nav')).filter(button => button.textContent === 'Work')[1]!);
  expect(window.location.hash).toBe('#/p/p2/work');
  click(find('[aria-label="Collapse project tree"]'));
  expect(document.querySelector('nav')).toBeNull();
  act(() => root.unmount());
  const folded = renderShell('#/p/p2/work');
  click(find('[aria-label="Expand project tree"]'));
  expect(find('[aria-label="Collapse TikTok"]').getAttribute('aria-expanded')).toBe('true');
  const home = find('button[aria-label="Home"]');
  expect(home.querySelector('svg[viewBox="0 0 100 100"]')).toBeTruthy();
  click(home);
  expect(window.location.hash).toBe('#/home');
  act(() => folded.unmount());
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
  expect(find('[aria-current="page"]', drawer).textContent).toBe('Work');
  expect(find('[aria-current]', drawer).classList.contains('min-h-11')).toBe(true);
  expect(drawer.textContent).toContain('v3.20.0');
  click(buttons(drawer).find((button) => button.textContent === 'Documents') as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/documents');
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  click(menu);
  click(find('button[aria-label="Home"]', find('[role="dialog"]')));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(opened).toHaveBeenCalledTimes(1);

  click(menu);
  const reopened = find('[role="dialog"]');
  const phoneDock = dock(reopened);
  expect(phoneDock.map((button) => button.getAttribute('aria-label'))).toEqual([...DOCK.slice(0, 4), 'Server & Updates, update available']);
  expect(phoneDock.every((button) => button.className.includes('size-11'))).toBe(true);
  expect(find('[data-settings-dock]', reopened).className).not.toContain('pointer-events-auto');
  act(() => phoneDock[4]?.focus());
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  click(phoneDock[2] as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/work?settings=connections');
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  click(menu);
  const update = find('a[aria-label="v3.20.0, Update to v3.21.0"]', find('[role="dialog"]'));
  expect(update.classList.contains('min-h-11')).toBe(true);
  expect(update.classList.contains('min-w-11')).toBe(true);
  expect(update.textContent).toBe('v3.20.0');
  click(update);
  expect(window.location.hash).toBe('#/p/p1/work?settings=server.updates');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => root.unmount());
});

test('on a phone Home has the menu button and no chip, with Search and projects in the drawer', () => {
  stubPhone();
  const root = renderShell('#/home', { updateTo: null });
  const header = find('header');
  expect(header.querySelector('button[aria-label^="Switch project"]')).toBeNull();
  expect(dots(find('button[aria-label="Open navigation"]', header), 'Needs attention')).toBe(0);
  click(find('button[aria-label="Open navigation"]', header));
  expect(find('[role="dialog"]').textContent).toContain('Your projects');
  expect(find('[role="dialog"] [aria-label="Quick switcher"]')).toBeTruthy();
  act(() => root.unmount());
});

test('the drawer does not reopen after closing via navigation or widening to desktop', () => {
  const setPhone = stubPhone();
  const root = renderShell('#/p/p1/work');
  click(find('button[aria-label="Open navigation"]'));
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  setPhone(false);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  setPhone(true);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => root.unmount());
});
