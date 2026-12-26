import type { EngineToServer, InboxItem, ServerToast, ViewPatch } from '@relay-v3/contract';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { controlStore } from '../control/fixture';
import { EngineLink, type EngineChild } from '../supervisor/ipc-bridge';
import { Multiplexer } from '../ws/multiplexer';
import { scratch } from './fixture';
import { projectMonogramIconPath } from './monogram-icon';
import { NotificationService } from './notifications';
import { loadVapidKeys, WebPush } from './push';

type EngineEvent = Extract<EngineToServer, { type: 'notify.event' }>['event'];
const ENGINE_EVENTS: readonly EngineEvent[] = ['leadReplied', 'questions', 'failures', 'usageLimit', 'releaseReady', 'milestoneReleased', 'sliceCompleted'];

const CHAT = '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9';
const OTHER_CHAT = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d';

/**
 * The assembled path, routed as `main.ts` routes it: an engine's raw IPC message through a real `EngineLink`, the
 * real multiplexer's watch presence and `NotificationService` to `WebPush`, whose decrypted push requests land in `posted`.
 */
async function host(projectName?: (projectId: string) => string | null, projectIconPath?: (projectId: string) => string | null) {
  const store = controlStore({ now: 1_000 });
  const browser = createECDH('prime256v1');
  const publicKey = browser.generateKeys();
  const auth = randomBytes(16);
  store.pushSubscriptions.save({ endpoint: 'https://push.example/a', p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') });
  const posted: Record<string, string>[] = [];
  const push = new WebPush(store, await loadVapidKeys(scratch()), async (_endpoint, { body }) => {
    posted.push(JSON.parse(decrypt(browser, publicKey, auth, body)) as Record<string, string>);
    return 201;
  });
  const mux = new Multiplexer({
    global: {},
    engines: { hold: async () => () => undefined, send: () => true },
    readView: (name) => ({ name, value: {} }) as ViewPatch['view'],
    project: { rpcs: {}, views: {}, streams: {} },
  });
  const toasts: ServerToast[] = [];
  const notifications = new NotificationService({
    settings: () => store.settings.get(),
    isWatched: (p, s) => mux.isWatched(p, s),
    push,
    onToast: (toast) => {
      toasts.push(toast);
      mux.broadcastToast(toast);
    },
    now: () => 1_234,
    ...(projectName && { projectName }),
    ...(projectIconPath && { projectIconPath }),
  });
  let sending: Promise<boolean> = Promise.resolve(false);
  let toLink: (raw: unknown) => void = () => undefined;
  const child = { connected: true, send: () => true, kill: () => true, on: (_event: string, listener: (raw: unknown) => void) => void (toLink = listener) } as unknown as EngineChild;
  new EngineLink('p-a', child, {
    store,
    leases: { receive: () => undefined, drop: () => undefined },
    route: (projectId, message) => {
      if (message.type === 'notify.event') sending = notifications.notify(projectId, message);
      else if (!mux.fromEngine(projectId, message)) throw new Error(`${message.type} from an engine is not served yet`);
    },
  }, { ready: () => undefined, leasesChanged: () => undefined });
  /** The engine says one event; answers whether a push went out for it. */
  const engine = async (eventId: string, event: EngineEvent = 'leadReplied', sessionId: string | null = CHAT, extra: object = {}): Promise<boolean> => {
    sending = Promise.resolve(false);
    toLink({ type: 'notify.event', event, eventId, sessionId, title: 'Lead', body: 'Replied', ...extra });
    return sending;
  };
  const tab = () => {
    const socket = mux.connect({ isLocal: true, send: () => undefined, close: () => undefined });
    return { watch: (projectId: string | null, sessionId: string | null) => socket.message(JSON.stringify({ type: 'client.watching', projectId, sessionId })), close: socket.closed };
  };
  return { store, posted, toasts, engine, tab, notifications };
}

/** An Inbox item as alerting hands it over: the host's update unless told otherwise. */
const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  kind: 'host_update', entityId: 'relay', occurrence: 'v9', title: 'Relay update available', subtitle: 'v9 is ready to install', occurredAt: 1,
  readAt: null, priority: 'normal', badge: 'Host update', canDismiss: true, canSnooze: true, actions: [{ verb: 'update', label: 'Update' }],
  alertKey: 'normalHostUpdate', ...over,
});

/** What a browser would read of an `aes128gcm` push body (RFC 8291). */
function decrypt(browser: ReturnType<typeof createECDH>, publicKey: Buffer, auth: Buffer, body: Buffer): string {
  const salt = body.subarray(0, 16);
  const senderKey = body.subarray(21, 21 + (body[20] as number));
  const sealed = body.subarray(21 + senderKey.length);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, senderKey]);
  const ikm = Buffer.from(hkdfSync('sha256', browser.computeSecret(senderKey), auth, info, 32));
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const decipher = createDecipheriv('aes-128-gcm', key, nonce).setAuthTag(sealed.subarray(-16));
  return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).subarray(0, -1).toString();
}

test('a chat watched in a visible tab is not pushed; an unwatched one is pushed strictly once per event id', async () => {
  const { posted, toasts, engine, tab } = await host();
  const a = tab();
  const b = tab();
  a.watch('p-a', CHAT);
  b.watch('p-a', CHAT);

  expect(await engine('e1')).toBe(false);
  // one tab hiding leaves the chat watched by the other
  b.watch(null, null);
  expect(await engine('e2')).toBe(false);
  // the same chat id in another project is not this chat; a tab on another chat does not watch it
  a.watch('p-b', CHAT);
  b.watch('p-a', OTHER_CHAT);
  expect(await engine('e3')).toBe(true);
  expect(await engine('e3')).toBe(false);
  expect(posted).toEqual([{ title: 'Lead', body: 'Replied', tag: 'e3', url: '/#/p/p-a/lead' }]);
  expect(toasts).toEqual([{ type: 'server.toast', id: 'p-a:e3', event: 'leadReplied', tone: 'info', title: 'Lead', body: 'Replied', url: '/#/p/p-a/lead', at: 1_234 }]);

  // closing the socket ends its watch
  a.watch('p-a', CHAT);
  expect(await engine('e4')).toBe(false);
  a.close();
  expect(await engine('e5')).toBe(true);
  expect(posted).toHaveLength(2);
});

test('an event with no chat behind it is pushed even while a tab watches a chat', async () => {
  const { engine, tab } = await host();
  tab().watch('p-a', CHAT);
  expect(await engine('e1', 'sliceCompleted', null, { route: 'work' })).toBe(true);
});

test('the owner turning notifications off holds back every push, and each of the 10 event toggles holds back only its own', async () => {
  const { store, engine, notifications } = await host();
  store.settings.set({ notify: false });
  expect(await engine('off', 'questions')).toBe(false);
  expect(await notifications.alert(null, item())).toBe(false);
  store.settings.set({ notify: true });

  /** Each kind's push, with that one toggle at `on` and every other kind's toggle the opposite. */
  const sent = async (on: boolean): Promise<boolean[]> => {
    const results: boolean[] = [];
    for (const event of ENGINE_EVENTS) {
      store.settings.set({ notifyEvents: Object.fromEntries(ENGINE_EVENTS.map((kind) => [kind, kind === event ? on : !on])) });
      results.push(await engine(`${event}-${String(on)}`, event, null));
    }
    return results;
  };
  expect(await sent(false)).toEqual(Array(7).fill(false));
  expect(await sent(true)).toEqual(Array(7).fill(true));
});

test('each engine notification opens its screen: Work with the slice, Releases, Lead', async () => {
  const { posted, engine } = await host();
  const SLICE = '3b4c5d6e-7f8a-4b9c-8d0e-2f3a4b5c6d7e';
  await engine('w', 'questions', null, { route: 'work', sliceId: SLICE });
  await engine('r', 'questions', null, { route: 'releases' });
  await engine('l', 'leadReplied', null);
  expect(posted.map((message) => message['url'])).toEqual([`/#/p/p-a/work?slice=${SLICE}`, '/#/p/p-a/releases', '/#/p/p-a/lead']);
});

test('an Inbox item is sent only with its type switched on and its chat unwatched, opening where it leads', async () => {
  const { store, posted, toasts, tab, notifications } = await host((projectId) => (projectId === 'p-a' ? 'relay' : null));
  const question = item({ kind: 'question', alertKey: 'highQuestion', sessionId: CHAT as never });
  tab().watch('p-a', CHAT);
  expect(await notifications.alert('p-a', question)).toBe(false);
  // Normal stays quiet until the owner switches its type on
  expect(await notifications.alert(null, item())).toBe(false);
  store.settings.set({ notifyEvents: { normalHostUpdate: true, highQuestion: false } });
  expect(await notifications.alert('p-b', question)).toBe(false);
  expect(await notifications.alert(null, item())).toBe(true);
  store.settings.set({ notifyEvents: { highQuestion: true } });
  expect(await notifications.alert('p-b', question)).toBe(true);
  expect(await notifications.alert('p-a', item({ kind: 'preview_down', priority: 'high', alertKey: 'highPreviewDown' }))).toBe(true);

  expect(posted.map((message) => message['url'])).toEqual(['/#/?settings=server.updates', `/#/p/p-b/lead?chat=${CHAT}`, '/#/p/p-a/preview']);
  expect(posted.map((message) => message['title'])).toEqual(['Relay update available', 'Relay update available', 'relay - Relay update available']);
  expect(toasts[0]).toEqual({
    type: 'server.toast', id: 'host:host_update:relay:v9', event: 'normalHostUpdate', tone: 'info', title: 'Relay update available',
    body: 'v9 is ready to install', url: '/#/?settings=server.updates', at: 1_234,
  });
});

test('a project notification title is led by its project name once, on the toast and the push', async () => {
  const { posted, toasts, engine } = await host((projectId) => (projectId === 'p-a' ? 'relay' : null));
  await engine('lead', 'leadReplied', null, { title: 'Main' });
  await engine('ask', 'questions', null, { title: 'Pick a colour' });
  await engine('slice', 'sliceCompleted', null, { title: 'Add toasts' });
  await engine('release', 'releaseReady', null, { title: 'Release v1.2.0' });
  await engine('prefixed', 'releaseReady', null, { title: 'relay - Release v1.3.0' });
  await engine('bare', 'leadReplied', null, { title: 'relay' });
  const titles = [
    'relay - Main',
    'relay - Pick a colour',
    'relay - Add toasts',
    'relay - Release v1.2.0',
    'relay - Release v1.3.0',
    'relay',
  ];
  expect(posted.map((message) => message['title'])).toEqual(titles);
  expect(toasts.map((toast) => toast.title)).toEqual(titles);
  // a named project's pushes carry its monogram; an unnamed or host-only one carries no icon
  const icon = projectMonogramIconPath('relay');
  expect(icon).toMatch(/^\/icons\/monogram\/r-[0-7]\.png$/);
  expect(posted.map((message) => message['icon'])).toEqual(Array<string>(6).fill(icon));
});

test('a project with its own PNG icon sends that as the push picture instead of the monogram', async () => {
  const { posted, engine } = await host(() => 'relay', () => '/icons/project/p-a-0123456789abcdef.png');
  await engine('lead', 'leadReplied', null, { title: 'Main' });
  expect(posted.map((message) => message['icon'])).toEqual(['/icons/project/p-a-0123456789abcdef.png']);
});
