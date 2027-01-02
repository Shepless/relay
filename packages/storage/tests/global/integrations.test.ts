import { withinBudget } from '@relay-v3/storage/testing';
import { describe, expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from '../../src/global/fixture';

describe('Integration connections', () => {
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
    settings.set({ theme: 'pitch' });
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
});

describe('MCP servers', () => {
  const sealed = (text: string, hint = '••••') => ({ blob: new TextEncoder().encode(text), keyVersion: 1, hint });
  const http = { id: 's1', name: 'Docs', slug: 'docs', transport: 'http', url: 'https://mcp.example/docs', authMode: 'headers', command: null, args: [], defaultScope: 'lead_and_playbooks' } as const;
  const stdio = { id: 's2', name: 'Local', slug: 'local', transport: 'stdio', url: null, authMode: 'none', command: 'npx', args: ['-y', 'srv'], defaultScope: 'all_agents', entries: [] } as const;
  const OK = { status: 'connected', toolCount: 3, toolNames: ['a', 'b', 'c'], httpKind: 'sse', error: null } as const;
  const META = {
    status: 'connected', issuer: 'https://auth', authorizationEndpoint: 'https://auth/a', tokenEndpoint: 'https://auth/t', registrationEndpoint: null, resource: null,
    clientId: 'cid', clientRegistration: 'dynamic', redirectUri: 'https://relay/cb', scope: 'read', grantedAt: 3, obtainedAt: 5, expiresAt: 99, lastError: null,
  } as const;

  function seeded() {
    const db = migratedGlobalDb();
    const clock = { now: 10 };
    const announced: (readonly [string, string | number])[] = [];
    const store = storeAt(db, clock, announced);
    for (const id of ['p1', 'p2']) store.projects.add({ id, name: id, path: `/w/${id}`, position: 1 });
    return { db, clock, announced, store, mcp: store.mcpServers };
  }

  test('save adds, keeps and removes entries, resets test state only when something probed changed, and never exposes sealed bytes', () => {
    const { clock, announced, mcp } = seeded();
    announced.length = 0;
    mcp.save({ ...http, entries: [{ kind: 'header', key: 'X-Key', sealed: true, secret: sealed('top-secret', '••••ret') }, { kind: 'header', key: 'X-Old', sealed: true, secret: sealed('old') }] });
    expect(announced).toEqual([['mcp_servers', 's1'], ['mcp_server_secrets', 's1']]);
    mcp.recordTest('s1', OK);
    expect(mcp.get('s1')).toMatchObject({ status: 'connected', toolCount: 3, toolNames: ['a', 'b', 'c'], httpKind: 'sse', lastTestedAt: 10 });

    // Rename, unlock a kept row: nothing probed changed.
    clock.now = 20;
    mcp.save({ ...http, name: 'Docs 2', entries: [{ kind: 'header', key: 'X-Key', sealed: false }, { kind: 'header', key: 'X-Old', sealed: true }] });
    expect(mcp.get('s1')).toMatchObject({ name: 'Docs 2', status: 'connected', toolCount: 3, updatedAt: 20, createdAt: 10 });
    expect(mcp.get('s1')?.entries).toEqual([
      { kind: 'header', key: 'X-Key', hint: '••••ret', sealed: false, value: null },
      { kind: 'header', key: 'X-Old', hint: '••••', sealed: true, value: null },
    ]);

    // Removing a row resets the test; so does a new value.
    mcp.save({ ...http, entries: [{ kind: 'header', key: 'X-Key', sealed: true }] });
    expect(mcp.get('s1')).toMatchObject({ status: 'untested', toolCount: null, toolNames: [], httpKind: 'http', lastTestedAt: null });
    mcp.recordTest('s1', OK);
    mcp.save({ ...http, entries: [{ kind: 'header', key: 'X-Key', sealed: true, secret: sealed('new') }] });
    expect(mcp.get('s1')?.status).toBe('untested');
    mcp.recordTest('s1', OK);
    mcp.save({ ...http, url: 'https://mcp.example/v2', entries: [{ kind: 'header', key: 'X-Key', sealed: true }] });
    expect(mcp.get('s1')).toMatchObject({ status: 'untested', url: 'https://mcp.example/v2' });

    expect(mcp.secretRows('s1').map((row) => [row.key, new TextDecoder().decode(row.blob)])).toEqual([['X-Key', 'new']]);
    expect(JSON.stringify([mcp.list(), mcp.get('s1')])).not.toMatch(/blob|new"/);
    expect(mcp.get('missing')).toBeUndefined();
  });

  test('keeping an entry that has no stored value, or reusing a slug, throws and leaves the server as it was', () => {
    const { db, mcp } = seeded();
    mcp.save({ ...http, entries: [] });
    expect(() => mcp.save({ ...http, name: 'Changed', entries: [{ kind: 'header', key: 'Nope', sealed: true }] })).toThrow(/no stored value/);
    expect(mcp.get('s1')?.name).toBe('Docs');
    expect(() => mcp.save({ ...stdio, slug: 'docs' })).toThrow(/UNIQUE/);
    expect(() => mcp.save({ ...stdio, slug: 'relay-x' })).toThrow(/CHECK/);
    expect(mcp.list()).toHaveLength(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  test('saveOauth stores state and tokens together or not at all; clearOauth forgets both; the OAuth state shows without values', () => {
    const { db, announced, mcp } = seeded();
    mcp.save({ ...http, authMode: 'oauth', entries: [] });
    announced.length = 0;
    mcp.saveOauth('s1', META, [{ key: 'access_token', secret: sealed('at') }, { key: 'client_secret', secret: sealed('cs') }]);
    expect(announced).toEqual([['mcp_oauth', 's1'], ['mcp_server_secrets', 's1']]);
    expect(mcp.get('s1')).toMatchObject({
      oauth: { status: 'connected', clientId: 'cid', clientRegistration: 'dynamic', hasClientSecret: true, scope: 'read', expiresAt: 99, lastError: null },
      entries: [],
    });
    expect(mcp.secretRows('s1').map((row) => [row.kind, row.key, row.sealed])).toEqual([['oauth', 'access_token', true], ['oauth', 'client_secret', true]]);
    expect(mcp.oauthMeta('s1')).toEqual(META);
    // A rotation writes the meta it read back: the grant time stays while `obtainedAt` moves.
    mcp.saveOauth('s1', { ...mcp.oauthMeta('s1')!, obtainedAt: 50 }, []);
    expect(mcp.oauthMeta('s1')).toMatchObject({ grantedAt: 3, obtainedAt: 50 });
    mcp.saveOauth('s1', META, []);

    // A failing second statement (no such server) leaves no partial row.
    expect(() => mcp.saveOauth('ghost', META, [])).toThrow(/FOREIGN KEY/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM mcp_oauth').get()).toEqual({ n: 1 });
    const before = mcp.secretRows('s1');
    const bad = { key: 'bogus' as 'access_token', secret: sealed('x') };
    expect(() => mcp.saveOauth('s1', { ...META, scope: 'write' }, [{ key: 'refresh_token', secret: sealed('rt') }, bad, { key: 'access_token', secret: { ...sealed('z'), keyVersion: 0 } }])).toThrow(/CHECK/);
    expect(mcp.secretRows('s1')).toEqual(before);
    expect(mcp.get('s1')?.oauth?.scope).toBe('read');

    expect(mcp.clearOauth('s1')).toBe(true);
    expect(mcp.get('s1')?.oauth).toBeNull();
    expect(mcp.secretRows('s1')).toEqual([]);
    expect(mcp.clearOauth('s1')).toBe(false);
  });

  test('bindings count into usedByProjects, enabledFor lists attachable servers only, and removing a server announces its projects', () => {
    const { announced, mcp } = seeded();
    mcp.save({ ...http, entries: [] });
    mcp.save(stdio);
    mcp.save({ ...http, id: 's3', name: 'Auth', slug: 'auth', authMode: 'oauth', entries: [] });
    mcp.save({ ...http, id: 's4', name: 'Bad', slug: 'bad', entries: [] });
    mcp.recordTest('s4', { ...OK, status: 'error', error: 'down' });
    for (const id of ['s1', 's2', 's3', 's4']) expect(mcp.setBinding('p1', id, id === 's2' ? 'all_agents' : 'lead_and_playbooks')).toBe(true);
    mcp.setBinding('p2', 's1', 'all_agents');
    expect(mcp.setBinding('p2', 's1', 'all_agents')).toBe(true);

    expect(mcp.list().map((server) => [server.id, server.usedByProjects])).toEqual([['s3', 1], ['s4', 1], ['s1', 2], ['s2', 1]]);
    expect(mcp.bindings('p2')).toEqual([{ serverId: 's1', scope: 'all_agents' }]);
    // s3 is OAuth and not signed in, s4 failed its test.
    expect(mcp.enabledFor('p1')).toEqual([{ id: 's1', slug: 'docs', scope: 'lead_and_playbooks' }, { id: 's2', slug: 'local', scope: 'all_agents' }]);
    mcp.saveOauth('s3', META, []);
    expect(mcp.enabledFor('p1').map((row) => row.slug)).toEqual(['auth', 'docs', 'local']);

    announced.length = 0;
    expect(mcp.remove('s1')).toBe(true);
    expect(announced).toEqual([['mcp_servers', 's1'], ['project_mcp_servers', 'p1'], ['project_mcp_servers', 'p2']]);
    expect(mcp.bindings('p2')).toEqual([]);
    expect(mcp.remove('s1')).toBe(false);
    expect(mcp.setBinding('p1', 's2', null)).toBe(true);
    expect(mcp.setBinding('p1', 's2', null)).toBe(false);
  });

  test('resolvable returns only the project\'s own attachable servers with their sealed rows', () => {
    const { mcp } = seeded();
    mcp.save({ ...http, entries: [{ kind: 'header', key: 'X-Key', sealed: true, secret: sealed('k1') }] });
    mcp.save({ ...stdio, entries: [{ kind: 'env', key: 'TOKEN', sealed: true, secret: sealed('k2') }] });
    mcp.setBinding('p1', 's1', 'all_agents');
    mcp.setBinding('p2', 's2', 'lead_and_playbooks');

    const got = mcp.resolvable('p1', ['s1', 's2']);
    expect(got.map((server) => [server.id, server.scope, server.secrets.map((row) => [row.kind, row.key, new TextDecoder().decode(row.blob)])])).toEqual([['s1', 'all_agents', [['header', 'X-Key', 'k1']]]]);
    expect(mcp.resolvable('p2', ['s2'])[0]).toMatchObject({ id: 's2', command: 'npx', args: ['-y', 'srv'], transport: 'stdio' });
    expect(mcp.resolvable('p1', [])).toEqual([]);
    expect(mcp.resolvable('p1', ['s2'])).toEqual([]);

    // Enabled, but failed since, or OAuth and not (or no longer) signed in: not attachable, so not resolved.
    mcp.save({ ...http, id: 's3', name: 'Auth', slug: 'auth', authMode: 'oauth', entries: [] });
    mcp.setBinding('p1', 's3', 'all_agents');
    expect(mcp.resolvable('p1', ['s3'])).toEqual([]);
    mcp.saveOauth('s3', META, [{ key: 'access_token', secret: sealed('at') }]);
    expect(mcp.resolvable('p1', ['s3']).map((server) => server.id)).toEqual(['s3']);
    mcp.saveOauth('s3', { ...META, status: 'auth_required' }, []);
    expect(mcp.resolvable('p1', ['s3'])).toEqual([]);
    mcp.recordTest('s1', { ...OK, status: 'error', error: 'down' });
    expect(mcp.resolvable('p1', ['s1'])).toEqual([]);
  });

  test('reads stay inside their query budgets and use no unintended scan', async () => {
    const { db, clock, mcp } = seeded();
    mcp.save({ ...http, entries: [{ kind: 'header', key: 'X-Key', sealed: true, secret: sealed('k') }] });
    mcp.save(stdio);
    mcp.setBinding('p1', 's1', 'all_agents');
    mcp.setBinding('p1', 's2', 'all_agents');
    const lists = 'a list read returns every row of its table';

    await withinBudget(db, { maxQueries: 3, allowScans: { s: lists, mcp_server_secrets: lists, mcp_oauth: lists } }, (counted) => {
      expect(storeAt(counted, clock).mcpServers.list()).toHaveLength(2);
    });
    await withinBudget(db, { maxQueries: 3 }, (counted) => {
      expect(storeAt(counted, clock).mcpServers.get('s1')?.usedByProjects).toBe(1);
    });
    await withinBudget(db, { maxQueries: 1 }, (counted) => {
      expect(storeAt(counted, clock).mcpServers.enabledFor('p1')).toHaveLength(2);
    });
    await withinBudget(db, { maxQueries: 1 }, (counted) => {
      expect(storeAt(counted, clock).mcpServers.bindings('p1')).toHaveLength(2);
    });
    await withinBudget(db, { maxQueries: 2 }, (counted) => {
      expect(storeAt(counted, clock).mcpServers.resolvable('p1', ['s1', 's2'])).toHaveLength(2);
    });
  });
});
