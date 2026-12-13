// Integration secrets at rest: AES-256-GCM under the host key `<home>/integrations.key`, each sealed secret bound to
// its connection's row id and the key's version. The key stays on this host: backups copy `global.db` but never it, so
// a stolen backup holds ciphertext with no key beside it.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ALGORITHM = 'aes-256-gcm';

/** The host's integrations key, made once (owner-only, `0600`) beside `global.db`; a key of the wrong size is refused. */
export async function loadIntegrationKey(home: string): Promise<Buffer> {
  const path = join(home, 'integrations.key');
  const key = await readKey(path);
  if (key.length !== KEY_BYTES) throw new Error(`${path} must hold exactly ${KEY_BYTES} bytes; it holds ${key.length}`);
  return key;
}

async function readKey(path: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    const key = randomBytes(KEY_BYTES);
    await writeFile(path, key, { mode: 0o600, flag: 'wx' });
    return key;
  } catch (error) {
    // another process made it between the read and the write: theirs is the key
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readFile(path);
    throw error;
  }
}

/** What a screen shows of a secret: its last 4 characters, only when it is long enough that they give little away. */
export const maskSecretHint = (secret: string): string => (secret.length >= 8 ? `••••${secret.slice(-4)}` : '••••');

/** A secret as stored: `[12-byte IV][16-byte GCM tag][ciphertext]`, the key version it was sealed under and its hint. */
interface Sealed {
  readonly blob: Uint8Array;
  readonly keyVersion: number;
  readonly hint: string;
}

/** Binds a sealed secret to one namespace, row id and key version: moved elsewhere, it no longer opens. */
const aadOf = (namespace: string, id: string, keyVersion: number): Buffer => Buffer.from(`${namespace}:${id}:v${keyVersion}`, 'utf8');

/** Seals and opens secrets with the host key, isolated per `namespace` via GCM AAD. */
export class SecretBox {
  constructor(
    private readonly key: Buffer,
    private readonly keyVersion = 1,
    private readonly namespace = 'integration_connection',
  ) {}

  seal(id: string, secret: string): Sealed {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, iv).setAAD(aadOf(this.namespace, id, this.keyVersion));
    const body = Buffer.concat([cipher.update(JSON.stringify({ secret }), 'utf8'), cipher.final()]);
    return { blob: Buffer.concat([iv, cipher.getAuthTag(), body]), keyVersion: this.keyVersion, hint: maskSecretHint(secret) };
  }

  /**
   * The secret sealed for `id` in this namespace, or null when it cannot be opened: sealed under another host's key,
   * another namespace, another row, or tampered with. Never throws, so an unreadable secret never takes the caller down.
   */
  open(id: string, blob: Uint8Array, keyVersion: number): string | null {
    const bytes = Buffer.from(blob);
    if (bytes.length <= IV_BYTES + TAG_BYTES) return null;
    try {
      const decipher = createDecipheriv(ALGORITHM, this.key, bytes.subarray(0, IV_BYTES)).setAAD(aadOf(this.namespace, id, keyVersion));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      const text = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
      const { secret } = JSON.parse(text) as { secret?: unknown };
      return typeof secret === 'string' ? secret : null;
    } catch {
      // GCM authentication failed: the one outcome is "unreadable", and the reason must not echo key or ciphertext
      return null;
    }
  }
}
