import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import * as fs from 'node:fs';
import { isIP } from 'node:net';
import * as path from 'node:path';

/** RFC 8291 max plaintext bytes for a 4096-byte aes128gcm record (4096 - 86B header - 1B pad delimiter - 16B GCM tag). */
const MAX_PLAINTEXT_BYTES = 3993;
const MAX_SUBSCRIPTIONS = 25;

/** Rejects non-https, credentialed, IP-literal, loopback, or local/internal push endpoints (SSRF guard). */
function isAllowedPushEndpoint(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || isIP(host) !== 0 || !host.includes('.')) {
    return false;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.localdomain')
  ) {
    return false;
  }
  return true;
}

/**
 * Zero-dependency Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID ES256) using Node's built-in `node:crypto`.
 * Generates & persists VAPID keys in `<relayHome>/vapid.json` and manages browser subscriptions in
 * `<relayHome>/push-subscriptions.json`, auto-pruning stale 404/410 endpoints.
 */

export interface VapidKeyPair {
  /** Base64url-encoded 65-byte uncompressed P-256 public key (used by `PushManager.subscribe`). */
  publicKey: string;
  /** Private key JWK used to sign VAPID ES256 JWTs. */
  privateJwk: JsonWebKey;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  createdAt?: number;
}

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

function toBase64Url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

/** Generates a fresh P-256 VAPID keypair. */
export function generateVapidKeys(): VapidKeyPair {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' }) as JsonWebKey;
  if (!jwk.x || !jwk.y || !jwk.d) {
    throw new Error('Failed to export P-256 VAPID keypair.');
  }
  const pubRaw = Buffer.concat([Buffer.from([0x04]), fromBase64Url(jwk.x), fromBase64Url(jwk.y)]);
  return { publicKey: toBase64Url(pubRaw), privateJwk: jwk };
}

/** Loads existing VAPID keys from `<relayHome>/vapid.json` or creates them with `0600` permissions. */
export function loadOrCreateVapidKeys(relayHome: string): VapidKeyPair {
  const file = path.join(relayHome, 'vapid.json');
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<VapidKeyPair>;
      if (typeof parsed.publicKey === 'string' && parsed.privateJwk && typeof parsed.privateJwk === 'object') {
        return parsed as VapidKeyPair;
      }
    }
  } catch {
    // regenerate if corrupt
  }
  const fresh = generateVapidKeys();
  fs.mkdirSync(relayHome, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(fresh, null, 2)}\n`, { mode: 0o600 });
  return fresh;
}

/** Builds an RFC 8292 VAPID `Authorization` header for a given push endpoint. */
export function buildVapidAuthHeader(
  endpoint: string,
  keys: VapidKeyPair,
  subject = 'https://relay.example.com',
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const aud = new URL(endpoint).origin;
  const head = toBase64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8'));
  const body = toBase64Url(Buffer.from(JSON.stringify({ aud, exp: nowSec + 12 * 3600, sub: subject }), 'utf8'));
  const signingInput = `${head}.${body}`;
  const privateKey: KeyObject = createPrivateKey({ key: keys.privateJwk, format: 'jwk' });
  const sig = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${signingInput}.${toBase64Url(sig)}, k=${keys.publicKey}`;
}

/** Encrypts a UTF-8 Web Push payload using RFC 8291 `aes128gcm` content encoding. */
export function encryptPushPayload(
  plaintext: string | Buffer,
  uaPublicKeyB64: string,
  authSecretB64: string,
): Buffer {
  const uaPub = fromBase64Url(uaPublicKeyB64);
  const authSecret = fromBase64Url(authSecretB64);
  if (uaPub.length !== 65 || uaPub[0] !== 0x04) {
    throw new Error('Invalid subscriber p256dh public key.');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid subscriber auth secret.');
  }

  const ecdh = createECDH('prime256v1');
  const asPub = ecdh.generateKeys();
  const sharedSecret = ecdh.computeSecret(uaPub);
  const salt = randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPub, asPub]);
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8');
  if (data.length > MAX_PLAINTEXT_BYTES) {
    throw new Error(`Push payload exceeds maximum ${MAX_PLAINTEXT_BYTES} bytes.`);
  }
  const padded = Buffer.concat([data, Buffer.from([0x02])]);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1 + asPub.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPub.length;
  asPub.copy(header, 21);

  return Buffer.concat([header, encrypted]);
}

export interface WebPushManager {
  readonly publicKey: string;
  list(): PushSubscriptionRecord[];
  subscribe(sub: PushSubscriptionRecord): { ok: true; count: number } | { ok: false; error: string };
  unsubscribe(endpoint: string): boolean;
  sendAll(payload: PushPayload): Promise<{ sent: number; removed: number; failed: number }>;
}

/** Creates a file-backed Web Push manager for `relay-server`. */
export function createWebPushManager(
  relayHome: string,
  options?: { subject?: string; fetchImpl?: typeof fetch },
): WebPushManager {
  const keys = loadOrCreateVapidKeys(relayHome);
  const subsFile = path.join(relayHome, 'push-subscriptions.json');
  const subject = options?.subject ?? 'https://relay.example.com';
  const doFetch = options?.fetchImpl ?? fetch;

  const readSubs = (): PushSubscriptionRecord[] => {
    try {
      if (!fs.existsSync(subsFile)) {
        return [];
      }
      const raw = JSON.parse(fs.readFileSync(subsFile, 'utf8')) as unknown;
      return Array.isArray(raw) ? (raw as PushSubscriptionRecord[]) : [];
    } catch {
      return [];
    }
  };

  const writeSubs = (subs: PushSubscriptionRecord[]): void => {
    fs.mkdirSync(relayHome, { recursive: true });
    const tmp = `${subsFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(subs, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, subsFile);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  };

  return {
    publicKey: keys.publicKey,
    list: readSubs,
    subscribe(sub: PushSubscriptionRecord) {
      if (!sub || typeof sub.endpoint !== 'string' || !isAllowedPushEndpoint(sub.endpoint)) {
        return { ok: false, error: 'Push subscription must have a public https:// endpoint.' };
      }
      if (!sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') {
        return { ok: false, error: 'Push subscription is missing p256dh/auth keys.' };
      }
      const uaPub = fromBase64Url(sub.keys.p256dh);
      const authSecret = fromBase64Url(sub.keys.auth);
      if (uaPub.length !== 65 || uaPub[0] !== 0x04) {
        return { ok: false, error: 'Invalid subscriber p256dh public key.' };
      }
      if (authSecret.length !== 16) {
        return { ok: false, error: 'Invalid subscriber auth secret.' };
      }
      const existing = readSubs().filter((s) => s.endpoint !== sub.endpoint);
      existing.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, createdAt: Date.now() });
      const capped = existing.length > MAX_SUBSCRIPTIONS ? existing.slice(-MAX_SUBSCRIPTIONS) : existing;
      writeSubs(capped);
      return { ok: true, count: capped.length };
    },
    unsubscribe(endpoint: string) {
      const prev = readSubs();
      const next = prev.filter((s) => s.endpoint !== endpoint);
      if (next.length !== prev.length) {
        writeSubs(next);
        return true;
      }
      return false;
    },
    async sendAll(payload: PushPayload) {
      const subs = readSubs();
      if (!subs.length) {
        return { sent: 0, removed: 0, failed: 0 };
      }
      let safePayload: PushPayload = payload;
      let json = JSON.stringify(safePayload);
      if (Buffer.byteLength(json, 'utf8') > MAX_PLAINTEXT_BYTES) {
        let bodyText = payload.body ?? '';
        while (bodyText.length > 0 && Buffer.byteLength(json, 'utf8') > MAX_PLAINTEXT_BYTES) {
          bodyText = bodyText.slice(0, Math.max(0, bodyText.length - 64));
          safePayload = { ...payload, body: bodyText ? `${bodyText}…` : '' };
          json = JSON.stringify(safePayload);
        }
        if (Buffer.byteLength(json, 'utf8') > MAX_PLAINTEXT_BYTES) {
          safePayload = { title: (payload.title || 'Relay').slice(0, 120), body: '', url: payload.url?.slice(0, 200), tag: payload.tag?.slice(0, 80) };
          json = JSON.stringify(safePayload);
        }
      }
      let sent = 0;
      let failed = 0;
      const stale = new Set<string>();

      await Promise.all(
        subs.map(async (sub) => {
          try {
            const body = encryptPushPayload(json, sub.keys.p256dh, sub.keys.auth);
            const auth = buildVapidAuthHeader(sub.endpoint, keys, subject);
            const res = await doFetch(sub.endpoint, {
              method: 'POST',
              headers: {
                Authorization: auth,
                'Content-Encoding': 'aes128gcm',
                'Content-Type': 'application/octet-stream',
                TTL: '86400',
                Urgency: 'high',
              },
              body: new Uint8Array(body),
              signal: AbortSignal.timeout(10_000),
            });
            if (res.status === 404 || res.status === 410) {
              stale.add(sub.endpoint);
            } else if (res.ok) {
              sent++;
            } else {
              failed++;
            }
          } catch {
            failed++;
          }
        }),
      );

      if (stale.size) {
        writeSubs(readSubs().filter((s) => !stale.has(s.endpoint)));
      }
      return { sent, removed: stale.size, failed };
    },
  };
}
