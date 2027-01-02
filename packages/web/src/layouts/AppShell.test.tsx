// @vitest-environment jsdom
import { PARITY_VIEW } from '@relay-v3/contract/testing';
import { act, useState, type ComponentProps, type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { DrillPage } from '../components/relay/Mobile';
import { PageHeader } from '../components/relay/Shell';
import { MasterDetail, Rail, RailItem } from '../components/relay/Templates';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { AppShell } from './AppShell';
import { closeSettings, currentLocation, navigate, openSettings, useLocation, type AppLocation } from './nav';

const WORK_LOC: AppLocation = { kind: 'project', projectId: 'p1', screen: 'work', params: new URLSearchParams(), settings: null };
const HOME_LOC: AppLocation = { kind: 'home', params: new URLSearchParams(), settings: null };

function setPhone(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
}

interface ShellOptions {
  location?: AppLocation;
  projectTitle?: string | null;
  projectChoices?: ComponentProps<typeof AppShell>['projectChoices'];
  onOpenQuickSwitcher?: (() => void) | undefined;
  updateTo?: string | null;
  attention?: ComponentProps<typeof AppShell>['attention'];
  onReload?: (() => void) | null;
  offline?: boolean;
  version?: string | null;
}

function renderShell(children: ReactNode, extra: ShellOptions = {}) {
  const hasQuickSwitcher = Object.hasOwn(extra, 'onOpenQuickSwitcher');
  return renderOnWire(
    <AppShell
      location={extra.location ?? WORK_LOC}
      projectTitle={extra.projectTitle === undefined ? 'Relay v3' : extra.projectTitle}
      projectChoices={extra.projectChoices ?? {
        projects: [{ projectId: 'p1', engine: 'cold', summary: { title: 'Relay v3', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } }],
        error: null,
      }}
      onOpenQuickSwitcher={hasQuickSwitcher ? extra.onOpenQuickSwitcher : () => undefined}
      version={extra.version === undefined ? '3.40.0' : extra.version}
      updateTo={extra.updateTo ?? null}
      attention={extra.attention}
      onReload={extra.onReload ?? null}
      offline={extra.offline ?? false}
    >
      {children}
    </AppShell>,
  );
}

const topBar = () => document.querySelector('header') as HTMLElement;
const buttonsByLabel = (label: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).filter((el) => el.getAttribute('aria-label') === label);
const clickButton = (el: HTMLButtonElement | undefined) => {
  if (!el) throw new Error('Expected button to be mounted');
  act(() => el.click());
};

function openProjectDrawer(extra: ShellOptions = {}) {
  setPhone(true);
  renderShell(null, extra);
  clickButton(buttonsByLabel('Open navigation', topBar())[0]);
}

beforeAll(() => {
  // jsdom has no layout: Radix tooltip only needs ResizeObserver to exist.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  window.location.hash = '#/p/p1/work';
  setPhone(true);
});

afterEach(() => {
  unmountPages();
  window.location.hash = '';
  delete (window as Partial<Window>).matchMedia;
});

test('mobile top-level page shows Open navigation without a duplicate Switch project chip, and DrillPage swaps it for Back in one bar', () => {
  function Switchable() {
    const [drilled, setDrilled] = useState(false);
    if (!drilled) {
      return (
        <>
          <PageHeader title="Work" />
          <button type="button" onClick={() => setDrilled(true)}>Open milestone</button>
        </>
      );
    }
    return (
      <DrillPage title="Milestone 143" backLabel="Roadmap" backTo="#/p/p1/work" meta={<span>Active</span>}>
        <p>Milestone body</p>
      </DrillPage>
    );
  }
  renderShell(<Switchable />);
  expect(buttonsByLabel('Open navigation', topBar())).toHaveLength(1);
  expect(topBar().querySelector('button[aria-label^="Switch project"]')).toBeNull();
  expect(topBar().textContent).toContain('Work');

  clickButton(Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Open milestone'));
  expect(buttonsByLabel('Open navigation', topBar())).toHaveLength(0);
  expect(buttonsByLabel('Back to Roadmap', topBar())).toHaveLength(1);
  expect(buttonsByLabel('Back to Roadmap')).toHaveLength(1);
  expect(topBar().textContent).toContain('Milestone 143');
  expect(topBar().textContent).toContain('Active');

  clickButton(buttonsByLabel('Back to Roadmap', topBar())[0]);
  expect(window.location.hash).toBe('#/p/p1/work');
});

test('mobile MasterDetail inside AppShell swaps Open navigation for Back in TopBar with no second DrillBar', () => {
  let backCalls = 0;
  function Browser() {
    const [selected, setSelected] = useState<string | null>(null);
    const [tag, setTag] = useState('initial');
    const rail = (
      <Rail label="Triggers">
        <RailItem selected={selected === 't1'} onClick={() => { setSelected('t1'); setTag('updated'); }}>
          Nightly check
        </RailItem>
      </Rail>
    );
    return (
      <MasterDetail
        rail={rail}
        phoneDetail={{
          open: selected !== null,
          backLabel: 'Triggers',
          onBack: () => {
            if (tag === 'updated') backCalls += 1;
            setSelected(null);
          },
        }}
      >
        <p>Detail content</p>
      </MasterDetail>
    );
  }
  renderShell(<Browser />);
  expect(buttonsByLabel('Open navigation', topBar())).toHaveLength(1);

  clickButton(document.querySelector<HTMLButtonElement>('[role="option"]') ?? undefined);
  expect(buttonsByLabel('Open navigation', topBar())).toHaveLength(0);
  expect(buttonsByLabel('Back to Triggers', topBar())).toHaveLength(1);
  expect(buttonsByLabel('Back to Triggers')).toHaveLength(1);

  clickButton(buttonsByLabel('Back to Triggers', topBar())[0]);
  expect(backCalls).toBe(1);
  expect(buttonsByLabel('Open navigation', topBar())).toHaveLength(1);
});

test('mobile NavDrawer hides ⌘K on quick switcher, keeps drawer close and search targets, and routes SettingsDock buttons', () => {
  let quickSwitcherCalls = 0;
  renderShell(<PageHeader title="Work" />, { updateTo: '3.41.0', onOpenQuickSwitcher: () => { quickSwitcherCalls += 1; } });
  const menuBtn = buttonsByLabel('Open navigation', topBar())[0]!;
  expect(menuBtn.querySelector('[aria-label="Needs attention"]')).not.toBeNull();
  clickButton(menuBtn);

  const drawer = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(drawer).not.toBeNull();

  const strip = drawer.querySelector<HTMLElement>('[data-slot="context-switcher-strip"]')!;
  expect(strip).not.toBeNull();
  const quickSwitcher = strip.querySelector<HTMLButtonElement>('button[aria-label="Quick switcher"]')!;
  expect(quickSwitcher.querySelector('svg.lucide-search')).not.toBeNull();
  expect(quickSwitcher.querySelector('kbd')).toBeNull();
  expect(quickSwitcher.getAttribute('aria-haspopup')).toBe('dialog');
  expect(drawer.querySelector('button[aria-label="Close navigation"]')).not.toBeNull();

  const dock = drawer.querySelector<HTMLElement>('[role="toolbar"][aria-label="System settings"]')!;
  const dockButtons = Array.from(dock.querySelectorAll<HTMLButtonElement>('button[data-settings-section]'));
  expect(dockButtons.map((btn) => btn.textContent?.trim())).toEqual(['General', 'Accounts', 'Workers', 'Workflows', 'Server']);
  expect(dockButtons.map((btn) => btn.getAttribute('aria-label'))).toEqual([
    'General',
    'Accounts & Connections',
    'Workers',
    'Workflows',
    'Server & Updates',
  ]);
  expect(dockButtons[4]!.querySelector('span[aria-hidden="true"]')).toBeNull();

  clickButton(quickSwitcher);
  expect(quickSwitcherCalls).toBe(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  clickButton(buttonsByLabel('Open navigation', topBar())[0]);
  clickButton(Array.from(document.querySelectorAll<HTMLButtonElement>('[role="toolbar"][aria-label="System settings"] button[data-settings-section]'))[1]);
  expect(window.location.hash).toBe('#/p/p1/work?settings=subscriptions');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test('VersionLine puts the update dot and desktop tooltip on the version link without dotting the Server dock icon', async () => {
  setPhone(false);
  renderShell(<PageHeader title="Work" />, { updateTo: '3.41.0' });
  const serverBtn = document.querySelector<HTMLButtonElement>('[data-settings-dock] button[data-settings-section="server"]')!;
  expect(serverBtn.getAttribute('aria-label')).toBe('Server & Updates');
  expect(serverBtn.querySelector('span[aria-hidden="true"]')).toBeNull();

  const link = document.querySelector<HTMLAnchorElement>('footer a')!;
  expect(link.textContent).toBe('v3.40.0');
  expect(link.getAttribute('href')).toBe('#/p/p1/work?settings=server.updates');
  expect(link.getAttribute('aria-label')).toBe('v3.40.0, Update to v3.41.0');
  expect(link.hasAttribute('title')).toBe(false);
  expect(link.querySelector('span[aria-hidden="true"].bg-primary')).not.toBeNull();

  act(() => { link.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' })); });
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  const tooltip = document.querySelector<HTMLElement>('[data-slot="tooltip-content"]')!;
  expect(tooltip.textContent).toBe('Update to v3.41.0');
  expect(tooltip.getAttribute('data-side')).toBe('top');

  act(() => { link.click(); });
  expect(window.location.hash).toBe('#/p/p1/work?settings=server.updates');
});

test('VersionLine omits the desktop tooltip on mobile and hides the update dot when current or offline', async () => {
  window.location.hash = '#/p/p1/work';
  setPhone(true);
  renderShell(<PageHeader title="Work" />, { updateTo: '3.41.0' });
  clickButton(buttonsByLabel('Open navigation', topBar())[0]);
  const mobileLink = document.querySelector<HTMLAnchorElement>('footer a')!;
  expect(mobileLink.textContent).toBe('v3.40.0');
  expect(mobileLink.getAttribute('title')).toBe('Update to v3.41.0');
  expect(mobileLink.querySelector('span[aria-hidden="true"].bg-primary')).not.toBeNull();
  act(() => { mobileLink.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' })); });
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
  // The link lands once the open drawer's own history entry has been stepped off.
  await act(async () => {
    const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
    mobileLink.click();
    await popped;
  });
  expect(window.location.hash).toBe('#/p/p1/work?settings=server.updates');
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  unmountPages();
  setPhone(false);
  renderShell(<PageHeader title="Work" />, { updateTo: null });
  expect(document.querySelector('footer a')).toBeNull();
  expect(document.querySelector('footer .bg-primary')).toBeNull();

  unmountPages();
  renderShell(<PageHeader title="Work" />, { updateTo: '3.41.0', offline: true });
  expect(document.querySelector('footer a')).toBeNull();
  expect(document.querySelector('footer .bg-primary')).toBeNull();
  const offlineVersion = document.querySelector<HTMLElement>('footer [aria-disabled="true"]')!;
  expect(offlineVersion.textContent).toBe('v3.40.0');
  expect(offlineVersion.getAttribute('title')).toBe('Update to v3.41.0');
});

test('sidebar footer renders a standalone single-line reload pill when online with onReload, and reverts to status · version otherwise', () => {
  setPhone(false);
  let reloads = 0;
  const onReload = () => {
    reloads += 1;
  };

  renderShell(<PageHeader title="Work" />, { onReload });
  const footer = document.querySelector('footer') as HTMLElement;
  const reloadBtn = footer.querySelector<HTMLButtonElement>(':scope > button.rounded-full');
  expect(reloadBtn).not.toBeNull();
  expect(reloadBtn?.textContent).toBe('Reload for v3.40.0');
  expect(reloadBtn?.className).toContain('whitespace-nowrap');
  expect(reloadBtn?.querySelector('span')?.className).toContain('truncate');
  expect(footer.textContent).not.toContain('Connected');
  expect(footer.querySelector('[role="status"]')).toBeNull();
  expect(footer.querySelector('.break-all')).toBeNull();
  clickButton(reloadBtn ?? undefined);
  expect(reloads).toBe(1);

  unmountPages();
  renderShell(<PageHeader title="Work" />, { onReload, offline: true });
  const offlineFooter = document.querySelector('footer') as HTMLElement;
  expect(offlineFooter.querySelector(':scope > button.rounded-full')).toBeNull();
  expect(offlineFooter.textContent).toContain('Offline');
  expect(offlineFooter.textContent).toContain('v3.40.0');
  expect(offlineFooter.querySelector('.break-all')).toBeNull();

  unmountPages();
  renderShell(<PageHeader title="Work" />);
  const onlineFooter = document.querySelector('footer') as HTMLElement;
  expect(onlineFooter.querySelector(':scope > button.rounded-full')).toBeNull();
  expect(onlineFooter.textContent).toContain('Connected');
  expect(onlineFooter.textContent).toContain('v3.40.0');
  expect(onlineFooter.querySelector('.break-all')).toBeNull();
});

test('ContextSwitcher renders the desktop segmented strip, leading-check menu for active project or Home, and semantic status counts', () => {
  setPhone(false);
  let quickSwitcherCalls = 0;
  const projectChoices = {
    projects: [
      { projectId: 'p1', engine: 'active' as const, summary: { title: 'Relay v3', active: 4, queued: 0, releaseReady: 2, updatedAt: 3 } },
      { projectId: 'p2', iconUrl: '/api/projects/p2/icon?v=a', engine: 'active' as const, summary: { title: 'Docs Site', active: 2, queued: 0, releaseReady: 0, updatedAt: 2 } },
      { projectId: 'p3', engine: 'cold' as const, summary: { title: 'Idle App', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } },
    ],
    error: null,
  };

  const attention = new Map([['p1', { high: 3, stale: false, unknown: false }], ['p2', { high: 0, stale: false, unknown: false }]]);
  renderShell(<PageHeader title="Work" />, { attention, projectChoices, onOpenQuickSwitcher: () => { quickSwitcherCalls += 1; } });
  const strip = document.querySelector<HTMLElement>('[data-desktop-sidebar] [data-slot="context-switcher-strip"]')!;
  expect(strip).not.toBeNull();

  const trigger = strip.querySelector<HTMLButtonElement>('button[aria-label="Switch project: Relay v3"]')!;
  expect(trigger.querySelector('[aria-hidden]')!.textContent).toBe('R');
  expect(trigger.getAttribute('aria-haspopup')).toBe('menu');

  const searchBtn = strip.querySelector<HTMLButtonElement>('button[aria-label="Quick switcher"]')!;
  expect(searchBtn.querySelector('svg.lucide-search')).not.toBeNull();
  expect(searchBtn.querySelector('kbd')!.textContent).toBe('⌘K');
  expect(searchBtn.disabled).toBe(false);
  clickButton(searchBtn);
  expect(quickSwitcherCalls).toBe(1);

  clickButton(trigger);
  const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="Projects"]')!;
  expect(menu).not.toBeNull();
  expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(2);

  const rows = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  expect(rows.map((row) => row.textContent?.trim())).toEqual(['Home', 'RRelay v33 high priority', 'Docs Site2', 'IIdle App', 'Add project']);
  const icon = rows[2]!.querySelector('img')!;
  expect(icon.getAttribute('src')).toBe('/api/projects/p2/icon?v=a');
  // an image that fails to load gives way to the initial
  act(() => void icon.dispatchEvent(new Event('error')));
  expect(rows[2]!.textContent).toBe('DDocs Site2');
  expect(rows.filter((row) => row.getAttribute('aria-current') === 'page')).toEqual([rows[1]]);
  expect(rows.filter((row) => row.hasAttribute('aria-current'))).toEqual([rows[1]]);

  const activeCheck = rows[1]!.querySelector('svg.lucide-check')!;
  const activeTile = rows[1]!.querySelector('[aria-hidden]:not(svg)')!;
  const waitingBadge = Array.from(rows[1]!.querySelectorAll('span')).find((each) => each.textContent === '3 high priority')!;
  expect(activeCheck).not.toBeNull();
  expect(activeCheck.compareDocumentPosition(activeTile) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(activeCheck.compareDocumentPosition(waitingBadge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  const activeBadge = rows[2]!.querySelector('[aria-label="2 active"]')!;
  expect(activeBadge.querySelector('[data-tone="building"]')).not.toBeNull();
  expect(rows[2]!.querySelector('svg.lucide-check')).toBeNull();

  expect(rows[3]!.querySelector('[data-tone]')).toBeNull();
  expect(rows[0]!.querySelector('svg.lucide-check')).toBeNull();

  clickButton(rows[2]);
  expect(window.location.hash).toBe('#/p/p2/lead');
  expect(document.querySelector('[aria-label="Projects"]')).toBeNull();

  clickButton(buttonsByLabel('Switch project: Relay v3')[0]);
  clickButton(Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Projects"] [role="menuitem"]'))[0]);
  expect(window.location.hash).toBe('#/home');

  // the trigger shows the open project's own icon
  unmountPages();
  renderShell(<PageHeader title="Work" />, { projectChoices, projectTitle: 'Docs Site', location: { ...WORK_LOC, projectId: 'p2' } });
  expect(buttonsByLabel('Switch project: Docs Site')[0]!.querySelector('img')?.getAttribute('src')).toBe('/api/projects/p2/icon?v=a');
});

test('ContextSwitcher supports ArrowDown/ArrowUp/Home/End navigation, disables Search when unavailable, and renders loading/empty/error states', () => {
  setPhone(false);
  const projectChoices = {
    projects: [
      { projectId: 'p1', engine: 'active' as const, summary: { title: 'Relay v3', active: 1, queued: 0, releaseReady: 0, updatedAt: 2 } },
      { projectId: 'p2', engine: 'cold' as const, summary: { title: 'Docs Site', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } },
    ],
    error: null,
  };

  renderShell(<PageHeader title="Work" />, { projectChoices, onOpenQuickSwitcher: undefined });
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="Quick switcher"]')?.disabled).toBe(true);

  clickButton(buttonsByLabel('Switch project: Relay v3')[0]);
  const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="Projects"]')!;
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  expect(document.activeElement).toBe(items[1]);

  const press = (key: string) => act(() => {
    menu.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
  press('ArrowDown');
  expect(document.activeElement).toBe(items[2]);
  press('End');
  expect(document.activeElement).toBe(items[3]);
  press('ArrowDown');
  expect(document.activeElement).toBe(items[0]);
  press('ArrowUp');
  expect(document.activeElement).toBe(items[3]);
  press('Home');
  expect(document.activeElement).toBe(items[0]);

  unmountPages();
  renderShell(<PageHeader title="Work" />, { projectChoices: { projects: null, error: null } });
  clickButton(buttonsByLabel('Switch project: Relay v3')[0]);
  const loadingMenu = document.querySelector<HTMLElement>('[role="menu"][aria-label="Projects"]')!;
  expect(loadingMenu.getAttribute('aria-busy')).toBe('true');
  expect(loadingMenu.querySelector('[role="status"][aria-label="Loading projects"]')).not.toBeNull();

  unmountPages();
  openProjectDrawer({ projectChoices: { projects: [], error: null } });
  clickButton(buttonsByLabel('Switch project: Relay v3')[0]);
  const emptyMenu = document.querySelector<HTMLElement>('[role="menu"][aria-label="Projects"]')!;
  expect(emptyMenu.querySelector('[role="status"]')?.textContent).toContain('No projects yet');

  unmountPages();
  openProjectDrawer({ projectChoices: { projects: null, error: 'Server unreachable' } });
  clickButton(buttonsByLabel('Switch project: Relay v3')[0]);
  const errorMenu = document.querySelector<HTMLElement>('[role="menu"][aria-label="Projects"]')!;
  const alert = errorMenu.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Couldn't load projects");
  expect(alert?.textContent).not.toContain('Server unreachable');
});

/** The sidebar's section headings and rows, in order. */
const navRows = () => Array.from(document.querySelectorAll('nav h2, nav button, nav hr')).map((el) => (el.tagName === 'HR' ? '---' : el.textContent));
const SIDEBAR = ['Build', 'Lead', 'Prototypes', 'Work', 'Code', 'Releases', 'Preview', 'Project', 'Documents', 'Triggers', 'Efficiency', 'Project settings'];

test('sidebar and drawer group the project pages under Build and Project headings, with Code in every project', () => {
  setPhone(false);
  renderShell(<PageHeader title="Work" />);
  expect(navRows()).toEqual(SIDEBAR);

  unmountPages();
  openProjectDrawer();
  expect(navRows()).toEqual(SIDEBAR);
});

test('top-level-prototypes-nav: the sidebar opens the Prototypes page in one click', async () => {
  setPhone(false);
  renderShell(<div />);
  clickButton(Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Prototypes'));
  await act(() => vi.waitFor(() => expect(window.location.hash).toBe('#/p/p1/prototypes')));
});

test('the open page is marked with a raised pill and icon colour, with no left accent bar', () => {
  setPhone(false);
  renderShell(<PageHeader title="Work" />);
  const active = document.querySelector('nav button[aria-current="page"]')!;
  expect(active.textContent).toBe('Work');
  expect(active.classList).toContain('bg-secondary');
  expect([...active.classList].filter((name) => name.startsWith('before:'))).toEqual([]);
  expect(active.querySelector('svg')!.classList).toContain('text-primary');
});

test('the desktop sidebar floats its pages and full-pill settings dock in one card; the phone dock keeps labelled touch buttons', () => {
  setPhone(false);
  renderShell(<PageHeader title="Work" />);
  const card = document.querySelector('[data-desktop-sidebar] [data-slot="sidebar-card"]')!;
  expect(card.querySelector('nav')).not.toBeNull();
  const dock = card.querySelector('footer [data-settings-dock]')!;
  expect(dock.classList).toContain('rounded-full');
  for (const button of dock.querySelectorAll('button')) expect(button.classList).toContain('rounded-full');

  unmountPages();
  setPhone(true);
  renderShell(<PageHeader title="Work" />);
  clickButton(buttonsByLabel('Open navigation', topBar())[0]);
  const buttons = [...document.querySelectorAll('[role="dialog"] [data-settings-dock] button')];
  expect(buttons).toHaveLength(5);
  for (const button of buttons) {
    expect(button.classList).toContain('touch-target');
    expect(button.classList).not.toContain('rounded-full');
  }
});

function renderProjectInbox() {
  setPhone(false);
  const projects = PARITY_VIEW.projects.map(({ projectId }) => ({
    projectId, engine: 'cold' as const, summary: { title: projectId, active: 0, queued: 0, releaseReady: 0, updatedAt: 1 },
  }));
  window.history.replaceState(null, '', '#/p/p-a/work');
  function Workspace() {
    return (
      <AppShell location={useLocation()} projectTitle="Relay v3" projectChoices={{ projects, error: null }}
        attention={undefined} version={null} updateTo={null}>
        <PageHeader title="Work" />
      </AppShell>
    );
  }
  return renderOnWire(<Workspace />);
}

test('waiting items show a count in TopBar without a project banner below it', async () => {
  const wire = renderProjectInbox();
  await wire.show('globalInbox', PARITY_VIEW);
  expect(buttonsByLabel('Inbox, 7 waiting', topBar())).toHaveLength(1);
  expect(document.body.textContent).not.toContain('waiting in Relay v3');
});

test('the Inbox opens across projects and follows navigation and live updates', async () => {
  const wire = renderProjectInbox();
  const dialog = () => document.querySelector('[role="dialog"]');
  const titles = () => Array.from(dialog()!.querySelectorAll('h4'), row => row.textContent);
  await wire.show('globalInbox', PARITY_VIEW);
  clickButton(buttonsByLabel('Inbox, 7 waiting', topBar())[0]);
  expect(dialog()?.getAttribute('data-side')).toBe('right');
  expect(titles()).toHaveLength(7);
  const sliceId = '11111111-1111-4111-8111-111111111111';
  const project = PARITY_VIEW.projects[0]!;
  await wire.show('globalInbox', { ...PARITY_VIEW, projects: [
    { ...project, items: project.items.map(item => item.kind === 'slice' ? { ...item, sliceId, entityId: sliceId } : item) },
    PARITY_VIEW.projects[1],
  ] });
  clickButton(Array.from(dialog()!.querySelectorAll('button')).find(button => button.textContent === 'Open'));
  expect(wire.calls('roadmap.item')).toEqual([{ target: 'slice', sliceId }]);
  expect(dialog()?.querySelector('[aria-label="Loading slice"]')).toBeTruthy();
  expect(window.location.hash).toBe('#/p/p-a/work');
  // Settings opened over the page hide the slice, and closing them brings it back.
  act(() => openSettings('subscriptions'));
  expect(dialog()).toBeNull();
  act(() => navigate('#/p/p-a/work?settings=workflows', { replace: true }));
  act(() => closeSettings(currentLocation()));
  await act(() => vi.waitFor(() => expect(window.location.hash).toBe('#/p/p-a/work')));
  expect(dialog()?.querySelector('[aria-label="Loading slice"]')).toBeTruthy();
  // Leaving the page closes the slice for good, so returning does not reopen it.
  act(() => navigate('#/p/p-a/preview'));
  expect(dialog()).toBeNull();
  act(() => navigate('#/p/p-a/work'));
  expect(dialog()).toBeNull();
  clickButton(buttonsByLabel('Inbox, 7 waiting', topBar())[0]);
  const openPreview = () => {
    clickButton(buttonsByLabel('Open: Preview stopped working')[0]);
    clickButton(Array.from(dialog()!.querySelectorAll('button')).find(button => button.textContent === 'Open preview'));
    expect(window.location.hash).toBe('#/p/p-a/preview');
    expect(dialog()).toBeNull();
    clickButton(buttonsByLabel('Inbox, 7 waiting', topBar())[0]);
  };
  openPreview();
  expect(titles()).toHaveLength(7);
  await wire.show('globalInbox', { projects: [PARITY_VIEW.projects[1]] });
  expect(titles()).toEqual(['Ship the plan?', 'Check the deploy']);
  clickButton(buttonsByLabel('Close')[0]);
  expect(buttonsByLabel('Inbox, 2 waiting', topBar())).toHaveLength(1);
});

test('desktop Home drops the sidebar for the command bar: settings links, connection, update and offline states', () => {
  setPhone(false);
  window.location.hash = '#/home';
  let searches = 0;
  renderShell(<p>Home body</p>, { location: HOME_LOC, onOpenQuickSwitcher: () => { searches += 1; } });
  expect(document.querySelector('[data-desktop-sidebar]')).toBeNull();
  const links = () => Array.from(topBar().querySelectorAll<HTMLButtonElement>('button[data-settings-section]'));
  expect(links().map((link) => link.textContent)).toEqual(['General', 'Accounts & Connections', 'Workers', 'Workflows', 'Server & Updates']);
  expect(topBar().textContent).toContain('Connected · v3.40.0');
  expect(topBar().querySelector('[aria-label="Update available"]')).toBeNull();
  clickButton(buttonsByLabel('Search projects and commands')[0]);
  expect(searches).toBe(1);
  clickButton(links()[1]);
  expect(window.location.hash).toBe('#/home?settings=subscriptions');
  clickButton(Array.from(topBar().querySelectorAll('button')).find((each) => each.textContent === 'Add project'));
  expect(window.location.hash).toBe('#/home?add=1');

  unmountPages();
  window.location.hash = '#/home';
  renderShell(null, { location: HOME_LOC, updateTo: '3.41.0' });
  expect(links()[4]!.querySelector('[aria-label="Update available"]')).not.toBeNull();
  clickButton(Array.from(topBar().querySelectorAll('button')).find((each) => each.textContent === 'v3.40.0 · Update to v3.41.0'));
  expect(window.location.hash).toBe('#/home?settings=server.updates');

  unmountPages();
  renderShell(null, { location: HOME_LOC, updateTo: '3.41.0', offline: true });
  expect(topBar().textContent).toContain('Offline · v3.40.0');
  expect(topBar().textContent).not.toContain('Update to');
  expect(links().every((link) => link.disabled)).toBe(true);
  expect(Array.from(topBar().querySelectorAll('button')).find((each) => each.textContent === 'Add project')?.disabled).toBe(true);
});

test('phone Home has no menu or drawer: brand, title, search, add and Quick task, with reload or update only when due', () => {
  window.location.hash = '#/home';
  renderShell(null, { location: HOME_LOC });
  expect(buttonsByLabel('Open navigation')).toHaveLength(0);
  expect(document.querySelector('[role="dialog"], footer')).toBeNull();
  expect(topBar().querySelector('h1')?.textContent).toBe('Home');
  clickButton(buttonsByLabel('Inbox', topBar())[0]);
  expect(document.querySelector('[role="dialog"]')?.getAttribute('data-side')).toBe('bottom');
  clickButton(buttonsByLabel('Close')[0]);
  expect(buttonsByLabel('Search', topBar())).toHaveLength(1);
  clickButton(buttonsByLabel('Add project', topBar())[0]);
  expect(window.location.hash).toBe('#/home?add=1');

  unmountPages();
  let reloads = 0;
  renderShell(null, { location: HOME_LOC, onReload: () => { reloads += 1; } });
  clickButton(Array.from(topBar().querySelectorAll('button')).find((each) => each.textContent === 'Reload for v3.40.0'));
  expect(reloads).toBe(1);

  unmountPages();
  renderShell(null, { location: HOME_LOC, updateTo: '3.41.0' });
  expect(topBar().textContent).toContain('Update to v3.41.0');
});
