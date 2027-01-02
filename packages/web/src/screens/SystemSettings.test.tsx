// @vitest-environment jsdom
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import { DEFAULT_VERSION, EMPTY_CAPABILITIES, renderEngineeringStandards } from '@relay-v3/contract';
import { act, type ComponentProps } from 'react';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { ThemePreference } from '../components/theme-preference';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { SystemSettings } from './SystemSettings';
import { UpdatesAndServicePanel } from '../components/UpdatesAndServicePanel';
Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view
type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
const SETTINGS = {
  theme: 'original', notify: true, leadDefault: null, spillWatermarkPercent: 80,
  notifyEvents: { questions: true, failures: true, usageLimit: true, releaseReady: true, milestoneReleased: true, sliceCompleted: false, updateAvailable: true, previewFailed: true, leadReplied: false, highLoad: true },
};

/** One signed-in subscription with two models. */
const SUBSCRIPTIONS = {
  subscriptions: [{
    id: 'work', label: 'Claude Work', providerKey: 'claude', launch: { command: 'claude', args: [], env: {} }, status: 'ready', lastError: null, lastProbedAt: null,
    auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] }, capabilities: EMPTY_CAPABILITIES, options: [],
    models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }], version: DEFAULT_VERSION, quotaWindows: [],
  }],
};

/**
 * The screen on a socket over a fake wire: `calls` reads a call's inputs, `answer`/`fail` settle one of them (by
 * default the latest; `nth` counts from the first), `show` pushes a view and `endView` ends it with an error. `section` is the Settings
 * page shown and `tab` its tab; `showTab` switches tab on the same mounted screen, as the modal's tab bar does.
 */
function renderSettings(section: 'general' | 'server' = 'general', tab?: string) {
  const { sent, events, socket } = openWire<Sent>();
  localStorage.clear();
  const preference = new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: socket });
  const root = pageRoot();
  const showTab = (next?: string) =>
    act(() =>
      root.render(
        <TransportProvider socket={socket}>
          <TooltipProvider>
            <SystemSettings themePreference={preference} section={section} {...(next === undefined ? {} : { tab: next })} />
          </TooltipProvider>
        </TransportProvider>,
      ),
    );
  showTab(tab);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const callId = (name: string, nth: number) => named(name).at(nth)?.callId;
  let rev = 0;
  return {
    showTab,
    subscriptions: (name: string) => sent.filter((message) => message.type === 'view.sub' && message.view?.name === name),
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object, nth = -1) => say({ type: 'rpc.answer', callId: callId(name, nth), answer: { name, output } }),
    fail: (name: string, message: string, nth = -1, code = 'failed') => say({ type: 'rpc.error', callId: callId(name, nth), error: { code, message } }),
    show: (name: string, value: object) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === name)?.subId, rev: ++rev, view: { name, value } }),
    endView: (name: string, message: string) => say({ type: 'sub.error', subId: sent.find((each) => each.view?.name === name)?.subId, error: { code: 'failed', message } }),
  };
}
const button = (text: string, scope: ParentNode = document) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string, scope?: ParentNode) => act(() => button(text, scope).click());
/** Picks the radio whose label text starts with `name`. */
const pick = (name: string) => act(() => Array.from(document.querySelectorAll('label')).find((label) => label.textContent?.startsWith(name) && label.querySelector('input[type="radio"]'))?.querySelector('input')?.click());
const radios = (group: string) =>
  Array.from(document.querySelectorAll<HTMLInputElement>(`fieldset[aria-label="${group}"] input[type="radio"]`)).map((radio) => `${radio.closest('label')?.textContent}${radio.checked ? '*' : ''}`);
/** The settings section whose accessible name matches `title`. */
const region = (title: string) => Array.from(document.querySelectorAll<HTMLElement>('section')).find((each) => each.getAttribute('aria-label') === title) ?? null;
const chrome = () => document.querySelector('[data-slot="settings-chrome-fallback"]')?.textContent;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const setValue = (input: HTMLInputElement, text: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
const alerts = (scope: Element | null) => Array.from(scope?.querySelectorAll('[role="alert"]') ?? []).map((alert) => alert.textContent);
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); Reflect.deleteProperty(navigator, 'serviceWorker'); });
test('General opens on Appearance alone, as grey bars until the settings are read, then seven tints and one flat list of six highlights', async () => {
  const screen = renderSettings();
  expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(radios('Highlight')).toEqual([]);
  expect(chrome() ?? '').toBe(''); // nothing is "Saved" before the settings are read
  await screen.answer('global.settings.get', { settings: SETTINGS });
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(radios('Highlight')).toEqual(['Violet*', 'Amber', 'Sky', 'Emerald', 'Rose', 'Silver']);
  expect(radios('Surface tint')).toEqual(['OriginalNeutral*', 'ObsidianSoft black', 'ZincCool gray', 'SlateDeep navy', 'PitchNear black', 'AshWarm gray', 'PineDeep green']);
  expect(Array.from(document.querySelectorAll('section[aria-label]'), (section) => section.getAttribute('aria-label'))).toEqual(['Surface tint', 'Highlight']);
  expect(chrome() ?? '').toBe(''); // Appearance is not an auto-saved global.settings tab
  pick('Pitch');
  expect(radios('Surface tint')).toContain('PitchNear black*');
  pick('Rose');
  expect(radios('Highlight')).toContain('Rose*');
  expect(document.documentElement.dataset['accent']).toBe('rose');
  expect(screen.calls('global.settings.set')).toEqual([{ changes: { theme: 'pitch' } }, { changes: { accent: 'rose' } }]);
  await screen.fail('global.settings.set', 'disk full');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
});
test('General says why the settings could not be read and reads them again on Retry', async () => {
  const screen = renderSettings();
  await screen.fail('global.settings.get', 'host down');
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Couldn't read settings");
  expect(alert?.textContent).toContain('Something went wrong on Relay’s side.');
  expect(document.querySelector('[aria-busy="true"]')).toBeNull(); // the theme controls work without the settings
  expect(radios('Highlight')).toHaveLength(6);
  expect(chrome() ?? '').toBe('');
  click('Try again');
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(screen.calls('global.settings.get')).toHaveLength(2);
  await screen.answer('global.settings.get', { settings: SETTINGS });
  expect(radios('Highlight')).toHaveLength(6);
});
test('settings save what was chosen: Lead default, spill watermark, push and each event; each refused save puts back its own confirmed value', async () => {
  const screen = renderSettings('general', 'rules');
  await screen.answer('global.settings.get', { settings: SETTINGS });
  const first = { do: 'Reuse helpers', dont: 'Duplicate logic' };
  const second = { do: 'Test changes', dont: 'Skip checks' };
  const snapshot = (rev: number, rows: typeof first[]) => ({ rev, rows, tokens: renderEngineeringStandards(rows, []).tokens });
  expect(screen.calls('global.rules')).toEqual([{ op: 'standards' }]);
  await screen.answer('global.rules', snapshot(2, [first, second]));
  const rows = [{ ...second, do: 'Test inputs | outputs' }, first];
  act(() => setValue(document.querySelector<HTMLInputElement>('input[aria-label="Do 2"]')!, rows[0]!.do));
  click('Move row 2 up');
  expect(document.querySelector('output')?.textContent).toContain('~' + snapshot(2, rows).tokens);
  click('Save');
  expect(screen.calls('global.rules').at(-1)).toEqual({ op: 'saveStandards', expectedRev: 2, rows });
  await screen.fail('global.rules', 'Standards changed', -1, 'conflict');
  expect(screen.calls('global.rules').at(-1)).toEqual({ op: 'standards' });
  await screen.answer('global.rules', snapshot(3, [first]));
  click('Review changes');
  click('Save');
  expect(screen.calls('global.rules').at(-1)).toEqual({ op: 'saveStandards', expectedRev: 3, rows });
  await screen.answer('global.rules', snapshot(4, rows));
  expect(document.querySelector('[aria-label="Saving changes"]')).toBeNull();
  expect(document.querySelector<HTMLInputElement>('input[aria-label="Do 1"]')?.value).toBe(rows[0]!.do);
  screen.showTab('lead');
  await screen.show('subscriptions', SUBSCRIPTIONS);
  const pill = button('Model and effort'); // the first is the Lead default's
  act(() => pill.click());
  const menu = document.querySelector('[role="dialog"]') as HTMLElement;
  act(() => (menu.querySelector('[role="radiogroup"][aria-label="Effort"] [role="radio"]:last-child') as HTMLButtonElement).click());
  expect(screen.calls('global.settings.set')).toEqual([]); // an effort without a model is not a route
  click('Opus', menu);
  const slider = document.querySelector<HTMLInputElement>('input[type="range"][aria-label="Spill watermark"]') as HTMLInputElement;
  const percent = document.querySelector<HTMLInputElement>('input[aria-label="Spill watermark percent"]') as HTMLInputElement;
  act(() => setValue(slider, '40'));
  expect(percent.value).toBe('40'); // the field follows the drag; nothing is saved until it is let go
  act(() => void slider.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true })));
  act(() => setValue(percent, '150'));
  act(() => void percent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(percent.value).toBe('100');
  await screen.answer('global.settings.set', { ok: true }, 1);
  await screen.fail('global.settings.set', 'too high', 2);
  await screen.fail('global.settings.set', 'no runner', 0);
  expect(percent.value).toBe('40');
  expect(alerts(region('Defaults'))).toEqual([expect.stringContaining('Not saved'), expect.stringContaining('Not saved')]);
  screen.showTab('notifications'); // the failed saves stay with the settings, which live above the tabs
  expect(chrome()).toBe('Not saved');
  const groups = () => ['Decisions & approvals', 'Releases', 'Blocked work', 'System & access', 'Reminders'].map((group) =>
    Array.from((region(group) as HTMLElement).querySelectorAll('[role="switch"]'), (each) => `${each.getAttribute('aria-label')}${each.getAttribute('aria-checked') === 'true' ? '*' : ''}`));
  // the action alerts, each on until saved otherwise
  expect(groups()).toEqual([
    ['Question*', 'Approval*', 'GitHub review*'], ['Release ready*'], ['Held build*', 'Failed run*', 'GitHub checks failed*', 'GitHub merge conflict*'],
    ['Sign-in expired*', 'Preview down*', 'Main checks failed*'], ['Reminder*'],
  ]);
  expect(document.querySelectorAll('[role="switch"]')).toHaveLength(13); // and Send alerts
  click('Question');
  expect(groups()[0]).toEqual(['Question', 'Approval*', 'GitHub review*']);
  click('Send alerts');
  const sets = screen.calls('global.settings.set').slice(3);
  expect(sets).toEqual([{ changes: { notifyEvents: { ...SETTINGS.notifyEvents, highQuestion: false } } }, { changes: { notify: false } }]);
  expect(screen.calls('global.settings.set').slice(0, 3)).toEqual([
    { changes: { leadDefault: { runner: 'work', model: 'opus', effort: 'medium' } } },
    { changes: { spillWatermarkPercent: 40 } },
    { changes: { spillWatermarkPercent: 100 } },
  ]);
  expect(button('Question').disabled).toBe(true); // alerts off: the types wait
  await screen.fail('global.settings.set', 'disk full');
  expect(button('Send alerts').getAttribute('aria-checked')).toBe('true');
  expect(alerts(region('Delivery'))).toEqual([expect.stringContaining('Not saved')]);
});

test('General → Lead keeps Default model and Spill watermark without a separate Architecture model section', async () => {
  const screen = renderSettings('general', 'lead');
  await screen.answer('global.settings.get', { settings: { ...SETTINGS, architectureModel: null } });
  await screen.show('subscriptions', SUBSCRIPTIONS);
  expect(region('Architecture')).toBeNull();
  const defaults = region('Defaults') as HTMLElement;
  act(() => (defaults.querySelector('button[aria-label="Model and effort"]') as HTMLButtonElement).click());
  click('Opus', dialog() as HTMLElement);
  expect(screen.calls('global.settings.set')).toEqual([{ changes: { leadDefault: { runner: 'work', model: 'opus', effort: 'medium' } } }]);
});

/** A browser that can take push messages: its permission answer, its subscription, and the server's push routes. */
function stubPush(permission: NotificationPermission, { registered = true, subjectWarning = false } = {}) {
  const subscription = { endpoint: 'https://push.example/abc', toJSON: () => ({ endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } }), unsubscribe: vi.fn(async () => true) };
  let current: typeof subscription | null = null;
  const pushManager = { getSubscription: async () => current, subscribe: vi.fn(async () => (current = subscription)) };
  const registration = { pushManager };
  let existing: typeof registration | undefined = registered ? registration : undefined;
  const register = vi.fn<(script: string) => Promise<void>>(async () => void (existing = registration));
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { getRegistration: async () => existing, register, ready: Promise.resolve(registration) } });
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission: 'default', requestPermission: async () => permission });
  const fetched: [string, unknown][] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    fetched.push([url, init.body === undefined ? undefined : JSON.parse(String(init.body))]);
    return new Response(JSON.stringify(url.endsWith('/key') ? { publicKey: 'AQID', subjectWarning } : { ok: true }));
  });
  return { fetched, pushManager, subscription, register };
}
const pushBadge = () => region('Delivery')?.querySelector('[role="group"][aria-label="This browser"]')?.firstElementChild?.textContent;
test('this browser subscribes to push with the server key and unsubscribes; a dismissed prompt can be asked again, a denied one is blocked', async () => {
  const push = stubPush('default');
  const screen = renderSettings('general', 'notifications');
  await screen.answer('global.settings.get', { settings: SETTINGS });
  await act(async () => undefined);
  expect(pushBadge()).toBe('Not subscribed');
  await act(async () => button('Subscribe').click());
  expect(pushBadge()).toBe('Not subscribed'); // dismissed: Subscribe stays
  vi.stubGlobal('Notification', { permission: 'default', requestPermission: async () => 'granted' });
  await act(async () => button('Subscribe').click());
  expect(pushBadge()).toBe('Subscribed');
  expect(push.pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: new Uint8Array([1, 2, 3]) });
  await act(async () => button('Unsubscribe').click());
  expect(pushBadge()).toBe('Not subscribed');
  expect(push.subscription.unsubscribe).toHaveBeenCalled();
  expect(push.fetched).toEqual([
    ['/api/push/key', undefined],
    ['/api/push/key', undefined],
    ['/api/push/subscribe', { endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } }],
    ['/api/push/unsubscribe', { endpoint: 'https://push.example/abc' }],
  ]);
  vi.stubGlobal('Notification', { permission: 'default', requestPermission: async () => 'denied' });
  await act(async () => button('Subscribe').click());
  expect(pushBadge()).toBe('Blocked in browser');
});
test('an unregistered browser gets /sw.js registered on opening, before any Subscribe', async () => {
  const push = stubPush('granted', { registered: false });
  const screen = renderSettings('general', 'notifications');
  await screen.answer('global.settings.get', { settings: SETTINGS });
  await act(async () => undefined);
  expect(push.register).toHaveBeenCalledWith('/sw.js');
  expect(pushBadge()).toBe('Not subscribed');
});
const STATUS = { version: '3.0.1', uptimeMs: 90_000_000, updateAvailable: '3.1.0', diskFreeBytes: 42_000_000_000 };
test('Server & Updates takes a backup at once, with its button busy and every Upkeep button off, and asks before an update, a Docker prune or a restart', async () => {
  const screen = renderSettings('server', 'updates');
  await screen.show('server', STATUS);
  click('Update now');
  expect(dialog()?.textContent).toContain('A failed health check rolls it back');
  click('Cancel', dialog() as HTMLElement);
  expect(dialog()).toBeNull();
  expect(screen.calls('global.server.act')).toEqual([]);
  screen.showTab('upkeep');
  const upkeep = () => Array.from((region('Upkeep') as HTMLElement).querySelectorAll('button'));
  expect(upkeep().map((each) => each.disabled)).toEqual([false, false, false]);
  click('Take backup');
  expect(screen.calls('global.server.act')).toEqual([{ action: 'backup' }]);
  expect(button('Taking backup…').getAttribute('aria-busy')).toBe('true');
  expect(upkeep().map((each) => each.disabled)).toEqual([true, true, true]);
  await screen.answer('global.server.act', { ok: true });
  expect(upkeep().map((each) => each.disabled)).toEqual([false, false, false]);
  click('Prune Docker');
  click('Prune', dialog() as HTMLElement); // the same question serves Upkeep as it does Updates
  await screen.answer('global.server.act', { ok: true });
  screen.showTab('updates');
  click('Update now');
  click('Apply update', dialog() as HTMLElement);
  await screen.answer('global.server.act', { ok: true });
  screen.showTab('upkeep');
  click('Restart server');
  click('Restart server', dialog() as HTMLElement);
  expect(screen.calls('global.server.act')).toEqual([{ action: 'backup' }, { action: 'dockerPrune' }, { action: 'update' }, { action: 'restart' }]);
  await screen.fail('global.server.act', 'updater offline');
  expect(region('Upkeep')?.querySelector('[role="alert"]')?.textContent).toContain('Restart failed');
});
test('an Upkeep action keeps running while its tab is away, and its outcome is there on return', async () => {
  const screen = renderSettings('server', 'upkeep');
  await screen.show('server', STATUS);
  click('Take backup');
  screen.showTab('updates');
  screen.showTab('upkeep');
  expect(button('Taking backup…').getAttribute('aria-busy')).toBe('true');
  await screen.answer('global.server.act', { ok: true });
});
test('the governor\'s partition is tuned in place: a count or Auto saves, re-asks the live status at once, and a refused save says so', async () => {
  const screen = renderSettings('server', 'resources');
  await screen.answer('global.settings.get', { settings: { ...SETTINGS, governorReservedCores: null, governorTestSlots: 3, governorCoresPerTest: null, governorMaxParallelSlices: null } });
  const governorStatus = { pressure: 'normal', usableCores: 20, reservedCores: 2, testSlots: 3, coresPerTestSlot: 6, agentPoolCores: 18, agentCap: 10, autoMaxParallelSlices: 5, maxParallelSlices: 5, leases: [], projects: [] };
  await screen.show('server', { version: '3.0.1', uptimeMs: 60_000, updateAvailable: null, diskFreeBytes: 20e9, governor: governorStatus });
  const field = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) as HTMLInputElement;
  expect([field('Reserved cores').value, field('Test slots').value, field('Cores per test').value]).toEqual(['', '3', '']);
  expect(button('Reset Reserved cores to Auto').disabled).toBe(true);
  act(() => setValue(field('Cores per test'), '4'));
  act(() => void field('Cores per test').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  click('Reset Test slots to Auto');
  expect(screen.calls('global.settings.set')).toEqual([{ changes: { governorCoresPerTest: 4 } }, { changes: { governorTestSlots: null } }]);
  expect(field('Test slots').value).toBe('');
  await screen.answer('global.settings.set', { ok: true }, 0);
  await screen.fail('global.settings.set', 'refused', 1);
  expect(field('Test slots').value).toBe('3');
  expect(alerts(region('Resource governor'))).toEqual([expect.stringContaining('Not saved')]);

  const parallel = field('Max parallel slices (per project)');
  expect([parallel.value, parallel.placeholder]).toEqual(['', 'Auto (5)']);
  act(() => setValue(parallel, '40'));
  act(() => void parallel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(screen.calls('global.settings.set').at(-1)).toEqual({ changes: { governorMaxParallelSlices: 10 } });
});
test('an unreachable server renders a retryable error, and Resources renders lease meters, Project load rows without a table, and Media tools', async () => {
  const hostScreen = renderSettings('server', 'resources');
  await hostScreen.endView('server', 'socket closed');
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain('Host status unavailable');
  const beforeRetry = hostScreen.subscriptions('server').length;
  click('Try again', alert as HTMLElement);
  expect(hostScreen.subscriptions('server')).toHaveLength(beforeRetry + 1);
  await hostScreen.show('server', {
    version: '3.0.1', uptimeMs: 60_000, updateAvailable: null, diskFreeBytes: 20e9,
    governor: {
      pressure: 'normal', usableCores: 16, reservedCores: 2, testSlots: 2, coresPerTestSlot: 4, agentPoolCores: 6,
      leases: [{ kind: 'agent', active: 3, cap: 6, waiting: 0 }, { kind: 'test', active: 2, cap: 2, waiting: 3 }],
      projects: [{ projectId: 'relay', activeLeases: 3, waitingLeases: 2, heldMs1h: 2_880_000, waitMs1h: 360_000, waitTimeouts1h: 1 }],
    },
    mediaTools: { ffmpeg: true, ffprobe: true, transcriber: null },
  });
  expect(document.querySelector('table')).toBeNull();
  expect(region('Resource governor')?.querySelectorAll('[aria-label="Leases"] [role="listitem"]')).toHaveLength(2);
  expect(region('Resource governor')?.querySelectorAll('[role="progressbar"]')).toHaveLength(2);
  const projectRows = region('Resource governor')?.querySelectorAll('[aria-label="Project load"] [role="listitem"]');
  expect(projectRows).toHaveLength(1);
  expect(projectRows?.[0]?.textContent).toContain('relay');
  expect(projectRows?.[0]?.textContent).toContain('1 timeout');
  expect(region('Media tools')?.textContent).toContain('Ready');
  expect(region('Media tools')?.textContent).toContain('Unavailable');
});
test('Server & Updates picks the registry connection Relay updates through: None or a registry connection, saved at once', async () => {
  const screen = renderSettings('server', 'updates');
  await screen.answer('global.settings.get', { settings: { ...SETTINGS, updateConnectionId: 'gone' } });
  const picker = () => document.querySelector<HTMLElement>('[role="combobox"][aria-label="Update registry connection"]');
  expect(picker()).toBeNull(); // waits on the connections
  const registry = (id: string, label: string) => ({
    id, integrationKey: 'docker-registry', label, config: { registry: 'docker.io', username: 'me' }, hasSecret: true, secretHint: '••••a1b2',
    status: 'connected', lastTestedAt: null, lastError: null, createdAt: 0, updatedAt: 0,
  });
  await screen.show('integrations', { catalog: [], connections: [registry('hub', 'Docker Hub · me'), registry('ghcr', 'GHCR · ci')], mcpServers: [] });
  expect(picker()?.textContent).toBe('Removed connection'); // the saved one was removed: updates fail until another is picked
  const options = () => Array.from(document.querySelectorAll('[role="option"]'));
  act(() => void picker()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  act(() => (options().find((option) => option.textContent === 'GHCR · ci') as HTMLElement).click());
  act(() => void picker()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  act(() => (options().find((option) => option.textContent?.startsWith('None')) as HTMLElement).click());
  expect(screen.calls('global.settings.set')).toEqual([{ changes: { updateConnectionId: 'ghcr' } }, { changes: { updateConnectionId: null } }]);
});

describe('UpdatesAndServicePanel', () => {
  type Status = NonNullable<ComponentProps<typeof UpdatesAndServicePanel>['status']>;
  const service = (mode: NonNullable<Status['installMode']>, extra: object = {}) => ({ mode, installed: true, enabled: true, running: true, unitName: 'relay.service', ...extra });
  function show(status: Status | null, props: Partial<ComponentProps<typeof UpdatesAndServicePanel>> = {}) {
    const onCheck = vi.fn();
    const onUpdate = vi.fn();
    const root = pageRoot();
    act(() => root.render(<UpdatesAndServicePanel status={status} busy={null} disabled={false} onCheck={onCheck} onUpdate={onUpdate} outcome={null} registry={<div>Registry picker</div>} {...props} />));
    return { onCheck, onUpdate };
  }
  const press = (label: string) => act(() => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === label)?.click());
  afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });
  test('a systemd install with an update waiting offers Update now and Release notes, and checks on demand', () => {
    const { onCheck, onUpdate } = show({ version: '3.35.0', updateAvailable: '3.36.0', installMode: 'native-systemd', service: service('native-systemd'), updateInfo: { checkedAt: 1_700_000_000_000, releaseNotesUrl: 'https://notes.test/3.36', updating: false, stage: null } });
    expect(document.querySelector('a')?.getAttribute('href')).toBe('https://notes.test/3.36');
    press('Check now');
    press('Update now');
    expect([onCheck.mock.calls.length, onUpdate.mock.calls.length]).toEqual([1, 1]);
  });
  test('a Homebrew install never updates itself: it shows brew upgrade relay, copies it, and says when it cannot', async () => {
    const copied = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText: copied } });
    show({ version: '3.35.0', updateAvailable: '3.36.0', installMode: 'homebrew', service: service('homebrew', { unitName: null }) });
    press('Copy command');
    await act(async () => undefined);
    expect(copied).toHaveBeenCalledWith('brew upgrade relay');
    expect(document.querySelector('[role="alert"]')).toBeNull();
    vi.stubGlobal('navigator', {});
    press('Copy command');
    await act(async () => undefined);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t copy the command');
    expect(document.body.textContent).toContain('Open Relay over HTTPS to copy to the clipboard.');
  });
  test('renders calm Up to date and Start at login status cues without update callout, and shows progress while updating', () => {
    const cases = [
      [service('native-systemd', { enabled: true, installed: true }), 'Enabled'],
      [service('native-systemd', { enabled: false, installed: true }), 'Not enabled'],
      [service('native-direct', { enabled: false, installed: false, unitName: null }), 'Not installed'],
    ] as const;
    for (const [svc, expected] of cases) {
      unmountPages();
      show({ version: '3.70.0', updateAvailable: null, installMode: svc.mode, service: svc });
      expect(document.body.textContent).toContain('Up to date');
      expect(document.body.textContent).not.toContain('is available');
      expect(document.body.textContent).toContain(expected);
    }
    unmountPages();
    show({ version: '3.70.0', updateAvailable: '3.71.0', installMode: 'native-systemd', service: service('native-systemd'), updateInfo: { checkedAt: 1_700_000_000_000, releaseNotesUrl: null, updating: true, stage: 'verifying' } });
    expect(document.querySelector('[role="status"]')?.textContent).toContain('Updating to v3.71.0 · verifying');
  });
});
