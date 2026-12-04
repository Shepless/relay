// Global Settings › Notifications.
import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import {
  DEFAULT_NOTIFICATION_PREFS,
  NOTIFICATION_EVENTS,
  type NotificationEventPrefs,
} from '../../../src/shared/notifications';
import { registerHostAdapter } from '../hostAdapter';
import { ClockProvider } from '../ui';
import {
  GlobalSettingsSection,
} from './Sections';
import {
  noop,
  createBridge,
  flushMicrotasks,
  setWebAdapter,
  setElectronAdapter,
  type FakeNode,
  type FakeDom,
  mountFakeRoot,
  click,
  tabByLabel,
  sampleHealth,
} from './settingsTestKit';

suite('Split Settings: interactive scoping & controlled tab callbacks', () => {
  let dom: FakeDom;
  let container: FakeNode;
  let root: Root;

  setup(() => {
    ({ dom, container, root } = mountFakeRoot());
  });

  teardown(async () => {
    await act(async () => {
      root.unmount();
    });
    registerHostAdapter(null);
    dom.restore();
  });

  test('Global Settings › Notifications renders all 9 event toggles with defaults, gates on master switch, and persists via host.app.set', async () => {
    setWebAdapter(true);
    const setCalls: any[] = [];
    let currentPrefs: { startAtLogin: boolean; notify: boolean; notifyEvents?: Partial<NotificationEventPrefs> } = {
      startAtLogin: true,
      notify: true,
    };

    const bridge = createBridge({
      'host.theme.get': () => ({ theme: 'original' }),
      'host.app.get': () => currentPrefs,
      'host.app.set': (params) => {
        setCalls.push(params);
        if (typeof params.notify === 'boolean') {
          currentPrefs = { ...currentPrefs, notify: params.notify };
        }
        if (params.notifyEvents) {
          currentPrefs = {
            ...currentPrefs,
            notifyEvents: { ...currentPrefs.notifyEvents, ...params.notifyEvents },
          };
        }
        return { problem: null };
      },
    });

    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection
            bridge={bridge}
            health={sampleHealth}
            activeTab="notifications"
            onCopyHealth={noop}
            onClearHealth={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });

    assert.equal(tabByLabel(container, 'Notifications').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Needs your attention'));
    assert.ok(container.textContent.includes('Progress & updates'));

    const switchFor = (label: string) => {
      const found = container.findAll((node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === label)[0];
      assert.ok(found, `Expected switch "${label}" to exist`);
      return found;
    };

    assert.equal(switchFor('Notifications').getAttribute('aria-checked'), 'true');
    // Approach B: the master switch leads, alone in its own card; every event is a hairline field row
    const classed = (name: string) => container.findAll((node) => node.className.split(' ').includes(name));
    const master = classed('gs-master');
    assert.equal(master.length, 1, 'one master card');
    assert.equal(master[0].findAll((node) => node.getAttribute('role') === 'switch').length, 1);
    assert.equal(master[0].findAll((node) => node.getAttribute('aria-label') === 'Notifications').length, 1);
    assert.equal(classed('gs-ngroup').length, 2, 'two event groups');
    for (const group of classed('gs-ngroup')) {
      const rows = group.findAll((node) => node.className.split(' ').includes('ps-field'));
      assert.equal(rows.length, group.findAll((node) => node.getAttribute('role') === 'switch').length, 'each switch in its own hairline row');
    }
    assert.equal(classed('gs-ngroup').reduce((n, group) => n + group.findAll((node) => node.getAttribute('role') === 'switch').length, 0), NOTIFICATION_EVENTS.length);
    assert.equal(classed('k-settings').length, 0, 'no old bordered settings group left');
    assert.equal(NOTIFICATION_EVENTS.length, 9);
    for (const ev of NOTIFICATION_EVENTS) {
      assert.ok(container.textContent.includes(ev.label), `Expected label "${ev.label}"`);
      assert.ok(container.textContent.includes(ev.description), `Expected description for "${ev.key}"`);
      assert.equal(
        switchFor(ev.label).getAttribute('aria-checked'),
        String(DEFAULT_NOTIFICATION_PREFS[ev.key]),
        `Default state for ${ev.key}`,
      );
    }

    // Individual event toggles persist immediately via host.app.set (notifyEvents)
    await act(async () => {
      click(switchFor('Slice completed'));
      await flushMicrotasks();
    });
    assert.equal(switchFor('Slice completed').getAttribute('aria-checked'), 'true');
    assert.deepEqual(setCalls.at(-1), { notifyEvents: { sliceCompleted: true } });

    await act(async () => {
      click(switchFor('Questions & decisions'));
      await flushMicrotasks();
    });
    assert.equal(switchFor('Questions & decisions').getAttribute('aria-checked'), 'false');
    assert.deepEqual(setCalls.at(-1), { notifyEvents: { questions: false } });

    // Turning off master Notifications switch disables/mutes groups and blocks per-event toggles
    await act(async () => {
      click(switchFor('Notifications'));
      await flushMicrotasks();
    });
    assert.equal(switchFor('Notifications').getAttribute('aria-checked'), 'false');
    assert.deepEqual(setCalls.at(-1), { notify: false });

    const disabledGroups = container.findAll((node) => node.getAttribute('aria-disabled') === 'true');
    assert.equal(disabledGroups.length, 2, 'both event groups are marked aria-disabled when master switch is off');
    assert.ok(disabledGroups.every((group) => group.className.split(' ').includes('is-off')), 'both event groups are dimmed');
    assert.ok(disabledGroups.every((group) => !group.style.opacity), 'dimming comes from app.css, not an inline style');
    assert.equal(switchFor('Notifications').getAttribute('aria-disabled'), null, 'the master switch itself stays usable');
    assert.ok(disabledGroups.every((group) => group.getAttribute('inert') !== null), 'both event groups are inert when master switch is off');

    const callsWhileOff = setCalls.length;
    await act(async () => {
      click(switchFor('Lead finished replying'));
      await flushMicrotasks();
    });
    assert.equal(setCalls.length, callsWhileOff, 'clicking an event switch while master is off does not persist');
    assert.equal(switchFor('Lead finished replying').getAttribute('aria-checked'), 'false');

    // Re-enabling master switch restores event toggle interactivity
    await act(async () => {
      click(switchFor('Notifications'));
      await flushMicrotasks();
    });
    assert.equal(container.findAll((node) => node.getAttribute('aria-disabled') === 'true').length, 0);
    assert.equal(container.findAll((node) => node.getAttribute('inert') !== null).length, 0);
    assert.equal(container.findAll((node) => node.className.split(' ').includes('is-off')).length, 0);
    await act(async () => {
      click(switchFor('Lead finished replying'));
      await flushMicrotasks();
    });
    assert.equal(switchFor('Lead finished replying').getAttribute('aria-checked'), 'true');
    assert.deepEqual(setCalls.at(-1), { notifyEvents: { leadReplied: true } });
  });

  test('Global Settings › Notifications shows Web Push controls, test notification feedback, local fallback, and save errors', async () => {
    setWebAdapter(true);
    const savedGlobals = {
      PushManager: (globalThis as any).PushManager,
      Notification: (globalThis as any).Notification,
      serviceWorker: Object.getOwnPropertyDescriptor(globalThis.navigator, 'serviceWorker'),
      atob: (globalThis as any).atob,
    };

    try {
      let currentSub: { endpoint: string; options?: { applicationServerKey: ArrayBuffer }; toJSON(): unknown; unsubscribe(): Promise<boolean> } | null = null;
      let permission: NotificationPermission = 'default';
      const localNotifications: { title: string; options: any }[] = [];
      let testEndpointResponse = { ok: true, status: 200, body: { ok: true, sent: 1, message: 'Sent test notification to 1 device.' } };
      const fetchCalls: { url: string; method?: string; headers?: Record<string, string> }[] = [];

      class FakeNotification {
        static get permission() {
          return permission;
        }
        static async requestPermission() {
          permission = 'granted';
          return permission;
        }
        constructor(title: string, options?: any) {
          localNotifications.push({ title, options });
        }
      }

      const appServerKey = Uint8Array.from([1, 2, 3, 4]).buffer;
      const fakeReg = {
        pushManager: {
          getSubscription: async () => currentSub,
          subscribe: async () => {
            currentSub = {
              endpoint: 'https://push.example/sub-1',
              options: { applicationServerKey: appServerKey },
              toJSON: () => ({ endpoint: 'https://push.example/sub-1', keys: { p256dh: 'k1', auth: 'a1' } }),
              unsubscribe: async () => {
                currentSub = null;
                return true;
              },
            };
            return currentSub;
          },
        },
      };

      (globalThis as any).window.PushManager = function PushManager() {};
      (globalThis as any).window.Notification = FakeNotification;
      (globalThis as any).PushManager = (globalThis as any).window.PushManager;
      (globalThis as any).Notification = FakeNotification;
      (globalThis as any).atob = (b64: string) => Buffer.from(b64, 'base64').toString('binary');
      Object.defineProperty(globalThis.navigator, 'serviceWorker', {
        configurable: true,
        value: {
          ready: Promise.resolve(fakeReg),
          getRegistration: async () => undefined,
        },
      });

      (globalThis as any).fetch = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
        fetchCalls.push({ url, method: init?.method, headers: init?.headers });
        if (url === '/api/push/key') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, publicKey: Buffer.from([1, 2, 3, 4]).toString('base64url') }),
          };
        }
        if (url === '/api/push/subscribe' || url === '/api/push/unsubscribe') {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (url === '/api/push/test') {
          return {
            ok: testEndpointResponse.ok,
            status: testEndpointResponse.status,
            json: async () => testEndpointResponse.body,
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      };

      let shouldFailSave = false;
      const bridge = createBridge({
        'host.theme.get': () => ({ theme: 'original' }),
        'host.app.get': () => ({ startAtLogin: true, notify: true, notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS } }),
        'host.app.set': () => (shouldFailSave ? { problem: 'Disk full: could not save settings.' } : { problem: null }),
      });

      await act(async () => {
        root.render(
          <ClockProvider>
            <GlobalSettingsSection
              bridge={bridge}
              health={sampleHealth}
              activeTab="notifications"
              onCopyHealth={noop}
              onClearHealth={noop}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });

      const buttonByText = (text: string) => {
        const btn = container.findAll((node) => node.tagName === 'BUTTON' && node.textContent === text)[0];
        assert.ok(btn, `Expected button "${text}" to exist`);
        return btn;
      };

      // Initial unsubscribed state -> Enable on this device
      assert.ok(container.textContent.includes('Not enabled on this device yet'));
      await act(async () => {
        click(buttonByText('Enable on this device'));
        await flushMicrotasks();
      });
      assert.ok(container.textContent.includes('Push notifications enabled on this device.'));
      assert.ok(container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Disable on this device').length === 1);

      // Send test notification -> POST /api/push/test success feedback
      await act(async () => {
        click(buttonByText('Send test notification'));
        await flushMicrotasks();
      });
      const testCall = fetchCalls.find((c) => c.url === '/api/push/test');
      assert.ok(testCall, 'called /api/push/test');
      assert.equal(testCall.method, 'POST');
      assert.equal(testCall.headers?.['X-Relay-Action'], '1');
      assert.equal(container.findAll((n) => n.getAttribute('role') === 'status')[0]?.textContent, 'Sent test notification to 1 device.');

      // Disable on this device
      await act(async () => {
        click(buttonByText('Disable on this device'));
        await flushMicrotasks();
      });
      assert.ok(container.textContent.includes('Push notifications disabled on this device.'));
      assert.ok(container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Enable on this device').length === 1);

      // When /api/push/test succeeds for another device while this browser is unsubscribed with permission granted -> also fires local browser notification
      testEndpointResponse = {
        ok: true,
        status: 200,
        body: { ok: true, sent: 1, message: 'Sent test notification to 1 device.' },
      };
      await act(async () => {
        click(buttonByText('Send test notification'));
        await flushMicrotasks();
      });
      assert.equal(localNotifications.length, 1);
      assert.equal(
        container.findAll((n) => n.getAttribute('role') === 'status')[0]?.textContent,
        'Sent test notification to 1 device. Also sent local browser notification.',
      );

      // When /api/push/test reports no subscribed devices and browser permission is granted -> local browser notification fallback
      testEndpointResponse = {
        ok: true,
        status: 200,
        body: { ok: false, sent: 0, message: 'No devices are subscribed to push notifications yet.' },
      };
      await act(async () => {
        click(buttonByText('Send test notification'));
        await flushMicrotasks();
      });
      assert.equal(localNotifications.length, 2);
      assert.equal(localNotifications[1].title, 'Relay · Test notification');
      assert.equal(container.findAll((n) => n.getAttribute('role') === 'status')[0]?.textContent, 'Sent local browser test notification.');

      // When /api/push/test reports no subscribed devices and browser permission is NOT granted -> alert feedback
      permission = 'denied';
      await act(async () => {
        click(buttonByText('Send test notification'));
        await flushMicrotasks();
      });
      assert.equal(
        container.findAll((n) => n.getAttribute('role') === 'alert')[0]?.textContent,
        'No devices are subscribed to push notifications yet.',
      );

      // Failed host.app.set surfaces feedback and reverts toggle; subsequent clean save clears stale error banner
      shouldFailSave = true;
      const sliceSwitch = container.findAll((n) => n.getAttribute('role') === 'switch' && n.getAttribute('aria-label') === 'Slice completed')[0];
      await act(async () => {
        click(sliceSwitch);
        await flushMicrotasks();
      });
      assert.equal(
        container.findAll((n) => n.getAttribute('role') === 'alert')[0]?.textContent,
        'Disk full: could not save settings.',
      );
      assert.equal(sliceSwitch.getAttribute('aria-checked'), 'false');

      shouldFailSave = false;
      await act(async () => {
        click(sliceSwitch);
        await flushMicrotasks();
      });
      assert.equal(container.findAll((n) => n.getAttribute('role') === 'alert').length, 0, 'clean save clears prior failure feedback');
      assert.equal(sliceSwitch.getAttribute('aria-checked'), 'true');
    } finally {
      (globalThis as any).PushManager = savedGlobals.PushManager;
      (globalThis as any).Notification = savedGlobals.Notification;
      (globalThis as any).atob = savedGlobals.atob;
      if (savedGlobals.serviceWorker) {
        Object.defineProperty(globalThis.navigator, 'serviceWorker', savedGlobals.serviceWorker);
      } else {
        delete (globalThis.navigator as any).serviceWorker;
      }
    }
  });

  test('Global Settings › Notifications in Electron remote shell (relayDesktop.notify) hides Web Push subscribe and fires desktop.notify; General surfaces Feedback', async () => {
    setWebAdapter(true);
    const savedDesktop = (globalThis as any).window.relayDesktop;
    const desktopPayloads: { title: string; body: string; url?: string }[] = [];
    let shouldFailSave = true;

    try {
      (globalThis as any).window.relayDesktop = {
        notify: (payload: { title: string; body: string; url?: string }) => {
          desktopPayloads.push(payload);
        },
      };
      (globalThis as any).fetch = async (url: string) => {
        if (url === '/api/push/test') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, sent: 1, message: 'Sent test notification to 1 device.' }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      };

      const bridge = createBridge({
        'host.theme.get': () => ({ theme: 'original' }),
        'host.app.get': () => ({ startAtLogin: true, notify: true, notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS } }),
        'host.app.set': () => (shouldFailSave ? { problem: 'Save failed on disk.' } : { problem: null }),
      });

      await act(async () => {
        root.render(
          <ClockProvider>
            <GlobalSettingsSection
              bridge={bridge}
              health={sampleHealth}
              activeTab="notifications"
              onCopyHealth={noop}
              onClearHealth={noop}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });

      assert.ok(container.textContent.includes('This device'));
      assert.ok(container.textContent.includes('Desktop notifications are active on this device.'));
      assert.equal(container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Enable on this device').length, 0);

      const testBtn = container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Send test notification')[0];
      assert.ok(testBtn);
      await act(async () => {
        click(testBtn);
        await flushMicrotasks();
      });
      assert.equal(desktopPayloads.length, 1);
      assert.equal(desktopPayloads[0].title, 'Relay · Test notification');
      assert.equal(
        container.findAll((n) => n.getAttribute('role') === 'status')[0]?.textContent,
        'Sent test notification to 1 device. Also sent on this device.',
      );

      // General tab in Electron mode renders <Feedback> for startAtLogin errors and clears on subsequent clean save
      setElectronAdapter();
      await act(async () => {
        root.render(
          <ClockProvider>
            <GlobalSettingsSection
              bridge={bridge}
              health={sampleHealth}
              activeTab="general"
              onCopyHealth={noop}
              onClearHealth={noop}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });
      const loginSwitch = container.findAll((n) => n.getAttribute('role') === 'switch' && n.getAttribute('aria-label') === 'Start at log-in')[0];
      assert.ok(loginSwitch);
      await act(async () => {
        click(loginSwitch);
        await flushMicrotasks();
      });
      assert.equal(container.findAll((n) => n.getAttribute('role') === 'alert')[0]?.textContent, 'Save failed on disk.');

      shouldFailSave = false;
      await act(async () => {
        click(loginSwitch);
        await flushMicrotasks();
      });
      assert.equal(container.findAll((n) => n.getAttribute('role') === 'alert').length, 0);
    } finally {
      (globalThis as any).window.relayDesktop = savedDesktop;
    }
  });
});
