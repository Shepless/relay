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
 * default the latest; `nth` counts from the first), `show` pushes a view. `section` is the Settings page shown.
 */
function renderSettings(section: 'general' | 'server' = 'general') {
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
  act(() =>
    root.render(
      <TransportProvider socket={socket}>
        <TooltipProvider>
          <SystemSettings themePreference={preference} section={section} />
        </TooltipProvider>
      </TransportProvider>,
    ),
  );
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const callId = (name: string, nth: number) => named(name).at(nth)?.callId;
  let rev = 0;
  return {
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object, nth = -1) => say({ type: 'rpc.answer', callId: callId(name, nth), answer: { name, output } }),
    fail: (name: string, message: string, nth = -1) => say({ type: 'rpc.error', callId: callId(name, nth), error: { code: 'failed', message } }),
    show: (name: string, value: object) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === name)?.subId, rev: ++rev, view: { name, value } }),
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

test('General shows Appearance, Lead, Notifications and Global house rules, and Appearance offers six tints and one flat list of six highlights', async () => {
  const screen = renderSettings();
  await screen.answer('global.settings.get', { settings: SETTINGS });
  expect(radios('Highlight')).toEqual(['Violet*', 'Amber', 'Sky', 'Emerald', 'Rose', 'Silver']);
  expect(radios('Surface tint')).toEqual(['OriginalNeutral*', 'GraphiteWarm stone', 'CarbonOLED black', 'MidnightSlate navy', 'ForestDeep pine', 'EspressoDark umber']);
  expect(document.body.textContent).not.toMatch(/From the logo|Calm/);
  expect([region('Appearance'), region('Lead'), region('Notifications'), region('Global house rules'), region('Host')].map(Boolean)).toEqual([true, true, true, true, false]);
  expect(document.body.textContent).toContain('Saved');
  expect(document.body.textContent).toContain('Applies to all projects on this host');

  pick('Carbon');
  expect(radios('Surface tint')).toContain('CarbonOLED black*');
  pick('Rose');
  expect(radios('Highlight')).toContain('Rose*');
  expect(document.documentElement.dataset['accent']).toBe('rose');
  expect(screen.calls('global.settings.set')).toEqual([{ changes: { theme: 'carbon' } }, { changes: { accent: 'rose' } }]);

  await screen.fail('global.settings.set', 'disk full');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('disk full');
});

test('Global house rules load from global.rules, save only once edited, and say why a refused save failed', async () => {
  const screen = renderSettings();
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
  const screen = renderSettings();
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
  const screen = renderSettings();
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
  const screen = renderSettings();
  await screen.answer('global.settings.get', { settings: SETTINGS });
  await act(async () => undefined);
  expect(push.register).toHaveBeenCalledWith('/sw.js');
  expect(pushBadge()).toBe('Not subscribed');
  expect(region('Notifications')?.textContent).toContain('RELAY_VAPID_SUBJECT');
});

test('a host with a real VAPID subject shows no Apple push warning', async () => {
  stubPush('granted');
  const screen = renderSettings();
  await screen.answer('global.settings.get', { settings: SETTINGS });
  await act(async () => undefined);
  expect(pushBadge()).toBe('Not subscribed');
  expect(document.body.textContent).not.toContain('RELAY_VAPID_SUBJECT');
});

test('Server & Updates shows status, takes a backup at once, and asks before an update, a Docker prune or a restart', async () => {
  const screen = renderSettings('server');
  await screen.show('server', { version: '3.0.1', uptimeMs: 90_000_000, updateAvailable: '3.1.0', diskFreeBytes: 42_000_000_000 });
  expect(['Version', 'Uptime', 'Active engines'].map(stat)).toEqual(['3.0.1', '1d 1h', '—']);
  expect(['Host', 'Updates & Service', 'Upkeep'].map((title) => region(title) !== null)).toEqual([true, true, true]);
  expect(region('Updates & Service')?.textContent).toContain('v3.1.0 is available');
  expect(document.body.textContent).toContain('Update available · v3.1.0'); // and in the header's meta
  expect(document.body.textContent).toContain('Applies to all projects on this host');

  click('Take backup');
  expect(screen.calls('global.server.act')).toEqual([{ action: 'backup' }]);
  await screen.answer('global.server.act', { ok: true });
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Backup taken');

  click('Update now');
  expect(dialog()?.textContent).toContain('A failed health check rolls it back');
  click('Cancel', dialog() as HTMLElement);
  expect(dialog()).toBeNull();
  expect(screen.calls('global.server.act')).toHaveLength(1);

  click('Update now');
  click('Apply update', dialog() as HTMLElement);
  await screen.answer('global.server.act', { ok: true });
  click('Prune Docker');
  click('Prune', dialog() as HTMLElement);
  await screen.answer('global.server.act', { ok: true });
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Docker pruned');

  click('Restart server');
  click('Restart server', dialog() as HTMLElement);
  expect(screen.calls('global.server.act')).toEqual([{ action: 'backup' }, { action: 'update' }, { action: 'dockerPrune' }, { action: 'restart' }]);
  await screen.fail('global.server.act', 'updater offline');
  expect(region('Upkeep')?.querySelector('[role="alert"]')?.textContent).toBe('Restart failed: updater offline');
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
  const screen = renderSettings('server');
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
  const screen = renderSettings('server');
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
  expect(region('Updates & Service')?.textContent).toContain('Relay is up to date');
});

test('the governor\'s partition is tuned in place: a count or Auto saves, re-asks the live status at once, and a refused save says so', async () => {
  const screen = renderSettings('server');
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
  const screen = renderSettings('server');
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
