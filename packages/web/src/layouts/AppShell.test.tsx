// @vitest-environment jsdom
import { act, useState, type ComponentProps, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { DrillPage } from '../components/relay/Mobile';
import { PageHeader } from '../components/relay/Shell';
import { MasterDetail, Rail, RailItem } from '../components/relay/Templates';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { AppShell } from './AppShell';
import type { AppLocation } from './nav';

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
  updateTo?: string | null;
  onReload?: (() => void) | null;
  offline?: boolean;
  version?: string | null;
}

function renderShell(children: ReactNode, extra: ShellOptions = {}) {
  const root = pageRoot();
  act(() => {
    root.render(
      <AppShell
        location={extra.location ?? WORK_LOC}
        projectTitle={extra.projectTitle === undefined ? 'Relay v3' : extra.projectTitle}
        projectChoices={extra.projectChoices ?? {
          projects: [{ projectId: 'p1', engine: 'cold', summary: { title: 'Relay v3', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 } }],
          error: null,
        }}
        onOpenQuickSwitcher={() => undefined}
        version={extra.version === undefined ? '3.40.0' : extra.version}
        updateTo={extra.updateTo ?? null}
        onReload={extra.onReload ?? null}
        offline={extra.offline ?? false}
      >
        {children}
      </AppShell>,
    );
  });
  return root;
}

const topBar = () => document.querySelector('header') as HTMLElement;
const buttonsByLabel = (label: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).filter((el) => el.getAttribute('aria-label') === label);
const clickButton = (el: HTMLButtonElement | undefined) => {
  if (!el) throw new Error('Expected button to be mounted');
  act(() => el.click());
};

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

test('mobile NavDrawer hides ⌘K on quick switcher and shows short labeled SettingsDock buttons with full aria-labels and routing', () => {
  renderShell(<PageHeader title="Work" />, { updateTo: '3.41.0' });
  clickButton(buttonsByLabel('Open navigation', topBar())[0]);

  const drawer = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(drawer).not.toBeNull();

  const quickSwitcher = drawer?.querySelector<HTMLButtonElement>('button[aria-label="Quick switcher"]');
  expect(quickSwitcher?.textContent?.trim()).toBe('Search');
  expect(quickSwitcher?.querySelector('kbd')).toBeNull();

  const dock = drawer?.querySelector<HTMLElement>('[role="toolbar"][aria-label="System settings"]');
  const dockButtons = Array.from(dock?.querySelectorAll<HTMLButtonElement>('button[data-settings-section]') ?? []);
  expect(dockButtons.map((btn) => btn.textContent?.trim())).toEqual(['General', 'Accounts', 'Connections', 'Workflows', 'Server']);
  expect(dockButtons.map((btn) => btn.getAttribute('aria-label'))).toEqual([
    'General',
    'Subscriptions',
    'Connections',
    'Workflows',
    'Server & Updates, update available',
  ]);

  clickButton(dockButtons[1]);
  expect(window.location.hash).toBe('#/p/p1/work?settings=subscriptions');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test('sidebar footer renders a standalone single-line reload pill when online with onReload, and reverts to status · version otherwise', () => {
  setPhone(false);
  let reloads = 0;
  const onReload = () => {
    reloads += 1;
  };

  renderShell(<PageHeader title="Work" />, { onReload });
  const footer = document.querySelector('footer') as HTMLElement;
  const reloadBtn = footer.querySelector<HTMLButtonElement>('button[type="button"].rounded-full');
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
  expect(offlineFooter.querySelector('button.rounded-full')).toBeNull();
  expect(offlineFooter.textContent).toContain('Offline');
  expect(offlineFooter.textContent).toContain('v3.40.0');
  expect(offlineFooter.querySelector('.break-all')).toBeNull();

  unmountPages();
  renderShell(<PageHeader title="Work" />);
  const onlineFooter = document.querySelector('footer') as HTMLElement;
  expect(onlineFooter.querySelector('button.rounded-full')).toBeNull();
  expect(onlineFooter.textContent).toContain('Connected');
  expect(onlineFooter.textContent).toContain('v3.40.0');
  expect(onlineFooter.querySelector('.break-all')).toBeNull();
});

test('ContextSwitcher marks the active project or Home, pairs counts with semantic status dots before the check, and shows a house tile on Home', () => {
  setPhone(false);
  const projectChoices = {
    projects: [
      { projectId: 'p1', engine: 'active' as const, summary: { title: 'Relay v3', active: 4, queued: 0, needs: 1, releaseReady: 2, updatedAt: 3 } },
      { projectId: 'p2', engine: 'active' as const, summary: { title: 'Docs Site', active: 2, queued: 0, needs: 0, releaseReady: 0, updatedAt: 2 } },
      { projectId: 'p3', engine: 'cold' as const, summary: { title: 'Idle App', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 } },
    ],
    error: null,
  };

  renderShell(<PageHeader title="Work" />, { projectChoices });
  const trigger = buttonsByLabel('Switch project: Relay v3')[0];
  expect(trigger?.querySelector('[aria-hidden]')?.textContent).toBe('R');

  clickButton(trigger);
  const menu = document.querySelector<HTMLElement>('[aria-label="Projects"]');
  expect(menu).not.toBeNull();

  const rows = Array.from(menu!.querySelectorAll<HTMLButtonElement>('button'));
  expect(rows.map((row) => row.textContent?.trim())).toEqual(['Home', 'RRelay v33', 'DDocs Site2', 'IIdle App', 'Add project']);
  expect(rows.filter((row) => row.getAttribute('aria-current') === 'page')).toEqual([rows[1]]);
  expect(rows.filter((row) => row.hasAttribute('aria-current'))).toEqual([rows[1]]);

  const waitingBadge = rows[1]!.querySelector('[aria-label="3 waiting"]');
  expect(waitingBadge?.querySelector('[data-tone="needs_user"]')).not.toBeNull();
  const activeCheck = rows[1]!.querySelector('svg.lucide-check');
  expect(activeCheck).not.toBeNull();
  expect(waitingBadge!.compareDocumentPosition(activeCheck!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  const activeBadge = rows[2]!.querySelector('[aria-label="2 active"]');
  expect(activeBadge?.querySelector('[data-tone="building"]')).not.toBeNull();
  expect(rows[2]!.querySelector('svg.lucide-check')).toBeNull();

  expect(rows[3]!.querySelector('[data-tone]')).toBeNull();
  expect(rows[0]!.querySelector('svg.lucide-check')).toBeNull();

  clickButton(rows[2]);
  expect(window.location.hash).toBe('#/p/p2/lead');
  expect(document.querySelector('[aria-label="Projects"]')).toBeNull();

  clickButton(buttonsByLabel('Switch project: Relay v3')[0]);
  clickButton(Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Projects"] button'))[0]);
  expect(window.location.hash).toBe('#/home');

  unmountPages();
  renderShell(<PageHeader title="Home" />, { location: HOME_LOC, projectTitle: null, projectChoices });
  const homeTrigger = buttonsByLabel('Switch project: Home')[0];
  expect(homeTrigger?.querySelector('[aria-hidden] svg.lucide-house')).not.toBeNull();

  clickButton(homeTrigger);
  const homeMenu = document.querySelector<HTMLElement>('[aria-label="Projects"]');
  const homeRows = Array.from(homeMenu!.querySelectorAll<HTMLButtonElement>('button'));
  expect(homeRows.filter((row) => row.getAttribute('aria-current') === 'page')).toEqual([homeRows[0]]);
  expect(homeRows[0]!.querySelector('svg.lucide-check')).not.toBeNull();
  expect(homeRows.slice(1).every((row) => !row.hasAttribute('aria-current'))).toBe(true);
});
