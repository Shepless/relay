import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

const SECRET = new TextEncoder().encode('sealed-sentinel-secret');
const hub = { id: 'c1', integrationKey: 'docker-registry', label: 'Docker Hub', config: { registry: 'docker.io', username: 'shepless' } } as const;

test('readers learn whether a connection holds a secret and its hint, never the sealed bytes; only secretRow hands them over', () => {
  const db = migratedGlobalDb();
  const clock = { now: 10 };
  const { integrations } = storeAt(db, clock);
  integrations.save({ ...hub, secret: { blob: SECRET, keyVersion: 1, hint: '••••a1b2' } });
  integrations.save({ id: 'c2', integrationKey: 'docker-registry', label: 'Anonymous GHCR', config: { registry: 'ghcr.io', username: 'acme' } });

  const listed = integrations.list();
  expect(listed.map(({ label, hasSecret, secretHint }) => ({ label, hasSecret, secretHint }))).toEqual([
    { label: 'Anonymous GHCR', hasSecret: false, secretHint: null },
    { label: 'Docker Hub', hasSecret: true, secretHint: '••••a1b2' },
  ]);
  expect(integrations.get('c1')).toEqual({
    ...hub, hasSecret: true, secretHint: '••••a1b2', status: 'untested', lastTestedAt: null, lastError: null, createdAt: 10, updatedAt: 10,
  });
  expect(JSON.stringify([listed, integrations.get('c1')])).not.toMatch(/secretBlob|sealed-sentinel/);
  expect(integrations.secretRow('c1')).toEqual({ id: 'c1', integrationKey: 'docker-registry', label: 'Docker Hub', config: hub.config, secretBlob: SECRET, keyVersion: 1 });
  expect(integrations.get('missing')).toBeUndefined();
});

test('an edit keeps the secret unless given one or told to clear it, and makes a tested connection untested again', () => {
  const db = migratedGlobalDb();
  const clock = { now: 10 };
  const { integrations } = storeAt(db, clock);
  integrations.save({ ...hub, secret: { blob: SECRET, keyVersion: 1, hint: '••••a1b2' } });
  clock.now = 20;
  expect(integrations.recordTest('c1', { status: 'error', error: 'unauthorized' })).toBe(true);
  expect(integrations.get('c1')).toMatchObject({ status: 'error', lastError: 'unauthorized', lastTestedAt: 20 });

  clock.now = 30;
  integrations.save({ ...hub, label: 'Hub' });
  expect(integrations.get('c1')).toMatchObject({ label: 'Hub', hasSecret: true, status: 'untested', lastTestedAt: null, lastError: null, createdAt: 10, updatedAt: 30 });
  integrations.save({ ...hub, secret: null });
  expect(integrations.get('c1')).toMatchObject({ hasSecret: false, secretHint: null });
  expect(integrations.recordTest('missing', { status: 'connected', error: null })).toBe(false);
});

test('removing the connection self-update pulls with clears that setting and announces both rows', () => {
  const db = migratedGlobalDb();
  const announced: (readonly [string, string | number])[] = [];
  const { integrations, settings } = storeAt(db, { now: 1 }, announced);
  integrations.save(hub);
  expect(() => settings.set({ updateConnectionId: 'missing' })).toThrow(/FOREIGN KEY/);
  settings.set({ updateConnectionId: 'c1' });
  settings.set({ theme: 'carbon' });
  expect(settings.get().updateConnectionId).toBe('c1');
  announced.length = 0;

  expect(integrations.remove('c1')).toBe(true);
  expect(settings.get().updateConnectionId).toBeNull();
  expect(announced).toEqual([['integration_connections', 'c1'], ['settings', 1]]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(integrations.remove('c1')).toBe(false);
});

test('connections are found by key and the settings row by its update connection through their indexes', () => {
  const db = migratedGlobalDb();
  const plan = (sql: string): string => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('; ');
  expect(plan("SELECT id FROM integration_connections WHERE integration_key = 'docker-registry'")).toMatch(/USING (COVERING )?INDEX integration_connections_key \(integration_key=\?\)/);
  expect(plan("SELECT 1 FROM settings WHERE update_connection_id = 'c1'")).toMatch(/USING (COVERING )?INDEX settings_update_connection \(update_connection_id=\?\)/);
});
