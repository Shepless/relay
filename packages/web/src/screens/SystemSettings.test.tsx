// @vitest-environment jsdom
import { DEFAULT_VERSION, EMPTY_CAPABILITIES } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { ThemePreference } from '../components/theme-preference';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { SystemSettings } from './SystemSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };

const SETTINGS = {
  theme: 'original', notify: true, leadDefault: null, spillWatermarkPercent: 80,
  notifyEvents: { questions: true, failures: true, usageLimit: true, releaseReady: true, milestoneReleased: true, sliceCompleted: false, updateAvailable: true, previewFailed: true, leadReplied: false },
};

const roots: Root[] = [];

/**
 * The screen on a socket over a fake wire: `calls` reads a call's inputs, `answer`/`fail` settle one of them (by
 * default the latest; `nth` counts from the first), `show` pushes a view and `endView` ends it with an error. `section` is the Settings
 * page shown and `tab` its tab; `showTab` switches tab on the same mounted screen, as the modal's tab bar does.
 */
function renderSettings(section: 'general' | 'server' = 'general', tab?: string) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  localStorage.clear();
  const preference = new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: socket });
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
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
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object, nth = -1) => say({ type: 'rpc.answer', callId: callId(name, nth), answer: { name, output } }),
    fail: (name: string, message: string, nth = -1) => say({ type: 'rpc.error', callId: callId(name, nth), error: { code: 'failed', message } }),
    show: (name: string, value: object) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === name)?.subId, rev: ++rev, view: { name, value } }),
    endView: (name: string, message: string) => say({ type: 'sub.error', subId: sent.find((each) => each.view?.name === name)?.subId, error: { code: 'failed', message } }),
  };
}

const button = (text: string, scope: ParentNode = document) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
/** The checkbox its `<label>` names. */
const checkbox = (text: string) => Array.from(document.querySelectorAll('label')).find((label) => label.textContent === text)?.querySelector<HTMLButtonElement>('[role="checkbox"]') as HTMLButtonElement;
const click = (text: string, scope?: ParentNode) => act(() => button(text, scope).click());
/** Picks the radio whose label text starts with `name`. */
const pick = (name: string) => act(() => Array.from(document.querySelectorAll('label')).find((label) => label.textContent?.startsWith(name) && label.querySelector('input[type="radio"]'))?.querySelector('input')?.click());
const radios = (group: string) =>
  Array.from(document.querySelectorAll<HTMLInputElement>(`fieldset[aria-label="${group}"] input[type="radio"]`)).map((radio) => `${radio.closest('label')?.textContent}${radio.checked ? '*' : ''}`);
/** The panel whose header starts with `title`. */
const region = (title: string) => Array.from(document.querySelectorAll('section')).find((panel) => panel.querySelector(':scope > header')?.firstChild?.textContent === title) ?? null;
/** A Stat's figure, by its label. */
const stat = (label: string) => Array.from(document.querySelectorAll('span')).find((each) => each.textContent === label)?.nextElementSibling?.textContent;
const chrome = () => document.querySelector('[data-slot="settings-chrome-fallback"]')?.textContent;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

const setValue = (input: HTMLInputElement, text: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
const alerts = (scope: Element | null) => Array.from(scope?.querySelectorAll('[role="alert"]') ?? []).map((alert) => alert.textContent);

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

test('General opens on Appearance alone, as grey bars until the settings are read, then seven tints and one flat list of six highlights', async () => {
  const screen = renderSettings();
  expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(radios('Highlight')).toEqual([]);
  expect(chrome() ?? '').toBe(''); // nothing is "Saved" before the settings are read
  await screen.answer('global.settings.get', { settings: SETTINGS });
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(radios('Highlight')).toEqual(['Violet*', 'Amber', 'Sky', 'Emerald', 'Rose', 'Silver']);
  expect(radios('Surface tint')).toEqual(['OriginalNeutral*', 'ObsidianSoft black', 'ZincCool gray', 'SlateDeep navy', 'PitchNear black', 'AshWarm gray', 'PineDeep green']);
  expect(document.body.textContent).not.toMatch(/From the logo|Calm/);
  expect(['Appearance', 'Lead', 'Notifications', 'Global house rules', 'Host'].map((title) => region(title) !== null)).toEqual([true, false, false, false, false]);
  expect(chrome() ?? '').toBe(''); // Appearance is not an auto-saved global.settings tab

  pick('Pitch');
  expect(radios('Surface tint')).toContain('PitchNear black*');
  pick('Rose');
  expect(radios('Highlight')).toContain('Rose*');
  expect(document.documentElement.dataset['accent']).toBe('rose');
  expect(screen.calls('global.settings.set')).toEqual([{ changes: { theme: 'pitch' } }, { changes: { accent: 'rose' } }]);

  await screen.fail('global.settings.set', 'disk full');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('disk full');
});

test('General shows only the tab named, keeps the settings it read across tab switches, and reads the others\' own data only when opened', async () => {
  const screen = renderSettings();
  await screen.answer('global.settings.get', { settings: SETTINGS });
  const shown = () => ['Appearance', 'Lead', 'Notifications', 'Global house rules'].filter((title) => region(title) !== null);
  expect(shown()).toEqual(['Appearance']);
  expect(screen.calls('global.rules')).toEqual([]);

  for (const [tab, title, status] of [['lead', 'Lead', 'Saved'], ['notifications', 'Notifications', 'Saved'], ['rules', 'Global house rules', '']] as const) {
    screen.showTab(tab);
    expect(shown()).toEqual([title]);
    expect(chrome() ?? '').toBe(status); // only the auto-saved tabs say Saved; House rules saves by its own button
  }
  expect(screen.calls('global.rules')).toEqual([{ op: 'get' }]);
  screen.showTab('bogus'); // a tab the section lacks is its first
  expect(shown()).toEqual(['Appearance']);
  expect(screen.calls('global.settings.get')).toHaveLength(1);
});

test('General says why the settings could not be read and reads them again on Retry', async () => {
  const screen = renderSettings();
  await screen.fail('global.settings.get', 'host down');
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Couldn't read settings");
  expect(alert?.textContent).toContain('host down');
  expect(document.querySelector('[aria-busy="true"]')).toBeNull(); // the theme controls work without the settings
  expect(radios('Highlight')).toHaveLength(6);
  expect(chrome() ?? '').toBe('');

  click('Retry');
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(screen.calls('global.settings.get')).toHaveLength(2);
  await screen.answer('global.settings.get', { settings: SETTINGS });
  expect(radios('Highlight')).toHaveLength(6);
});

test('Global house rules load from global.rules, save only once edited, and say why a refused save failed', async () => {
  const screen = renderSettings('general', 'rules');
  await screen.answer('global.settings.get', { settings: SETTINGS });
  expect(screen.calls('global.rules')).toEqual([{ op: 'get' }]);
  const rules = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Global house rules"]');
  const save = () => (region('Global house rules') as HTMLElement).querySelector('button') as HTMLButtonElement;
  expect(rules()).toBeNull(); // waits on the server's answer
  await screen.answer('global.rules', { content: 'Be kind.' });
  expect(rules()?.value).toBe('Be kind.');
  expect(save().disabled).toBe(true);

  const setText = (text: string) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(rules(), text);
    rules()?.dispatchEvent(new Event('input', { bubbles: true }));
  };
  act(() => setText('Be kind.\nTest first.'));
  expect(save().disabled).toBe(false);
  click('Save', region('Global house rules') as HTMLElement);
  expect(screen.calls('global.rules').at(-1)).toEqual({ op: 'set', content: 'Be kind.\nTest first.' });
  expect(save().getAttribute('aria-busy')).toBe('true');
  await screen.answer('global.rules', { content: 'Be kind.\nTest first.' });
  expect(save().disabled).toBe(true);

  act(() => setText('Nope'));
  click('Save', region('Global house rules') as HTMLElement);
  await screen.fail('global.rules', 'disk full');
  expect(alerts(region('Global house rules'))).toEqual(['Not saved: disk full']);
  expect(rules()?.value).toBe('Nope'); // the edit stays so it can be saved again
});

test('settings save what was chosen: Lead default, spill watermark, push and each event; each refused save puts back its own confirmed value', async () => {
  const screen = renderSettings('general', 'lead');
  await screen.answer('global.settings.get', { settings: SETTINGS });
  await screen.show('subscriptions', {
    subscriptions: [{
      id: 'work', label: 'Claude Work', providerKey: 'claude', launch: { command: 'claude', args: [], env: {} }, status: 'ready', lastError: null, lastProbedAt: null,
      auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] }, capabilities: EMPTY_CAPABILITIES, options: [],
      models: [{ id: 'opus', label: 'Opus' }], version: DEFAULT_VERSION, quotaWindows: [],
    }],
  });

  const pill = button('Model and effort');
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

  // the 40 is confirmed; the 100 and the earlier Lead default are refused, each rolling back and saying so on its own row
  await screen.answer('global.settings.set', { ok: true }, 1);
  await screen.fail('global.settings.set', 'too high', 2);
  await screen.fail('global.settings.set', 'no runner', 0);
  expect(percent.value).toBe('40');
  expect(alerts(region('Lead'))).toEqual(['Not saved: no runner', 'Not saved: too high']);

  screen.showTab('notifications'); // the failed saves stay with the settings, which live above the tabs
  expect(chrome()).toBe('Not saved');
  act(() => checkbox('Slice completed').click());
  click('Push notifications');
  expect(screen.calls('global.settings.set').slice(3)).toEqual([
    { changes: { notifyEvents: { ...SETTINGS.notifyEvents, sliceCompleted: true } } },
    { changes: { notify: false } },
  ]);
  expect(screen.calls('global.settings.set').slice(0, 3)).toEqual([
    { changes: { leadDefault: { runner: 'work', model: 'opus', effort: 'medium' } } },
    { changes: { spillWatermarkPercent: 40 } },
    { changes: { spillWatermarkPercent: 100 } },
  ]);
  expect(checkbox('Questions for you').disabled).toBe(true); // push off: the events wait

  await screen.fail('global.settings.set', 'disk full');
  expect(button('Push notifications').getAttribute('aria-checked')).toBe('true');
  expect(alerts(region('Notifications'))).toEqual(['Not saved: disk full']);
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

const pushBadge = () => region('Notifications')?.querySelector('[role="group"][aria-label="This browser"]')?.firstElementChild?.textContent;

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

test('an unregistered browser gets /sw.js registered, and a localhost VAPID subject shows the Apple push warning on opening, before any Subscribe', async () => {
  const push = stubPush('granted', { registered: false, subjectWarning: true });
  const screen = renderSettings('general', 'notifications');
  await screen.answer('global.settings.get', { settings: SETTINGS });
  await act(async () => undefined);
  expect(push.register).toHaveBeenCalledWith('/sw.js');
  expect(pushBadge()).toBe('Not subscribed');
  expect(region('Notifications')?.textContent).toContain('RELAY_VAPID_SUBJECT');
});

test('a host with a real VAPID subject shows no Apple push warning', async () => {
  stubPush('granted');
  const screen = renderSettings('general', 'notifications');
  await screen.answer('global.settings.get', { settings: SETTINGS });
  await act(async () => undefined);
  expect(pushBadge()).toBe('Not subscribed');
  expect(document.body.textContent).not.toContain('RELAY_VAPID_SUBJECT');
});

const STATUS = { version: '3.0.1', uptimeMs: 90_000_000, updateAvailable: '3.1.0', diskFreeBytes: 42_000_000_000 };
const panels = ['Host', 'Access & Network', 'Updates & Service', 'Resource governor', 'Media tools', 'Upkeep'];
const shownPanels = () => panels.filter((title) => region(title) !== null);

test('Server & Updates shows only the tab named, each with its own panels, without reading the server again', async () => {
  const screen = renderSettings('server');
  await screen.show('server', { ...STATUS, governor: { pressure: 'normal', usableCores: 8, reservedCores: 2, testSlots: 2, leases: [], projects: [] }, mediaTools: { ffmpeg: true, ffprobe: true, transcriber: null } });
  expect(['Version', 'Uptime', 'Active engines'].map(stat)).toEqual(['3.0.1', '1d 1h', '—']);
  expect(shownPanels()).toEqual(['Host']);
  const tabs: readonly [string, readonly string[]][] = [
    ['access', ['Access & Network']], ['updates', ['Updates & Service']], ['resources', ['Resource governor', 'Media tools']], ['upkeep', ['Upkeep']],
  ];
  for (const [tab, titles] of tabs) {
    screen.showTab(tab);
    expect(shownPanels()).toEqual(titles);
    expect(chrome() ?? '').toBe(''); // the server's tabs act by their own buttons, so none says Saved
  }
  expect(screen.calls('global.server.status')).toEqual([]);
});

test('Server & Updates takes a backup at once, with its button busy and every Upkeep button off, and asks before an update, a Docker prune or a restart', async () => {
  const screen = renderSettings('server', 'updates');
  await screen.show('server', STATUS);
  expect(region('Updates & Service')?.textContent).toContain('v3.1.0 is available');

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
  expect(button('Taking backup…').querySelector('svg')).not.toBeNull(); // the spinner
  expect(upkeep().map((each) => each.disabled)).toEqual([true, true, true]);
  await screen.answer('global.server.act', { ok: true });
  expect(upkeep().map((each) => each.disabled)).toEqual([false, false, false]);
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Backup taken');

  click('Prune Docker');
  click('Prune', dialog() as HTMLElement); // the same question serves Upkeep as it does Updates
  await screen.answer('global.server.act', { ok: true });
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Docker pruned');

  screen.showTab('updates');
  click('Update now');
  click('Apply update', dialog() as HTMLElement);
  await screen.answer('global.server.act', { ok: true });

  screen.showTab('upkeep');
  click('Restart server');
  click('Restart server', dialog() as HTMLElement);
  expect(screen.calls('global.server.act')).toEqual([{ action: 'backup' }, { action: 'dockerPrune' }, { action: 'update' }, { action: 'restart' }]);
  await screen.fail('global.server.act', 'updater offline');
  expect(region('Upkeep')?.querySelector('[role="alert"]')?.textContent).toBe('Restart failed: updater offline');
});

test('an Upkeep action keeps running while its tab is away, and its outcome is there on return', async () => {
  const screen = renderSettings('server', 'upkeep');
  await screen.show('server', STATUS);
  click('Take backup');
  screen.showTab('host');
  screen.showTab('upkeep');
  expect(button('Taking backup…').getAttribute('aria-busy')).toBe('true');
  await screen.answer('global.server.act', { ok: true });
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Backup taken');
});

test('Server & Updates holds Upkeep until the host answers, and says on Host and Resources when it never did', async () => {
  const screen = renderSettings('server', 'host');
  expect(region('Host')?.querySelectorAll('[aria-hidden="true"]')).toHaveLength(3); // grey bars, not figures
  screen.showTab('resources');
  expect(region('Resources')?.querySelector('[aria-busy="true"]')).not.toBeNull();
  screen.showTab('upkeep');
  expect(Array.from((region('Upkeep') as HTMLElement).querySelectorAll('button')).map((each) => each.disabled)).toEqual([true, true, true]);

  await screen.endView('server', 'host unreachable');
  for (const tab of ['host', 'resources']) {
    screen.showTab(tab);
    expect(alerts(document.body)).toEqual(['Host status unavailableCould not read live status from the server.']);
    expect(shownPanels()).toEqual([]);
  }
});

test('Server & Updates says plainly when the server reports no resource telemetry', async () => {
  const screen = renderSettings('server', 'resources');
  await screen.show('server', STATUS);
  expect(document.body.textContent).toContain('Resource telemetry is not reported by this server.');
  expect(shownPanels()).toEqual([]);
});

test('Server & Updates follows the server view live: CPU line and memory and disk donuts, with no polling call of its own', async () => {
  const screen = renderSettings('server');
  await screen.show('server', {
    version: '3.0.1', uptimeMs: 60_000, updateAvailable: null, diskFreeBytes: 20e9,
    cpu: { percent: 23.4, load1m: 1.5, cores: 4 }, memory: { usedBytes: 12e9, totalBytes: 16e9, rssBytes: 2e8 },
    disk: { freeBytes: 20e9, totalBytes: 200e9, usedBytes: 180e9 }, engines: { active: 1, total: 3 },
  });
  expect(['Version', 'Uptime', 'Active engines'].map(stat)).toEqual(['3.0.1', '1m', '1 of 3']);
  const meter = (label: string) => document.querySelector(`[role="group"][aria-label="${label}"]`);
  const chart = (name: string) => meter(name)?.querySelector('svg[role="img"]');
  expect(meter('CPU usage')?.textContent).toBe('CPU usage23%4 cores · load 1.50');
  expect(meter('Memory usage')?.textContent).toBe('Memory usage12.0 / 16.0 GBRelay 200 MB');
  expect(meter('Free disk')?.textContent).toBe('Free disk20.0 GB180.0 of 200.0 GB used');
  expect(['CPU usage', 'Memory usage', 'Free disk'].map((label) => chart(label)?.getAttribute('aria-label'))).toEqual([
    'CPU usage over the last 1 readings', 'Memory usage: 75% used', 'Disk: 90% used',
  ]);
  expect(chart('CPU usage')?.querySelector('polyline')).toBeNull();
  expect(chart('Memory usage')?.querySelectorAll('circle')[1]?.getAttribute('stroke-dasharray')).toBe('75 25');

  await screen.show('server', { version: '3.0.1', uptimeMs: 65_000, updateAvailable: null, diskFreeBytes: 20e9, cpu: { percent: 80, load1m: 3, cores: 4 } });
  expect(meter('CPU usage')?.textContent).toContain('80%');
  expect(chart('CPU usage')?.getAttribute('aria-label')).toBe('CPU usage over the last 2 readings');
  expect(chart('CPU usage')?.querySelector('polyline')?.getAttribute('points')).toBe('0.0,27.6 120.0,7.2');
  expect(screen.calls('global.server.status')).toEqual([]);
});

test('Server & Updates shows video keyframe (ffmpeg/ffprobe) and audio transcript (whisper) tool availability', async () => {
  const screen = renderSettings('server', 'resources');
  const mediaText = () => region('Media tools')?.textContent ?? '';
  const mediaBadges = () => Array.from(region('Media tools')?.querySelectorAll('span.inline-flex.h-5') ?? []).map((badge) => badge.textContent);

  await screen.show('server', {
    version: '3.0.1', uptimeMs: 60_000, updateAvailable: null, diskFreeBytes: 20e9,
    mediaTools: { ffmpeg: true, ffprobe: true, transcriber: 'whisper-cli' },
  });
  expect(mediaText()).toContain('Video keyframes');
  expect(mediaText()).toContain('ffmpeg & ffprobe');
  expect(mediaText()).toContain('Audio transcripts');
  expect(mediaText()).toContain('whisper-cli');
  expect(mediaBadges()).toEqual(['Ready', 'Ready']);

  await screen.show('server', {
    version: '3.0.1', uptimeMs: 65_000, updateAvailable: null, diskFreeBytes: 20e9,
    mediaTools: { ffmpeg: true, ffprobe: false, transcriber: null },
  });
  expect(mediaText()).toContain('missing ffprobe');
  expect(mediaText()).toContain('install whisper or whisper-cli');
  expect(mediaBadges()).toEqual(['Partial', 'Unavailable']);

  await screen.show('server', {
    version: '3.0.1', uptimeMs: 70_000, updateAvailable: null, diskFreeBytes: 20e9,
    mediaTools: { ffmpeg: false, ffprobe: false, transcriber: null },
  });
  expect(mediaText()).toContain('install ffmpeg & ffprobe');
  expect(mediaBadges()).toEqual(['Unavailable', 'Unavailable']);
});

test('Server & Updates shows the resource governor: pressure, cores, leases per kind and project load, and leaves it out when the server does not say', async () => {
  const screen = renderSettings('server', 'resources');
  const governor = () => region('Resource governor');
  await screen.show('server', {
    version: '3.0.1', uptimeMs: 60_000, updateAvailable: null, diskFreeBytes: 20e9,
    governor: {
      pressure: 'saturated', usableCores: 8, reservedCores: 2, testSlots: 2, coresPerTestSlot: 2, agentPoolCores: 2,
      leases: [{ kind: 'agent', active: 3, waiting: 1, cap: 4 }, { kind: 'chat', active: 1, waiting: 0, cap: 8 }, { kind: 'test', active: 2, waiting: 3, cap: 2 }],
      projects: [{ projectId: 'p-a', activeLeases: 4, waitingLeases: 2, heldMs1h: 1_800_000, waitMs1h: 45_000, waitTimeouts1h: 1 }],
    },
  });
  expect(governor()?.querySelector('[data-tone]')?.textContent).toBe('Saturated');
  expect(governor()?.querySelector('[data-tone]')?.className).toContain('text-warning');
  expect(governor()?.textContent).toContain('8 usable cores · 2 reserved · 2 test slots × 2 cores · 2 agent pool cores');
  expect(Array.from(governor()?.querySelectorAll('[aria-label="Leases"] li') ?? []).map((item) => item.textContent)).toEqual([
    'agent 3/4 active · 1 waiting', 'chat 1/8 active · 0 waiting', 'test 2/2 active · 3 waiting',
  ]);
  expect(Array.from(document.querySelectorAll('table[aria-label="Project load"] tbody td')).map((cell) => cell.textContent)).toEqual(['p-a', '4', '2', '30m', '45s', '1']);

  await screen.show('server', {
    version: '3.0.1', uptimeMs: 65_000, updateAvailable: null, diskFreeBytes: 20e9,
    governor: { pressure: 'critical', usableCores: 8, reservedCores: 2, testSlots: 2, leases: [], projects: [] },
  });
  expect(governor()?.querySelector('[data-tone]')?.textContent).toBe('Critical');
  expect(document.querySelector('table[aria-label="Project load"]')).toBeNull();

  await screen.show('server', { version: '3.0.1', uptimeMs: 70_000, updateAvailable: null, diskFreeBytes: 20e9 });
  expect(governor()).toBeNull();
});

test('the governor\'s partition is tuned in place: a count or Auto saves, re-asks the live status at once, and a refused save says so', async () => {
  const screen = renderSettings('server', 'resources');
  await screen.answer('global.settings.get', { settings: { ...SETTINGS, governorReservedCores: null, governorTestSlots: 3, governorCoresPerTest: null } });
  const governorStatus = { pressure: 'normal', usableCores: 20, reservedCores: 2, testSlots: 3, coresPerTestSlot: 6, agentPoolCores: 18, leases: [], projects: [] };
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
  expect(alerts(region('Resource governor'))).toEqual(['Not saved: refused']);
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
  expect(options().map((option) => option.textContent)).toEqual(['None (anonymous / default registry)', 'Docker Hub · me', 'GHCR · ci', 'Removed connection']);
  act(() => (options().find((option) => option.textContent === 'GHCR · ci') as HTMLElement).click());
  expect(picker()?.textContent).toBe('GHCR · ci');
  act(() => void picker()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  act(() => (options().find((option) => option.textContent?.startsWith('None')) as HTMLElement).click());
  expect(screen.calls('global.settings.set')).toEqual([{ changes: { updateConnectionId: 'ghcr' } }, { changes: { updateConnectionId: null } }]);
});
