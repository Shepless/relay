import { openGlobalStore } from '@relay-v3/storage';
import { copyFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { SecretBox, loadIntegrationKey } from '../control/secret-box';
import { readToken, resetAccess, storedPort } from './auth-cli';

/** A data home holding a real `global.db` and `integrations.key`, with the token sealed as the server seals it. */
async function homeWithToken(token: string | null) {
  const home = mkdtempSync(join(tmpdir(), 'relay-auth-'));
  const { conn, store } = openGlobalStore(join(home, 'global.db'));
  if (token) {
    const sealed = new SecretBox(await loadIntegrationKey(home), 1, 'host_access').seal('token', token);
    store.hostAccess.save({ listenMode: 'network', authMode: 'token', tokenBlob: sealed.blob, tokenKeyVersion: 1, tokenHint: sealed.hint });
  }
  conn.db.close();
  return home;
}

test('`auth token` prints the sealed token, and says why when there is none to print', async () => {
  expect(await readToken(await homeWithToken('rly_secret'))).toEqual({ token: 'rly_secret' });
  expect(await readToken(await homeWithToken(null))).toMatchObject({ message: expect.stringContaining('not using token access') });
  expect(await readToken(join(tmpdir(), 'relay-auth-missing'))).toMatchObject({ message: expect.stringContaining('No Relay data') });
});

test('a token sealed under another host key is reported, not leaked', async () => {
  const home = await homeWithToken('rly_secret');
  const other = mkdtempSync(join(tmpdir(), 'relay-auth-key-'));
  await loadIntegrationKey(other);
  copyFileSync(join(other, 'integrations.key'), join(home, 'integrations.key'));
  expect(await readToken(home)).toMatchObject({ message: expect.stringContaining('cannot be opened') });
});

test('`auth reset` returns the host to local-only and clears the token', async () => {
  const home = await homeWithToken('rly_secret');
  expect(resetAccess(home)).toBe('token');
  expect(await readToken(home)).toMatchObject({ message: expect.stringContaining('not using token access') });
  const { conn, store } = openGlobalStore(join(home, 'global.db'));
  expect(store.hostAccess.get()).toMatchObject({ listenMode: 'local', authMode: 'local', tokenBlob: null, cookieSecretBlob: null });
  conn.db.close();
});

test('without a `global.db` reset and the saved port report null and create nothing; with one the saved port is read', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'relay-auth-empty-'));
  expect(resetAccess(empty)).toBeNull();
  expect(storedPort(empty)).toBeNull();
  expect(existsSync(join(empty, 'global.db'))).toBe(false);
  expect(storedPort(await homeWithToken(null))).toBe(4170);
});
