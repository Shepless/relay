import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { controlStore } from '../control/fixture';
import { scratch } from './fixture';
import { isLocalhostVapidSubject, loadVapidKeys, pushRoutes, WebPush, type PushPost } from './push';

/** A browser's push keys, and the decryption it would do of an `aes128gcm` body (RFC 8291). */
function browser() {
  const ecdh = createECDH('prime256v1');
  const publicKey = ecdh.generateKeys();
  const auth = randomBytes(16);
  const read = (body: Buffer): string => {
    const salt = body.subarray(0, 16);
    const senderKey = body.subarray(21, 21 + (body[20] as number));
    const sealed = body.subarray(21 + senderKey.length);
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, senderKey]);
    const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(senderKey), auth, info, 32));
    const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const decipher = createDecipheriv('aes-128-gcm', key, nonce).setAuthTag(sealed.subarray(-16));
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
    expect(plain.at(-1)).toBe(2);
    return plain.subarray(0, -1).toString();
  };
  return { keys: { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') }, read };
}

test('a push reaches each subscribed browser encrypted to its keys, and a subscription the service calls gone is removed', async () => {
  const store = controlStore({ now: 1_000 });
  const live = browser();
  const gone = browser();
  store.pushSubscriptions.save({ endpoint: 'https://push.example/live', ...live.keys });
  store.pushSubscriptions.save({ endpoint: 'https://push.example/gone', ...gone.keys });
  const posted: { endpoint: string; headers: Record<string, string>; body: Buffer }[] = [];
  const post: PushPost = async (endpoint, init) => {
    posted.push({ endpoint, ...init });
    return endpoint.endsWith('/gone') ? 410 : 201;
  };
  const keys = await loadVapidKeys(scratch());

  const tally = await new WebPush(store, keys, post, () => 1_000_000).dispatch({ title: 'Relay', body: 'Slice done' });

  expect(tally).toEqual({ sent: 1, removed: 1, failed: 0 });
  expect(store.pushSubscriptions.list().map((subscription) => subscription.endpoint)).toEqual(['https://push.example/live']);
  const delivered = posted.find((request) => request.endpoint.endsWith('/live'))!;
  expect(JSON.parse(live.read(delivered.body))).toEqual({ title: 'Relay', body: 'Slice done' });
  expect(delivered.headers).toMatchObject({ 'content-encoding': 'aes128gcm', ttl: expect.stringMatching(/^\d+$/) });
  expect(delivered.headers['authorization']).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${keys.publicKey}$`));
});

test('RELAY_VAPID_SUBJECT is the claim sent, and the key route warns while the subject is on localhost', async () => {
  const store = controlStore({ now: 1_000 });
  store.pushSubscriptions.save({ endpoint: 'https://push.example/a', ...browser().keys });
  const keys = await loadVapidKeys(scratch());
  const claims: { sub: string }[] = [];
  const post: PushPost = async (_endpoint, { headers }) => {
    claims.push(JSON.parse(Buffer.from(headers['authorization']!.split('.')[1]!, 'base64url').toString()) as { sub: string });
    return 201;
  };
  const own = new WebPush(store, keys, post, () => 1_000_000, 'mailto:owner@example.com');
  await own.dispatch({ title: 'Relay', body: 'x' });
  expect(claims).toEqual([expect.objectContaining({ sub: 'mailto:owner@example.com' })]);

  const key = (push: WebPush) => pushRoutes(store, push, keys.publicKey)['/api/push/key']!({}, undefined as never) as Promise<unknown>;
  expect(await key(own)).toEqual({ publicKey: keys.publicKey, subjectWarning: false });
  expect(await key(new WebPush(store, keys))).toMatchObject({ subjectWarning: true });
  expect(['mailto:a@localhost', 'https://localhost:8080', 'mailto:a@127.0.0.1'].map(isLocalhostVapidSubject)).toEqual([true, true, true]);
  expect(isLocalhostVapidSubject('https://relay.example.com')).toBe(false);
});
