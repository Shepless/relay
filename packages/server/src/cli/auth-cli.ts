// `relay auth token` and `relay auth reset`: the host's sign-in, read and recovered from `global.db` and
// `integrations.key` directly, so they work while the server is stopped and cannot be locked out by it.
import { openGlobalStore } from '@relay-v3/storage';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SecretBox, loadIntegrationKey } from '../control/secret-box';

/** The sealed token's row id and namespace, shared with the server's host-access service so both open the same blob. */
const HOST_TOKEN_ID = 'token';
const HOST_SECRET_NAMESPACE = 'host_access';

function withAccess<T>(dataHome: string, work: (access: ReturnType<typeof openGlobalStore>['store']['hostAccess']) => T): T {
  const { conn, store } = openGlobalStore(join(dataHome, 'global.db'));
  try {
    return work(store.hostAccess);
  } finally {
    conn.db.close();
  }
}

/** The raw access token, or the guidance to print when there is none to show. */
export async function readToken(dataHome: string): Promise<{ token: string } | { message: string }> {
  if (!existsSync(join(dataHome, 'global.db'))) return { message: `No Relay data found in ${dataHome}; start Relay once first.` };
  const access = withAccess(dataHome, (store) => store.get());
  if (access.authMode !== 'token' || !access.tokenBlob || access.tokenKeyVersion === null) {
    return { message: 'Relay is not using token access. Choose Token under System Settings → Server & Updates, or use `relay auth reset` to return to local-only.' };
  }
  const box = new SecretBox(await loadIntegrationKey(dataHome), access.tokenKeyVersion, HOST_SECRET_NAMESPACE);
  const token = box.open(HOST_TOKEN_ID, access.tokenBlob, access.tokenKeyVersion);
  return token ? { token } : { message: 'The stored token cannot be opened with this host\'s integrations.key (it was sealed on another host).' };
}

/** The local recovery hatch: loopback listener, no auth, secrets cleared. Returns the auth mode it replaced. */
export function resetAccess(dataHome: string): string {
  return withAccess(dataHome, (store) => {
    const { authMode } = store.get();
    store.reset();
    return authMode;
  });
}
