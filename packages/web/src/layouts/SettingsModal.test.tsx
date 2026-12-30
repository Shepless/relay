// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Sheet as RelaySheet } from '../components/relay/Templates';
import { ConfirmModal } from '../ui/modal';
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet';
import { AppShell } from './AppShell';
import { navigate, useLocation, type SettingsOverlay } from './nav';
import { SettingsModal } from './SettingsModal';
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
  act(async () => { element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); element.click(); });
/** Radix listens for a press outside only from the task after the modal mounts. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
/** Closing an overlay the owner opened steps Back, which the browser performs in a task of its own, and Radix returns focus in another. */
const settleBack = async () => { for (let task = 0; task < 3; task += 1) await settle(); };
test('a tab switches in place, and Close, Esc and a press on the scrim each drop only the overlay', async () => {
  renderAt('#/p/p1/work?tab=board&settings=server');
  const length = window.history.length;
  expect(tabs()[0]?.getAttribute('aria-selected')).toBe('true');
  act(() => { (tabs()[2] as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); });
  expect(window.location.hash).toBe('#/p/p1/work?tab=board&settings=server.resources');
  expect(window.history.length).toBe(length);
  click(buttonNamed('Close', modal() as HTMLElement));
  expect(window.location.hash).toBe('#/p/p1/work?tab=board');
  expect(modal()).toBeNull();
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
  // Shut before Back lands, so a swipe close is never taken for a refused one
  expect(window.location.hash).toBe('#/p/p1/work?tab=board&settings=server');
  expect(modal()).toBeNull();
  await settleBack();
  expect(window.location.hash).toBe('#/p/p1/work?tab=board');
  expect(modal()).toBeNull();
  // Back from here leaves the page rather than needing a second press
  expect(window.history.length).toBe(length + 1);
  expect(window.history.state).toEqual({ relayTrail: 0, relayStack: ['#/p/p1/work?tab=board'] });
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
  expect(window.history.state).toEqual({ relayTrail: 1, relayStack: ['#/home', '#/home?settings=server'], relaySettingsPushed: true });
  act(() => dockIcon('server').click());
  await settleBack();
  expect(window.location.hash).toBe('#/home');
  expect(window.history.state).toEqual({ relayTrail: 0, relayStack: ['#/home'] }); // on the page's own entry, not a replaced copy of the overlay's
  expect(modal()).toBeNull();
});
test('the modal keeps showing its screen and tab while it fades out', async () => {
  // jsdom has no animations: report one that runs while closed, so Radix holds the modal until its end
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => ({ get animationName() { return element.getAttribute('data-state') === 'closed' ? 'out' : 'in'; }, display: 'block' }) as CSSStyleDeclaration);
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
  renderAt('#/p/p1/lead?settings=subscriptions.tools', { screen: <Nested /> });
  await settle();
  const nested = { sheet: '[data-slot="sheet-content"]', confirm: '[role="alertdialog"]' };
  for (const [opener, selector] of [['Open sheet', nested.sheet], ['Open confirm', nested.confirm]] as const) {
    click(Array.from(document.querySelectorAll('button')).find((button) => button.textContent === opener) as HTMLElement);
    expect(document.querySelector(selector)).not.toBeNull();
    press('Escape');
    expect(document.querySelector(selector)).toBeNull();
    expect(modal()).not.toBeNull();
    expect(window.location.hash).toBe('#/p/p1/lead?settings=subscriptions.tools');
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
  act(() => { window.history.replaceState(null, '', '#/home?settings=server'); window.dispatchEvent(new HashChangeEvent('hashchange')); });
  await settle();
  opener.remove();
  press('Escape');
  await settle();
  expect(document.activeElement).toBe(dockIcon('server'));
});

function mockPhoneMedia(matches: boolean) {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query === '(max-width: 767px)' ? matches : false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })));
}

test('desktop renders one inline tablist inside the header with motion-modal surface, and section switch cross-fades body without remounting the card', async () => {
  mockPhoneMedia(false);
  renderAt('#/p/p1/work?settings=general');
  await settle();
  const card = modal() as HTMLElement;
  const overlay = find('[data-slot="modal-overlay"]');
  expect(card.classList.contains('motion-modal')).toBe(true);
  expect(card.className).not.toContain('-translate-');
  expect(overlay.className).toContain('backdrop-blur');
  expect(overlay.className).toContain('left-[var(--workspace-left)]');
  const header = find('header', card);
  const lists = card.querySelectorAll('[role="tablist"]');
  expect(lists).toHaveLength(1);
  expect(header.contains(lists[0]!)).toBe(true);
  const panelId = tabs()[0]?.getAttribute('aria-controls');
  expect(panelId && card.contains(document.getElementById(panelId))).toBe(true);
  const body = find('.motion-screen', card);
  act(() => { (tabs()[1] as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); });
  expect(find('.motion-screen', card)).toBe(body);
  await pressOn(dockIcon('workflows'));
  expect(modal()).toBe(card);
  expect(card.getAttribute('data-size')).toBe('settings-wide');
  expect(find('.motion-screen', card)).not.toBe(body);
  expect(card.querySelectorAll('[role="tablist"]')).toHaveLength(0);
});

test('desktop keeps full settings tab labels while phone uses shortened touch labels', async () => {
  mockPhoneMedia(false);
  renderAt('#/p/p1/work?settings=general');
  await settle();
  expect(tabs().map((each) => each.textContent?.trim())).toEqual(['Appearance', 'Lead', 'Notifications', 'House rules']);
  act(() => void window.history.replaceState(null, '', '#/p/p1/work?settings=server'));
  act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
  await settle();
  expect(tabs().map((each) => each.textContent?.trim())).toEqual(['Access & Network', 'Updates', 'Resources', 'Upkeep']);
  act(() => void window.history.replaceState(null, '', '#/p/p1/work?settings=subscriptions'));
  act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
  await settle();
  expect(tabs().map((each) => each.textContent?.trim())).toEqual(['Accounts', 'Usage & burn', 'Registries', 'Agent tools', 'Work & docs']);
  expect(modal()?.getAttribute('data-size')).toBe('settings-wide');
  act(() => { (tabs()[4] as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); });
  expect(window.location.hash).toBe('#/p/p1/work?settings=subscriptions.work');
  expect(tabs()[4]?.getAttribute('aria-selected')).toBe('true');
  act(() => void window.history.replaceState(null, '', '#/p/p1/work?settings=workers'));
  act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
  await settle();
  expect(tabs()).toEqual([]);
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';

  mockPhoneMedia(true);
  renderAt('#/p/p1/work?settings=general');
  await settle();
  expect(tabs().map((each) => each.textContent?.trim())).toEqual(['Appearance', 'Lead', 'Alerts', 'Rules']);
  act(() => void window.history.replaceState(null, '', '#/p/p1/work?settings=server'));
  act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
  await settle();
  expect(tabs().map((each) => each.textContent?.trim())).toEqual(['Access', 'Updates', 'Load', 'Upkeep']);
  act(() => void window.history.replaceState(null, '', '#/p/p1/work?settings=subscriptions'));
  act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
  await settle();
  expect(tabs().map((each) => each.textContent?.trim())).toEqual(['Accounts', 'Usage', 'Registries', 'Tools', 'Work']);
});

test('phone keeps settings size, mounts one tablist outside sheet-head, and drags sheet-head down to dismiss while dimming modal-overlay', async () => {
  mockPhoneMedia(true);
  renderAt('#/p/p1/work?settings=general');
  await settle();
  const card = modal() as HTMLElement;
  const overlay = find('[data-slot="modal-overlay"]');
  const head = find('[data-slot="sheet-head"]', card);
  const lists = card.querySelectorAll('[role="tablist"]');
  expect(card.getAttribute('data-size')).toBe('settings');
  expect(lists).toHaveLength(1);
  expect(head.contains(lists[0]!)).toBe(false);
  vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({ width: 390, height: 800, top: 48, left: 0, right: 390, bottom: 848, x: 0, y: 48, toJSON: () => ({}) });
  const dispatchPointer = (type: string, target: HTMLElement, clientY: number) =>
    act(() => void target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY })));
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  dispatchPointer('pointerdown', head, 100);
  dispatchPointer('pointermove', card, 220);
  expect(card.style.transform).toBe('translate3d(0, 120px, 0)');
  expect(overlay.style.opacity).toBe('0.85');
  clock.mockReturnValue(500);
  dispatchPointer('pointerup', card, 220);
  clock.mockRestore();
  // A slow 120px is only 15% of 800px, so it snaps back instead of dismissing
  expect(window.location.hash).toBe('#/p/p1/work?settings=general');
  expect(modal()).toBe(card);
  expect(card.style.transform).toBe('translate3d(0, 0, 0)');

  vi.useFakeTimers();
  try {
    dispatchPointer('pointerdown', head, 100);
    dispatchPointer('pointermove', card, 520); // 420px = 52.5% of 800px
    expect(card.style.transform).toBe('translate3d(0, 420px, 0)');
    expect(overlay.style.opacity).toBe('0.475');
    dispatchPointer('pointerup', card, 520);
    expect(card.style.transform).toBe('translate3d(0, 800px, 0)');
    expect(overlay.style.opacity).toBe('0');
    act(() => vi.advanceTimersByTime(160));
    expect(window.location.hash).toBe('#/p/p1/work');
    expect(modal()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('phone: dragging a bottom sheet opened inside Settings moves only that sheet, never the Settings card beneath', async () => {
  mockPhoneMedia(true);
  renderAt('#/p/p1/work?settings=workflows', {
    screen: <RelaySheet open kind="picker" side="bottom" title="Palette" onOpenChange={() => undefined}><p>Steps</p></RelaySheet>,
  });
  await settle();
  const card = modal() as HTMLElement;
  const child = find('[data-slot="sheet-content"]');
  const childHead = find('[data-slot="sheet-head"]', child);
  expect(card.contains(child)).toBe(false); // portalled, yet a React descendant of the card
  const dispatchPointer = (type: string, target: HTMLElement, clientY: number) =>
    act(() => void target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY })));
  dispatchPointer('pointerdown', childHead, 100);
  dispatchPointer('pointermove', child, 220);
  expect(child.style.transform).toBe('translate3d(0, 120px, 0)');
  expect(card.style.transform).toBe('');
  dispatchPointer('pointerup', child, 220);
  expect(card.style.transform).toBe('');
  expect(window.location.hash).toBe('#/p/p1/work?settings=workflows');
  expect(modal()).toBe(card);
});
