// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { PageHeader } from '../components/relay/Shell';
import { Button } from '../ui/button';
import { AppShell } from './AppShell';
import { HeaderSlot } from './header-slot';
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

/** A software keyboard covering `covered` px of the screen (or pinch-zoomed by `scale`), as the visual viewport reports it. */
const stubViewport = (covered: number, scale?: number) =>
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: { height: scale ? (window.innerHeight - covered) / scale : window.innerHeight - covered, ...(scale !== undefined ? { scale } : {}), addEventListener: () => undefined, removeEventListener: () => undefined },
  });

/** The shell at `hash`, running v3.20.0, with a page that opens the slide-over. */
function shellAt(hash: string, { unread = new Set(), updateTo = '3.21.0', children = <OpensSlideOver />, closeHref = '#/home' }: ShellOptions = {}) {
  return (
    <SlideOverProvider>
      <AppShell location={parseHash(hash)} contextSwitcher={<div>Context switcher</div>} projectTitle="Relay" unreadScreens={unread} version="3.20.0" updateTo={updateTo} settingsCloseHref={closeHref}>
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
  Reflect.deleteProperty(window, 'visualViewport');
});

test('the top bar holds the brand column, the screens\' slot and only the Settings gear, which toggles Settings and is dotted while an update waits', () => {
  for (const [hash, to] of [['#/home', '#/settings/general'], ['#/p/p1/work', '#/settings/general?from=p1'], ['#/settings/workflows?from=p1', '#/p/p1/lead']] as const) {
    const root = renderShell(hash, { closeHref: '#/p/p1/lead' });
    const header = find('header');
    expect(header.textContent).toContain('Context switcher');
    expect(header.textContent).not.toMatch(/v?3\.2[01]\.0|Update/);
    const gear = find('button[aria-label="Settings"]', header);
    expect(header.lastElementChild).toBe(gear);
    expect(gear.getAttribute('aria-pressed')).toBe(String(hash.startsWith('#/settings')));
    expect(dots(gear, 'Update available')).toBe(1);
    click(gear);
    expect(window.location.hash).toBe(to);
    act(() => root.unmount());
    document.body.innerHTML = '';
  }
  const root = renderShell('#/p/p1/lead', { updateTo: null });
  expect(dots(find('button[aria-label="Settings"]'), 'Update available')).toBe(0);
  act(() => root.unmount());
});

test('a desktop project has the flush eight-page rail with its version footer, and a contextual slide-over', () => {
  const root = renderShell('#/p/p1/work', { unread: new Set<ProjectScreen>(['triggers']) });
  const rail = find('nav[aria-label="Navigation"]');
  expect(rail.className).toContain('w-rail-nav');
  expect(buttons(rail).map((button) => button.textContent)).toEqual(['Lead', 'Work', 'Releases', 'Preview', 'Triggers', 'Documents', 'Efficiency', 'Project settings']);
  expect(find('[aria-current="page"]', rail).textContent).toBe('Work');
  expect(buttons(rail).filter((button) => dots(button, 'Unread') > 0).map((button) => button.textContent)).toEqual(['Triggers']);
  expect(rail.textContent).toContain('v3.20.0');
  expect(links(rail).find((link) => link.textContent === 'Update to v3.21.0')?.getAttribute('href')).toBe('#/settings/server?from=p1');
  expect(document.querySelector('nav[aria-label="Primary navigation"]')).toBeNull();
  expect(document.querySelector('button[aria-label="Open project menu"]')).toBeNull();
  expect(find('header > div').className).toContain('w-rail-nav');

  click(buttons(rail).find((button) => button.textContent === 'Efficiency') ?? rail);
  expect(window.location.hash).toBe('#/p/p1/efficiency');

  click(buttons(document.body).find((button) => button.textContent === 'Details') ?? document.body);
  expect(find('[role="dialog"]').textContent).toContain('Its plan');
  act(() => root.unmount());
});

test('Settings has the five-section rail with no Agents, keeping the project it was opened from; Home has no rail', () => {
  const root = renderShell('#/settings/workflows?from=p1');
  const rail = find('nav[aria-label="Settings"]');
  expect(rail.className).toContain('w-rail-nav');
  expect(buttons(rail).map((button) => button.textContent)).toEqual(['General', 'Subscriptions', 'Integrations', 'Workflows', 'Server & Updates']);
  expect(find('[aria-current="page"]', rail).textContent).toBe('Workflows');
  expect(dots(rail, 'Unread')).toBe(1);
  click(buttons(rail).find((button) => button.textContent === 'Server & Updates') ?? rail);
  expect(window.location.hash).toBe('#/settings/server?from=p1');
  act(() => root.unmount());
  document.body.innerHTML = '';

  const home = renderShell('#/home');
  expect(document.querySelector('nav')).toBeNull();
  expect(find('header > div').className).not.toContain('w-rail-nav');
  act(() => home.unmount());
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

test('on a phone a project has a Lead, Work, Releases and More tab bar instead of a drawer, and More lists the rest with the version', () => {
  stubPhone();
  const root = renderShell('#/p/p1/work', { unread: new Set<ProjectScreen>(['triggers']) });
  expect(document.querySelector('nav[aria-label="Navigation"]')).toBeNull();
  const bar = find('nav[aria-label="Primary navigation"]');
  expect(buttons(bar).map((button) => button.textContent)).toEqual(['Lead', 'Work', 'Releases', 'More']);
  expect(find('[aria-current="page"]', bar).textContent).toBe('Work');
  expect(dots(buttons(bar)[3] ?? bar, 'Unread')).toBe(1);
  expect(find('header').className).toContain('h-13');
  click(buttons(bar)[2] ?? bar);
  expect(window.location.hash).toBe('#/p/p1/releases');

  click(buttons(bar)[3] ?? bar);
  const sheet = find('[role="dialog"]');
  expect(sheet.getAttribute('data-side')).toBe('bottom');
  expect(sheet.textContent).toContain('Relay');
  const sheetRows = buttons(sheet).filter((button) => button.getAttribute('aria-label') !== 'Close');
  expect(sheetRows.map((button) => button.textContent)).toEqual(['Preview', 'Triggers', 'Documents', 'Efficiency', 'Project settings']);
  expect(sheetRows.filter((button) => dots(button, 'Unread') > 0).map((button) => button.textContent)).toEqual(['Triggers']);
  expect(sheet.textContent).toContain('v3.20.0');
  click(buttons(sheet).find((button) => button.textContent === 'Documents') ?? sheet);
  expect(window.location.hash).toBe('#/p/p1/documents');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => root.unmount());
});

test('the fourth tab names the page open from More, dropping its unread dot, and still opens More', () => {
  stubPhone();
  const root = renderShell('#/p/p1/settings', { unread: new Set<ProjectScreen>(['triggers']) });
  const bar = find('nav[aria-label="Primary navigation"]');
  const fourth = buttons(bar)[3] ?? bar;
  expect(fourth.textContent).toBe('Settings');
  expect(fourth.getAttribute('aria-current')).toBe('page');
  expect(dots(fourth, 'Unread')).toBe(0);
  click(fourth);
  expect(find('[role="dialog"]').querySelector('[aria-current="true"], [aria-current="page"]')?.textContent).toBe('Project settings');
  act(() => root.unmount());
});

test('the tab bar goes while the software keyboard is open, stays during pinch-zoom, and Home and Settings never have one', () => {
  stubPhone();
  stubViewport(300);
  const root = renderShell('#/p/p1/lead');
  expect(document.querySelector('nav[aria-label="Primary navigation"]')).toBeNull();
  act(() => root.unmount());
  document.body.innerHTML = '';
  Reflect.deleteProperty(window, 'visualViewport');
  stubViewport(40);
  const shown = renderShell('#/p/p1/lead');
  expect(document.querySelector('nav[aria-label="Primary navigation"]')).not.toBeNull();
  act(() => shown.unmount());
  document.body.innerHTML = '';
  Reflect.deleteProperty(window, 'visualViewport');
  stubViewport(0, 2);
  const zoomed = renderShell('#/p/p1/lead');
  expect(document.querySelector('nav[aria-label="Primary navigation"]')).not.toBeNull();
  act(() => zoomed.unmount());
  document.body.innerHTML = '';
  for (const hash of ['#/home', '#/settings/general']) {
    const other = renderShell(hash);
    expect(document.querySelector('nav')).toBeNull();
    act(() => other.unmount());
    document.body.innerHTML = '';
  }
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

test('More and Settings section pickers do not reopen after closing via navigation or widening past md', () => {
  const setPhone = stubPhone();
  const root = renderShell('#/p/p1/work');
  click(buttons(find('nav[aria-label="Primary navigation"]'))[3] ?? document.body);
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  act(() => root.render(shellAt('#/home')));
  act(() => root.render(shellAt('#/p/p1/work')));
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

test('a HeaderSlot portals into the top bar on a desktop, else shows its fallback in the page', () => {
  const page = (
    <HeaderSlot fallback={<p>Inline fallback</p>}>
      <button type="button">Slotted control</button>
    </HeaderSlot>
  );
  const root = renderShell('#/p/p1/work', { children: page });
  expect(find('main').textContent).not.toContain('Inline fallback');
  const slotted = buttons(find('header')).find((button) => button.textContent === 'Slotted control');
  expect(slotted).toBeDefined();
  expect(find('header > div').contains(slotted ?? null)).toBe(false);
  act(() => root.unmount());
  document.body.innerHTML = '';

  stubPhone();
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
