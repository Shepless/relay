// Web Push: each browser subscribed in `global.db` is sent an RFC 8291 (`aes128gcm`) encrypted message, signed with
// the host's VAPID key (RFC 8292). A subscription the push service says is gone (404 or 410) is removed at once.
import type { GlobalStore } from '@relay-v3/storage';
import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign, type JsonWebKey, type KeyObject } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RouteHandlers } from './router';

/** How long a push service keeps a message for a browser that is offline. */
const TTL_SECONDS = 24 * 60 * 60;
const RECORD_SIZE = 4096;
/** The contact the VAPID claim must carry; a host with no owner address set gives this one. */
const SUBJECT = 'mailto:relay@localhost';

/** Apple's push service rejects a VAPID subject on localhost, so the owner is warned when the host would send one. */
export const isLocalhostVapidSubject = (subject: string): boolean => /^(localhost|127\.0\.0\.1|\[::1\])(?=$|[:/?#])/i.test(subject.replace(/^(mailto:|https?:\/\/)/i, '').replace(/^.*@/, ''));

type Subscription = ReturnType<GlobalStore['pushSubscriptions']['list']>[number];

/** Sends one request to a push service; answers its HTTP status. */
export type PushPost = (endpoint: string, init: { headers: Record<string, string>; body: Buffer }) => Promise<number>;

interface VapidKeys {
  /** The uncompressed P-256 public key, base64url: what browsers subscribe with. */
  readonly publicKey: string;
  readonly privateKey: KeyObject;
}

const fetchPost: PushPost = async (endpoint, { headers, body }) => (await fetch(endpoint, { method: 'POST', headers, body: new Uint8Array(body) })).status;

/** The host's VAPID keys, made once and kept (owner-only) beside `global.db`. */
export async function loadVapidKeys(home: string): Promise<VapidKeys> {
  const path = join(home, 'vapid.json');
  let jwk: JsonWebKey;
  try {
    jwk = JSON.parse(await readFile(path, 'utf8')) as JsonWebKey;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
    await writeFile(path, JSON.stringify(jwk), { mode: 0o600, flag: 'wx' });
  }
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x ?? '', 'base64url'), Buffer.from(jwk.y ?? '', 'base64url')]);
  return { publicKey: raw.toString('base64url'), privateKey: createPrivateKey({ key: jwk, format: 'jwk' }) };
}

/** Sends every subscribed browser `message`; those the push service no longer knows are removed. */
export class WebPush {
  constructor(
    private readonly store: GlobalStore,
    private readonly keys: VapidKeys,
    private readonly post: PushPost = fetchPost,
    private readonly now: () => number = Date.now,
    /** `RELAY_VAPID_SUBJECT`: a `mailto:` or `https:` contact for the push services. */
    readonly subject: string = SUBJECT,
  ) {}

  /** `tag` lets a browser replace an earlier notification for the same thing; `url` is the page a click opens; `icon` is its picture. */
  async dispatch(message: { title: string; body: string; tag?: string; url?: string; icon?: string }): Promise<{ sent: number; removed: number; failed: number }> {
    const payload = Buffer.from(JSON.stringify(message));
    const tally = { sent: 0, removed: 0, failed: 0 };
    await Promise.all(this.store.pushSubscriptions.list().map(async (subscription) => {
      const outcome = await this.deliver(subscription, payload);
      if (outcome === 'gone') this.store.pushSubscriptions.remove(subscription.endpoint);
      tally[outcome === 'gone' ? 'removed' : outcome]++;
    }));
    return tally;
  }

  private async deliver(subscription: Subscription, payload: Buffer): Promise<'sent' | 'gone' | 'failed'> {
    try {
      const status = await this.post(subscription.endpoint, {
        headers: {
          authorization: `vapid t=${this.token(new URL(subscription.endpoint).origin)}, k=${this.keys.publicKey}`,
          'content-encoding': 'aes128gcm',
          'content-type': 'application/octet-stream',
          ttl: String(TTL_SECONDS),
        },
        body: encrypt(subscription, payload),
      });
      if (status === 404 || status === 410) return 'gone';
      if (status >= 200 && status < 300) return 'sent';
      console.error(`relay-server: the push service at ${new URL(subscription.endpoint).host} answered ${status}`);
      return 'failed';
    } catch (error) {
      console.error('relay-server: a push could not be sent:', error);
      return 'failed';
    }
  }

  /** The VAPID JWT for one push service, valid for 12 hours. */
  private token(audience: string): string {
    const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: audience, exp: Math.floor(this.now() / 1000) + 12 * 3600, sub: this.subject })}`;
    const signature = sign('sha256', Buffer.from(unsigned), { key: this.keys.privateKey, dsaEncoding: 'ieee-p1363' });
    return `${unsigned}.${signature.toString('base64url')}`;
  }
}

/** RFC 8291: one `aes128gcm` record for the browser's keys, from a fresh sender key and salt. */
function encrypt(subscription: Subscription, payload: Buffer): Buffer {
  const receiverKey = Buffer.from(subscription.p256dh, 'base64url');
  const authSecret = Buffer.from(subscription.auth, 'base64url');
  const sender = createECDH('prime256v1');
  const senderKey = sender.generateKeys();
  const shared = sender.computeSecret(receiverKey);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), receiverKey, senderKey]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const salt = randomBytes(16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const sealed = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = senderKey.length;
  return Buffer.concat([header, senderKey, sealed]);
}

export function pushRoutes(store: GlobalStore, push: WebPush, publicKey: string): RouteHandlers {
  return {
    '/api/push/key': async () => ({ publicKey, subjectWarning: isLocalhostVapidSubject(push.subject) }),
    '/api/push/subscribe': async ({ endpoint, keys }) => {
      store.pushSubscriptions.save({ endpoint, p256dh: keys.p256dh, auth: keys.auth });
      return { ok: true };
    },
    '/api/push/unsubscribe': async ({ endpoint }) => {
      store.pushSubscriptions.remove(endpoint);
      return { ok: true };
    },
    '/api/push/test': async () => {
      await push.dispatch({ title: 'Relay', body: 'Notifications reach this device' });
      return { ok: true };
    },
  };
}
