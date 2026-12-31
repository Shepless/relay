import type { InboxItem, ServerToast, ViewPatch } from '@relay-v3/contract';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { controlStore } from '../control/fixture';
import { Multiplexer } from '../ws/multiplexer';
import { scratch } from './fixture';
import { projectMonogramIconPath } from './monogram-icon';
import { NotificationService } from './notifications';
import { loadVapidKeys, WebPush } from './push';

const CHAT = '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9';
const OTHER_CHAT = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d';

/**
 * The assembled path: the real multiplexer's watch presence and `NotificationService` to `WebPush`, whose decrypted push
 * requests land in `posted`.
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
  const tab = () => {
    const socket = mux.connect({ isLocal: true, send: () => undefined, close: () => undefined });
    return { watch: (projectId: string | null, sessionId: string | null) => socket.message(JSON.stringify({ type: 'client.watching', projectId, sessionId })), close: socket.closed };
  };
  return { store, posted, toasts, tab, notifications };
}

/** An Inbox item as alerting hands it over: a lapsed sign-in unless told otherwise. */
const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  kind: 'sign_in', entityId: 'claude', occurrence: '9', title: 'Claude sign-in expired', subtitle: 'Sign in again', occurredAt: 1,
  readAt: null, priority: 'high', badge: 'Sign-in expired', canDismiss: false, canSnooze: true, actions: [{ verb: 'sign_in', label: 'Sign in' }],
  alertKey: 'highSignIn', ...over,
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

/** A High question asked in `CHAT`. */
const question = item({ kind: 'question', priority: 'high', alertKey: 'highQuestion', title: 'Which colour?', sessionId: CHAT as never });

test('a chat watched in a visible tab is not pushed, until every watching tab has hidden or closed', async () => {
  const { posted, tab, notifications } = await host();
  const a = tab();
  const b = tab();
  a.watch('p-a', CHAT);
  b.watch('p-a', CHAT);

  expect(await notifications.alert('p-a', question)).toBe(false);
  // one tab hiding leaves the chat watched by the other
  b.watch(null, null);
  expect(await notifications.alert('p-a', question)).toBe(false);
  // the same chat id in another project is not this chat; a tab on another chat does not watch it
  a.watch('p-b', CHAT);
  b.watch('p-a', OTHER_CHAT);
  expect(await notifications.alert('p-a', question)).toBe(true);
  // closing the socket ends its watch
  a.watch('p-a', CHAT);
  expect(await notifications.alert('p-a', question)).toBe(false);
  a.close();
  expect(await notifications.alert('p-a', question)).toBe(true);
  expect(posted).toHaveLength(2);
});

test('the owner turning notifications off holds back every push', async () => {
  const { store, posted, notifications } = await host();
  store.settings.set({ notify: false });
  expect(await notifications.alert('p-a', question)).toBe(false);
  expect(posted).toEqual([]);
});

test('an Inbox item is sent only with its type switched on and its chat unwatched, opening where it leads', async () => {
  const { store, posted, toasts, tab, notifications } = await host((projectId) => (projectId === 'p-a' ? 'relay' : null));
  tab().watch('p-a', CHAT);
  expect(await notifications.alert('p-a', question)).toBe(false);
  store.settings.set({ notifyEvents: { highSignIn: false } });
  expect(await notifications.alert(null, item())).toBe(false);
  store.settings.set({ notifyEvents: { highSignIn: true, highQuestion: false } });
  expect(await notifications.alert('p-b', question)).toBe(false);
  expect(await notifications.alert(null, item())).toBe(true);
  store.settings.set({ notifyEvents: { highQuestion: true } });
  expect(await notifications.alert('p-b', question)).toBe(true);
  expect(await notifications.alert('p-a', item({ kind: 'preview_down', priority: 'high', alertKey: 'highPreviewDown' }))).toBe(true);

  expect(posted.map((message) => message['url'])).toEqual(['/#/?settings=subscriptions', `/#/p/p-b/lead?chat=${CHAT}`, '/#/p/p-a/preview']);
  expect(posted.map((message) => message['title'])).toEqual(['Claude sign-in expired', 'Which colour?', 'relay - Claude sign-in expired']);
  expect(toasts[0]).toEqual({
    type: 'server.toast', id: 'host:sign_in:claude:9', event: 'highSignIn', tone: 'error', title: 'Claude sign-in expired',
    body: 'Sign in again', url: '/#/?settings=subscriptions', at: 1_234,
  });

  await notifications.alert('p-a', item({ kind: 'baseline', entityId: 'main', alertKey: 'highBaselineFailed', title: 'Checks failed on def456' }));
  expect(posted.at(-1)?.['url']).toBe('/#/p/p-a/work?panel=checks');
  expect(toasts.at(-1)?.url).toBe('/#/p/p-a/work?panel=checks');
});

test('a project notification title is led by its project name once, on the toast and the push', async () => {
  const { posted, toasts, notifications } = await host((projectId) => (projectId === 'p-a' ? 'relay' : null));
  for (const title of ['Main', 'relay - Release v1.3.0', 'relay']) await notifications.alert('p-a', { ...question, title });
  const titles = ['relay - Main', 'relay - Release v1.3.0', 'relay'];
  expect(posted.map((message) => message['title'])).toEqual(titles);
  expect(toasts.map((toast) => toast.title)).toEqual(titles);
  // a named project's pushes carry its monogram; an unnamed or host-only one carries no icon
  const icon = projectMonogramIconPath('relay');
  expect(icon).toMatch(/^\/icons\/monogram\/r-[0-7]\.png$/);
  expect(posted.map((message) => message['icon'])).toEqual(Array<string>(3).fill(icon));
});

test('a project with its own PNG icon sends that as the push picture instead of the monogram', async () => {
  const { posted, notifications } = await host(() => 'relay', () => '/icons/project/p-a-0123456789abcdef.png');
  await notifications.alert('p-a', question);
  expect(posted.map((message) => message['icon'])).toEqual(['/icons/project/p-a-0123456789abcdef.png']);
});
