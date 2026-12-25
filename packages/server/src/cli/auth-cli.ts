// `relay auth token` and `relay auth reset` (and the saved port the CLI probes): the host's access settings, read and
// recovered from the host database and `integrations.key` directly, so they work while the server is stopped.
import { openGlobalStore } from '@relay-v3/storage';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SecretBox, loadIntegrationKey } from '../control/secret-box';

/** The sealed token's row id and namespace, shared with the server's host-access service so both open the same blob. */
const HOST_TOKEN_ID = 'token';
const HOST_SECRET_NAMESPACE = 'host_access';

/** Runs `work` on `host_access` in `dbPath`; null when that file does not exist yet (Relay never started), never creating one. */
function withAccess<T>(dataHome: string, work: (access: ReturnType<typeof openGlobalStore>['store']['hostAccess']) => T, dbPath = join(dataHome, 'global.db')): T | null {
  if (!existsSync(dbPath)) return null;
  const { conn, store } = openGlobalStore(dbPath);
  try {
    return work(store.hostAccess);
  } finally {
    conn.db.close();
  }
}

export const noDataMessage = (dataHome: string): string => `No Relay data found in ${dataHome}; start Relay once first.`;

/** The raw access token, or the guidance to print when there is none to show. */
export async function readToken(dataHome: string, dbPath?: string): Promise<{ token: string } | { message: string }> {
  const access = withAccess(dataHome, (store) => store.get(), dbPath);
  if (!access) return { message: noDataMessage(dataHome) };
  if (access.authMode !== 'token' || !access.tokenBlob || access.tokenKeyVersion === null) {
    return { message: 'Relay is not using token access. Choose Token under System Settings → Server & Updates, or use `relay auth reset` to return to local-only.' };
  }
  const box = new SecretBox(await loadIntegrationKey(dataHome), access.tokenKeyVersion, HOST_SECRET_NAMESPACE);
  const token = box.open(HOST_TOKEN_ID, access.tokenBlob, access.tokenKeyVersion);
  return token ? { token } : { message: 'The stored token cannot be opened with this host\'s integrations.key (it was sealed on another host).' };
}

/** The local recovery hatch: loopback listener, no auth, secrets cleared. Returns the auth mode it replaced, null without a database. */
export function resetAccess(dataHome: string, dbPath?: string): string | null {
  return withAccess(dataHome, (store) => {
    const { authMode } = store.get();
    store.reset();
    return authMode;
  }, dbPath);
}

/** The port saved in `host_access`, null without a database. */
export function storedPort(dataHome: string, dbPath?: string): number | null {
  return withAccess(dataHome, (store) => store.get().port, dbPath);
}
