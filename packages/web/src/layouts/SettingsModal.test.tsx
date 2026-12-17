// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { ConfirmModal } from '../ui/modal';
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet';
import { AppShell } from './AppShell';
import { navigate, useLocation, type SettingsOverlay } from './nav';
import { SettingsModal, SettingsModalChrome } from './SettingsModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // jsdom has no layout: the dock's tooltip only needs the observer to exist.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  localStorage.removeItem('relay.projectTree.collapsed');
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '#');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The shell and the modal over it, both read from the hash as the app does; `screen` renders the shown overlay's page. */
function Harness({ updateTo, screen }: { readonly updateTo: string | null; readonly screen: (overlay: SettingsOverlay) => ReactNode }) {
  const location = useLocation();
  return (
    <>
      <AppShell location={location} sidebarHeader={null} version="3.20.0" updateTo={updateTo}>
        <p>Page beneath</p>
      </AppShell>
      <SettingsModal location={location} updateTo={updateTo} render={screen} />
    </>
  );
}

function renderAt(hash: string, { updateTo = null, screen = null }: { readonly updateTo?: string | null; readonly screen?: ReactNode | ((overlay: SettingsOverlay) => ReactNode) } = {}) {
  window.history.replaceState(null, '', hash);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root?.render(<Harness updateTo={updateTo} screen={typeof screen === 'function' ? screen : () => screen} />));
}

const modal = () => document.querySelector<HTMLElement>('[data-slot="modal"]');
const find = (selector: string, within: ParentNode = document): HTMLElement => {
  const element = within.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`nothing matches ${selector}`);
  return element;
};
const buttonNamed = (name: string, within: ParentNode = document): HTMLElement =>
  find(`button[aria-label="${name}"]`, within);
const tabs = () => Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]'));
const dockIcon = (section: string) => find(`[data-settings-dock] button[data-settings-section="${section}"]`);
const press = (key: string, target: EventTarget = document.activeElement ?? document.body) =>
  act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
const click = (element: HTMLElement) => act(() => element.click());
/** A mouse press: Radix settles a press outside in a microtask after its click. */
const pressOn = (element: HTMLElement) =>
  act(async () => {
    element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    element.click();
  });
/** Radix listens for a press outside only from the task after the modal mounts. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
/** Closing an overlay the owner opened steps Back, which the browser performs in a task of its own, and Radix returns focus in another. */
const settleBack = async () => {
  for (let task = 0; task < 3; task += 1) await settle();
};

test('the modal has the section\'s icon tile, title and scope, Close with its Esc hint, and Radix tabs with the Updates dot', () => {
  renderAt('#/p/p1/lead?chat=c1&settings=server.access', { updateTo: '3.21.0' });
  const card = modal() as HTMLElement;
  expect(card.getAttribute('data-size')).toBe('settings');
  expect(card.querySelector('header svg.lucide-server')).not.toBeNull();
  expect(find('h2, [role="dialog"] [id]', card).textContent).toBe('Server & Updates');
  expect(card.textContent).toContain('Applies to all projects on this host');
  const close = buttonNamed('Close', card);
  expect(close.textContent).toBe('Esc');
  expect(close.className).toContain('size-11');
  expect(find('[role="tablist"]', card).getAttribute('aria-label')).toBe('Server & Updates');
  expect(tabs().map((tab) => tab.textContent)).toEqual(['Host', 'Access & Network', 'Updates', 'Resources', 'Upkeep']);
  expect(tabs().map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false', 'false', 'false']);
  expect(find('[aria-label="Update available"]', tabs()[2] as HTMLElement)).not.toBeNull();
  expect(find('[role="tabpanel"]', card).getAttribute('aria-label')).toBe('Access & Network');
  expect(find('[role="tabpanel"]', card).className).toContain('chat-scroll');
  // every tab's aria-controls names a panel that exists, and only the shown one is visible
  for (const tab of tabs()) expect(find(`[role="tabpanel"][id="${tab.getAttribute('aria-controls')}"]`, card)).not.toBeNull();
  expect(Array.from(card.querySelectorAll('[role="tabpanel"]'), (panel) => panel.getAttribute('data-state'))).toEqual(['active', 'inactive', 'inactive', 'inactive', 'inactive']);
});

test('a tab switches in place, and Close, Esc and a press on the scrim each drop only the overlay', async () => {
  renderAt('#/p/p1/work?tab=board&settings=server');
  const length = window.history.length;
  expect(tabs()[0]?.getAttribute('aria-selected')).toBe('true');
  act(() => {
    (tabs()[3] as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
  });
  expect(window.location.hash).toBe('#/p/p1/work?tab=board&settings=server.resources');
  expect(window.history.length).toBe(length);

  click(buttonNamed('Close', modal() as HTMLElement));
  expect(window.location.hash).toBe('#/p/p1/work?tab=board');
  expect(modal()).toBeNull();
  expect(document.body.textContent).toContain('Page beneath');

  for (const dismiss of [() => press('Escape'), () => pressOn(find('[data-slot="modal-overlay"]'))]) {
    window.history.replaceState(null, '', '#/p/p1/work?tab=board&settings=general');
    act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    await settle();
    expect(modal()).not.toBeNull();
    await dismiss();
    expect(window.location.hash).toBe('#/p/p1/work?tab=board');
  }
});

test('opening Settings over a page is one Back entry and closing steps back over it, so Back never lands on a copy of the page; a link that arrived open replaces', async () => {
  renderAt('#/p/p1/work?tab=board');
  const length = window.history.length;
  act(() => navigate('#/p/p1/work?tab=board&settings=server'));
  expect(window.history.length).toBe(length + 1);
  expect(modal()).not.toBeNull();
  click(buttonNamed('Close', modal() as HTMLElement));
  await settleBack();
  expect(window.location.hash).toBe('#/p/p1/work?tab=board');
  expect(modal()).toBeNull();
  // Back from here leaves the page rather than needing a second press
  expect(window.history.length).toBe(length + 1);
  expect(window.history.state).toBeNull();

  window.history.replaceState(null, '', '#/p/p1/work?tab=board&settings=server');
  act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
  click(buttonNamed('Close', modal() as HTMLElement));
  expect(window.location.hash).toBe('#/p/p1/work?tab=board');
  expect(window.history.length).toBe(length + 1);
});

test('the dock icon of the open section closes it the same way Back would', async () => {
  renderAt('#/home');
  await settle();
  act(() => dockIcon('server').click());
  expect(window.history.state).toEqual({ relaySettingsPushed: true });
  act(() => dockIcon('server').click());
  await settleBack();
  expect(window.location.hash).toBe('#/home');
  expect(window.history.state).toBeNull(); // on the page's own entry, not a replaced copy of the overlay's
  expect(modal()).toBeNull();
});

test('the modal keeps showing its screen and tab while it fades out', async () => {
  // jsdom has no animations: report one that runs while closed, so Radix holds the modal until its end
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => ({ get animationName() { return element.getAttribute('data-state') === 'closed' ? 'out' : 'in'; }, display: 'block' }) as CSSStyleDeclaration);
  // a screen that also reads the hash, as the app's do: the overlay it is handed wins once the hash has none
  const Screen = ({ tab }: { readonly tab: string | null }) => {
    const named = useLocation().settings?.tab;
    return <p>Server screen: {tab ?? named ?? 'first'}</p>;
  };
  renderAt('#/home?settings=server.updates', { screen: ({ tab }: SettingsOverlay) => <Screen tab={tab} /> });
  await settle();
  act(() => void window.history.replaceState(null, '', '#/home'));
  act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
  expect(modal()?.getAttribute('data-state')).toBe('closed');
  expect(modal()?.textContent).toContain('Server screen: updates');
});

test('Workflows is one wide panel with no tab bar, its header closed by a rule', () => {
  renderAt('#/home?settings=workflows');
  expect(modal()?.textContent).toContain('Global defaults and project overrides');
  expect(modal()?.getAttribute('data-size')).toBe('settings-wide');
  expect(document.querySelector('[role="tablist"], [role="tabpanel"]')).toBeNull();
  expect(find('header', modal() as HTMLElement).className).toContain('border-b');
});

test('the Settings scrim and card follow the expanded tree, folded tree and tablet drawer', () => {
  const style = document.body.appendChild(document.createElement('style'));
  style.textContent = readFileSync(join(import.meta.dirname, '../styles/tokens.css'), 'utf8');
  let tablet = false;
  const changes = new EventTarget();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: tablet && query === '(max-width: 999px)',
    addEventListener: changes.addEventListener.bind(changes),
    removeEventListener: changes.removeEventListener.bind(changes),
  }));
  renderAt('#/home?settings=general');
  const checkLayout = (left: string) => {
    expect(getComputedStyle(document.body).getPropertyValue('--workspace-left')).toBe(left);
    expect(find('[data-slot="modal-overlay"]').classList.contains('left-[var(--workspace-left)]')).toBe(true);
    const card = find('[data-slot="modal"]');
    expect(card.className).toContain('md:left-[calc((100%+var(--workspace-left))/2)]');
    expect(card.className).toContain('md:w-[calc(100%-var(--workspace-left)-3rem)]');
  };
  checkLayout('calc(3.25rem + 12.75rem)');
  click(buttonNamed('Close'));
  click(buttonNamed('Collapse project tree'));
  click(dockIcon('general'));
  checkLayout('3.25rem');
  tablet = true;
  act(() => void changes.dispatchEvent(new Event('change')));
  checkLayout('0px');
});

test('a phone gets the full-screen modal', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  renderAt('#/home?settings=general');
  expect(modal()?.getAttribute('data-size')).toBe('full');
});

test('a screen fills the modal\'s header, tab actions and tab counts through its chrome, and sits inline when there is no modal', () => {
  const Screen = () => <SettingsModalChrome header={<span>Saved</span>} tabActions={<button type="button">Add</button>} tabCounts={{ accounts: 3, usage: undefined }} />;
  renderAt('#/home?settings=subscriptions', { screen: <Screen /> });
  expect(find('header', modal() as HTMLElement).textContent).toContain('Saved');
  expect(find('button', find('[role="tablist"]', modal() as HTMLElement).nextElementSibling as HTMLElement).textContent).toBe('Add');
  expect(tabs().map((tab) => tab.textContent)).toEqual(['Accounts3', 'Usage & burn']);

  act(() => root?.unmount());
  document.body.innerHTML = '';
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root?.render(<SettingsModalChrome header={<span>Saved</span>} tabActions={<b>Add</b>} />));
  expect(find('[data-slot="settings-chrome-fallback"]').textContent).toBe('SavedAdd');
});

/** A screen that opens a sheet and a confirmation above the modal. */
function Nested() {
  const [sheet, setSheet] = useState(false);
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setSheet(true)}>Open sheet</button>
      <button type="button" onClick={() => setConfirm(true)}>Open confirm</button>
      <Sheet open={sheet} onOpenChange={setSheet}>
        <SheetContent aria-describedby={undefined}><SheetTitle>Nested sheet</SheetTitle></SheetContent>
      </Sheet>
      <ConfirmModal open={confirm} title="Sure?" message="Really do it?" action="Do it" onConfirm={() => setConfirm(false)} onCancel={() => setConfirm(false)} />
    </>
  );
}

test('Esc dismisses only the topmost nested sheet or confirmation, leaving the settings modal open beneath, and then the modal itself', async () => {
  renderAt('#/p/p1/lead?settings=connections', { screen: <Nested /> });
  await settle();
  const nested = { sheet: '[data-slot="sheet-content"]', confirm: '[role="alertdialog"]' };
  for (const [opener, selector] of [['Open sheet', nested.sheet], ['Open confirm', nested.confirm]] as const) {
    click(Array.from(document.querySelectorAll('button')).find((button) => button.textContent === opener) as HTMLElement);
    expect(document.querySelector(selector)).not.toBeNull();
    press('Escape');
    expect(document.querySelector(selector)).toBeNull();
    expect(modal()).not.toBeNull();
    expect(window.location.hash).toBe('#/p/p1/lead?settings=connections');
  }
  press('Escape');
  expect(modal()).toBeNull();
  expect(window.location.hash).toBe('#/p/p1/lead');
});

test('the dock stays live under the scrim: another icon switches the section in place, the open one closes it, and the page beneath stays mounted', async () => {
  renderAt('#/p/p1/lead?chat=c1&settings=general');
  const page = find('p');
  await settle();
  const length = window.history.length;
  const card = modal();
  expect(dockIcon('general').getAttribute('aria-expanded')).toBe('true');

  await pressOn(dockIcon('workflows'));
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1&settings=workflows');
  // the same card, resized: a press on the dock is not a dismissal
  expect(modal()).toBe(card);
  expect(modal()?.getAttribute('data-size')).toBe('settings-wide');
  expect(dockIcon('workflows').getAttribute('aria-expanded')).toBe('true');

  await pressOn(dockIcon('workflows'));
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1');
  expect(modal()).toBeNull();
  expect(window.history.length).toBe(length);
  expect(find('p')).toBe(page);
});

test('closing returns focus to what opened the modal, else to the dock icon of the section that was open', async () => {
  renderAt('#/home');
  act(() => dockIcon('subscriptions').focus());
  click(dockIcon('subscriptions'));
  await settle();
  expect(modal()?.contains(document.activeElement)).toBe(true);
  press('Escape');
  await settleBack();
  expect(document.activeElement).toBe(dockIcon('subscriptions'));

  const opener = document.body.appendChild(document.createElement('button'));
  act(() => opener.focus());
  act(() => {
    window.history.replaceState(null, '', '#/home?settings=server');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  await settle();
  opener.remove();
  press('Escape');
  await settle();
  expect(document.activeElement).toBe(dockIcon('server'));
});
