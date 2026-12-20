// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { DrillPage } from '../components/relay/Mobile';
import { PageHeader } from '../components/relay/Shell';
import { MasterDetail, Rail, RailItem } from '../components/relay/Templates';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { AppShell } from './AppShell';
import type { AppLocation } from './nav';

const WORK_LOC: AppLocation = { kind: 'project', projectId: 'p1', screen: 'work', params: new URLSearchParams(), settings: null };

function setPhone(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
}

function renderShell(children: ReactNode, extra: { updateTo?: string | null; onReload?: (() => void) | null; offline?: boolean; version?: string | null } = {}) {
  const root = pageRoot();
  act(() => {
    root.render(
      <AppShell
        location={WORK_LOC}
        projectTitle="Relay v3"
        projectChoices={{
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
