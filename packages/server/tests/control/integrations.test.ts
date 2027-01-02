import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { expect, onTestFinished, test, vi, describe } from 'vitest';
import { engineToServer, type EngineToServer } from '@relay-v3/contract';
import { loadIntegrationKey, maskSecretHint, SecretBox } from '../../src/control/secret-box';
import { controlStore } from './fixture';
import { IntegrationsService } from '../../src/control/integrations';
import { answerHostCall, type HostRoutes } from '../../src/control/rpcs';
import { McpServersService, type McpConfig } from '../../src/control/mcp-servers';

describe('secret-box', () => {
  const SECRET = 'dckr_pat_SENTINEL_a1b2';

  function home(): string {
    const dir = mkdtempSync(join(tmpdir(), 'relay-secret-box-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  test('the host key is made once, 32 bytes, owner-only, and a key of the wrong size is refused', async () => {
    const dir = home();
    const key = await loadIntegrationKey(dir);
    expect(key).toHaveLength(32);
    expect(statSync(join(dir, 'integrations.key')).mode & 0o777).toBe(0o600);
    expect(await loadIntegrationKey(dir)).toEqual(key);

    const short = home();
    writeFileSync(join(short, 'integrations.key'), Buffer.alloc(16));
    await expect(loadIntegrationKey(short)).rejects.toThrow(/exactly 32 bytes; it holds 16/);
  });

  test('a sealed secret opens only for its own row and key: a fresh IV each time, tampering and swapped rows read as unreadable', async () => {
    const box = new SecretBox(await loadIntegrationKey(home()));
    const first = box.seal('conn-a', SECRET);
    const again = box.seal('conn-a', SECRET);
    expect(first).toMatchObject({ keyVersion: 1, hint: '••••a1b2' });
    expect(Buffer.from(first.blob).subarray(0, 12)).not.toEqual(Buffer.from(again.blob).subarray(0, 12));
    expect(Buffer.from(first.blob).toString('latin1')).not.toContain('SENTINEL');
    expect(box.open('conn-a', first.blob, 1)).toBe(SECRET);

    const tampered = Buffer.from(first.blob);
    tampered[tampered.length - 1]! ^= 1;
    expect(box.open('conn-a', tampered, 1)).toBeNull();
    expect(box.open('conn-b', first.blob, 1)).toBeNull();
    expect(box.open('conn-a', first.blob, 2)).toBeNull();
    expect(box.open('conn-a', new Uint8Array(4), 1)).toBeNull();
    // restored onto a host with another key: unreadable, never a crash
    expect(new SecretBox(await loadIntegrationKey(home())).open('conn-a', first.blob, 1)).toBeNull();
  });

  test('the hint shows the last 4 characters only of a secret long enough to spare them', () => {
    expect(maskSecretHint('12345678')).toBe('••••5678');
    expect(maskSecretHint('1234567')).toBe('••••');
  });

  test('namespaces isolate AAD across tables while preserving default integration_connection decryption', async () => {
    const key = await loadIntegrationKey(home());
    const defaultBox = new SecretBox(key);
    const explicitIntegrationBox = new SecretBox(key, 1, 'integration_connection');
    const subscriptionBox = new SecretBox(key, 1, 'subscription_secret');

    const integrationSealed = defaultBox.seal('conn-a', SECRET);
    expect(explicitIntegrationBox.open('conn-a', integrationSealed.blob, 1)).toBe(SECRET);
    expect(subscriptionBox.open('conn-a', integrationSealed.blob, 1)).toBeNull();

    const subSealed = subscriptionBox.seal('claude:CLAUDE_CODE_OAUTH_TOKEN', SECRET);
    expect(subscriptionBox.open('claude:CLAUDE_CODE_OAUTH_TOKEN', subSealed.blob, 1)).toBe(SECRET);
    // Cross-namespace and cross-row AAD mismatches are rejected.
    expect(defaultBox.open('claude:CLAUDE_CODE_OAUTH_TOKEN', subSealed.blob, 1)).toBeNull();
    expect(subscriptionBox.open('codex:CLAUDE_CODE_OAUTH_TOKEN', subSealed.blob, 1)).toBeNull();
    expect(subscriptionBox.open('claude:ANTHROPIC_API_KEY', subSealed.blob, 1)).toBeNull();
  });
});

describe('integrations', () => {
  const SECRET = 'dckr_pat_SENTINEL_a1b2';
  const HUB = { registry: 'docker.io', username: 'me' };

  /** A registry at `https://registry-1.docker.io` answering `GET /v2/` 200 only to `me` + `SECRET` over Basic auth. */
  const hubFetch = (async (_url: string | URL | Request, init?: RequestInit) =>
    new Headers(init?.headers).get('authorization') === `Basic ${Buffer.from(`me:${SECRET}`).toString('base64')}`
      ? Response.json({})
      : new Response(`denied ${SECRET}`, { status: 401, headers: { 'www-authenticate': 'Basic realm="hub"' } })) as typeof fetch;

  function service(key = randomBytes(32), store = controlStore({ now: 1_000 }), get: typeof fetch = hubFetch) {
    let id = 0;
    return { store, key, integrations: new IntegrationsService(store, new SecretBox(key), get, () => 2_000, () => `conn-${++id}`) };
  }

  /** Whatever `work` returns or throws, as text, so a leaked secret anywhere in it is found. */
  async function seen(work: () => unknown): Promise<string> {
    try {
      return JSON.stringify(await work());
    } catch (error) {
      return error instanceof Error ? `${error.message}` : String(error);
    }
  }

  test('add, edit, list, test and their refusals never carry the secret; the stored secret is sealed and masked', async () => {
    const { store, integrations } = service();
    const outputs = [
      await seen(() => integrations.add({ integrationKey: 'docker-registry', label: 'Hub', config: HUB, secret: SECRET })),
      await seen(() => integrations.list()),
      await seen(() => integrations.test({ id: 'conn-1' })),
      await seen(() => integrations.test({ config: HUB, secret: `${SECRET}x` })),
      await seen(() => integrations.edit({ id: 'conn-1', label: 'Docker Hub', secret: SECRET })),
      await seen(() => integrations.add({ integrationKey: 'docker-registry', label: 'Bad', config: { registry: 'evil.io/../x', username: 'me' }, secret: SECRET })),
      await seen(() => integrations.resolveRegistryAuth('conn-1', 'ghcr.io')),
    ];
    expect(outputs.join('\n')).not.toContain('SENTINEL');
    expect(store.integrations.get('conn-1')).toMatchObject({ label: 'Docker Hub', hasSecret: true, secretHint: '••••a1b2', status: 'untested' });
    expect(Buffer.from(store.integrations.secretRow('conn-1')!.secretBlob!).toString('latin1')).not.toContain('SENTINEL');
  });

  test('only a test of a stored connection as stored records its outcome; clearing the secret leaves it without one', async () => {
    const { store, integrations } = service();
    integrations.add({ integrationKey: 'docker-registry', label: 'Hub', config: HUB, secret: SECRET });
    expect(await integrations.test({ id: 'conn-1' })).toEqual({ ok: true, status: 200, message: 'Connected to docker.io', testedAt: 2_000 });
    expect(store.integrations.get('conn-1')).toMatchObject({ status: 'connected', lastError: null });
    // an unsaved override says nothing about what is saved
    expect(await integrations.test({ id: 'conn-1', secret: 'wrong-token' })).toMatchObject({ ok: false, status: 401 });
    expect(store.integrations.get('conn-1')?.status).toBe('connected');
    // the stored secret is never sent to another host, nor downgraded to plain HTTP
    await expect(integrations.test({ id: 'conn-1', config: { registry: 'evil.io', username: 'me' } })).rejects.toThrow('Enter the access token to test evil.io');
    integrations.add({ integrationKey: 'docker-registry', label: 'GHCR', config: { registry: 'ghcr.io', username: 'me' }, secret: SECRET });
    await expect(integrations.test({ id: 'conn-2', config: { registry: 'ghcr.io', username: 'me', scheme: 'http' } })).rejects.toThrow('Enter the access token');

    integrations.edit({ id: 'conn-1', secret: null });
    expect(store.integrations.get('conn-1')).toMatchObject({ hasSecret: false, secretHint: null });
    expect(await integrations.test({ id: 'conn-1' })).toMatchObject({ ok: false, message: 'The registry needs credentials' });
    expect(store.integrations.get('conn-1')).toMatchObject({ status: 'error', lastError: 'The registry needs credentials' });
  });

  test('a test naming repositories checks push to each, fails as a whole when one is refused, and leaves the connection status alone', async () => {
    const pushing = (async (url: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(url));
      if (pathname === '/v2/') return Response.json({});
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return pathname.startsWith('/v2/acme/web/')
        ? new Response('denied', { status: 403 })
        : new Response(null, { status: 202, headers: { location: `https://registry-1.docker.io${pathname}u1` } });
    }) as typeof fetch;
    const { store, integrations } = service(randomBytes(32), controlStore({ now: 1_000 }), pushing);
    integrations.add({ integrationKey: 'docker-registry', label: 'Hub', config: HUB, secret: SECRET });
    expect(await integrations.test({ id: 'conn-1', image: 'acme/app', images: ['acme/app', 'acme/web'] })).toEqual({
      ok: false, status: 403, message: 'Cannot push to acme/web', testedAt: 2_000,
      repositories: [
        { image: 'acme/app', ok: true, status: 202, message: 'Can push to acme/app' },
        { image: 'acme/web', ok: false, status: 403, message: 'These credentials cannot push to acme/web' },
      ],
    });
    expect(store.integrations.get('conn-1')?.status).toBe('untested');
    expect(await integrations.test({ id: 'conn-1', image: 'acme/app' })).toMatchObject({ ok: true, repositories: [{ image: 'acme/app', ok: true }] });
    expect(store.integrations.get('conn-1')?.status).toBe('untested');
  });

  test('a test naming a traversal, query or tagged image is refused before any request', async () => {
    const get = vi.fn();
    const { integrations } = service(randomBytes(32), controlStore({ now: 1_000 }), get as unknown as typeof fetch);
    integrations.add({ integrationKey: 'docker-registry', label: 'Hub', config: HUB, secret: SECRET });
    for (const input of [{ image: '../../api/v2.0/projects#' }, { images: ['acme/app', 'acme/app?x=1'] }, { image: 'acme/app:latest' }]) {
      await expect(integrations.test({ id: 'conn-1', ...input })).rejects.toMatchObject({ code: 'invalid' });
    }
    expect(get).not.toHaveBeenCalled();
  });

  test('an edit cannot move a kept secret to another endpoint: it needs a new secret or the old one cleared', () => {
    const { store, integrations } = service();
    integrations.add({ integrationKey: 'docker-registry', label: 'Hub', config: HUB, secret: SECRET });
    expect(() => integrations.edit({ id: 'conn-1', config: { registry: 'attacker.example:5000', username: 'me', scheme: 'http' } })).toThrow('only sent to docker.io');
    // a downgrade of the same host to plain HTTP is a move too (Docker Hub alone ignores the scheme)
    integrations.add({ integrationKey: 'docker-registry', label: 'GHCR', config: { registry: 'ghcr.io', username: 'me' }, secret: SECRET });
    expect(() => integrations.edit({ id: 'conn-2', config: { registry: 'ghcr.io', username: 'me', scheme: 'http' } })).toThrow('only sent to ghcr.io');
    expect(store.integrations.get('conn-1')?.config).toEqual(HUB);
    // the same endpoint, a new username and a new label keep the secret
    expect(integrations.edit({ id: 'conn-1', label: 'Hub 2', config: { ...HUB, username: 'you' } })).toMatchObject({ hasSecret: true });
    // a new secret or a cleared one moves the connection
    expect(integrations.edit({ id: 'conn-1', config: { registry: 'quay.io', username: 'me' }, secret: 'fresh-token' })).toMatchObject({ config: { registry: 'quay.io' }, hasSecret: true });
    expect(integrations.edit({ id: 'conn-1', config: HUB, secret: null })).toMatchObject({ config: HUB, hasSecret: false });
    // with no secret kept there is nothing to redirect
    expect(integrations.edit({ id: 'conn-1', config: { registry: 'quay.io', username: 'me' } })).toMatchObject({ config: { registry: 'quay.io' } });
  });

  test('release credentials resolve only for the host the connection was saved for, and never for a removed or unreadable one', async () => {
    const { store, key, integrations } = service();
    integrations.add({ integrationKey: 'docker-registry', label: 'Hub', config: HUB, secret: SECRET });
    expect(integrations.resolveRegistryAuth('conn-1', 'registry-1.docker.io')).toEqual({ auth: { username: 'me', password: SECRET } });
    expect(integrations.resolveUpdateAuth('conn-1')).toEqual({ registry: 'docker.io', auth: { username: 'me', password: SECRET } });
    expect(integrations.resolveUpdateAuth(null)).toBeUndefined();
    // the scheme the connection was tested with is the one self-update reads and pulls through
    integrations.add({ integrationKey: 'docker-registry', label: 'Local', config: { registry: '10.0.0.5:5000', username: 'me', scheme: 'http' }, secret: SECRET });
    expect(integrations.resolveUpdateAuth('conn-2')).toEqual({ registry: '10.0.0.5:5000', scheme: 'http', auth: { username: 'me', password: SECRET } });
    // a job's registry credentials travel with the scheme the connection was saved with
    expect(integrations.resolveRegistryAuth('conn-2', '10.0.0.5:5000')).toEqual({ auth: { username: 'me', password: SECRET }, scheme: 'http' });
    expect(() => integrations.resolveRegistryAuth('conn-1', 'ghcr.io')).toThrow('Connection Hub is for docker.io, not ghcr.io');
    expect(() => integrations.resolveRegistryAuth('conn-1', 'not a host')).toThrow(/is for docker.io/);

    // restored onto a host with another key: refused plainly, and the connection asks for its token again
    const elsewhere = new IntegrationsService(store, new SecretBox(randomBytes(32)), hubFetch);
    expect(() => elsewhere.resolveRegistryAuth('conn-1', 'docker.io')).toThrow(/Re-enter the access token/);
    expect(store.integrations.get('conn-1')?.status).toBe('needs_secret');
    // already marked: reading it again writes nothing, so no change is announced that would re-trigger the read
    const record = vi.spyOn(store.integrations, 'recordTest');
    expect(() => elsewhere.resolveUpdateAuth('conn-1')).toThrow(/Re-enter the access token/);
    expect(record).not.toHaveBeenCalled();
    expect(new IntegrationsService(store, new SecretBox(key)).resolveRegistryAuth('conn-1', 'docker.io').auth.password).toBe(SECRET);

    integrations.remove('conn-1');
    expect(() => integrations.resolveRegistryAuth('conn-1', 'docker.io')).toThrow(/was removed/);
    expect(() => integrations.remove('conn-1')).toThrow(/No connection conn-1/);
  });

  test("an engine's release job names a connection by id; the server alone turns it into credentials for that registry", async () => {
    const { integrations } = service();
    integrations.add({ integrationKey: 'docker-registry', label: 'Hub', config: HUB, secret: SECRET });
    const startReleaseJob = vi.fn(async () => ({ jobId: 'j1', phase: 'push' as const, status: 'running' as const, image: 'docker.io/me/app:1.0.0', digest: null, outputTail: '', error: null, durationMs: null }));
    const routes = { releases: { startReleaseJob }, integrations } as unknown as HostRoutes;
    const start = (registry: string) => {
      const input = { op: 'start', idempotencyKey: 'rel-1', phase: 'push', registry, image: 'me/app', version: '1.0.0', commitId: 'abc', connectionId: 'conn-1' };
      return answerHostCall(routes, 'p-a', engineToServer.parse({ type: 'host.call', callId: 1, call: { name: 'host.release.job', input } }) as Extract<EngineToServer, { type: 'host.call' }>);
    };
    expect(await start('docker.io')).toMatchObject({ type: 'host.answer' });
    expect(startReleaseJob).toHaveBeenCalledWith('p-a', expect.objectContaining({ registry: 'docker.io', auth: { username: 'me', password: SECRET } }));

    const refused = await start('evil.example');
    expect(refused).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
    expect(JSON.stringify(refused)).not.toContain('SENTINEL');
    expect(startReleaseJob).toHaveBeenCalledTimes(1);
  });
});

describe('mcp-servers', () => {
  const TOKEN = 'sk_live_SENTINEL_9f8e';
  const HTTP: Extract<McpConfig, { transport: 'http' }> = { transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'headers', headers: [{ key: 'X-Api-Key', value: TOKEN }] };
  interface Probed { ok: boolean; message: string; toolCount: number | null; toolNames: string[]; httpKind: 'http' | 'sse'; authRequired: boolean; wwwAuthenticate: string | null }
  const OK_PROBE: Probed = { ok: true, message: 'Connected, 3 tools', toolCount: 3, toolNames: ['a', 'b', 'c'], httpKind: 'sse', authRequired: false, wwwAuthenticate: null };

  function setup(deps: ConstructorParameters<typeof McpServersService>[2] = {}) {
    const clock = { now: 1_000 };
    const store = controlStore(clock);
    const box = new SecretBox(randomBytes(32), 1, 'mcp_secret');
    let n = 0;
    const probeHttp = vi.fn(async (): Promise<Probed> => OK_PROBE);
    const probeStdio = vi.fn(async (): Promise<{ ok: boolean; message: string; toolCount: number | null; toolNames: string[] }> => ({ ok: true, message: 'Connected, 1 tools', toolCount: 1, toolNames: ['t'] }));
    const mcp = new McpServersService(store, box, { newId: () => `s${++n}`, now: () => 2_000, probeHttp, probeStdio, ...deps });
    return { store, box, mcp, probeHttp, probeStdio, clock };
  }

  const refusal = (work: () => unknown): string => {
    try {
      work();
    } catch (error) {
      return (error as { code: string }).code;
    }
    return 'none';
  };

  test('sealed values never leave; an unlocked row answers its value; the stored blob is ciphertext', () => {
    const { store, mcp } = setup();
    const added = mcp.add({ name: 'Docs', config: { ...HTTP, headers: [{ key: 'X-Api-Key', value: TOKEN }, { key: 'X-Team', value: 'blue-team', sealed: false }] } });
    expect(JSON.stringify([added, mcp.list()])).not.toContain('SENTINEL');
    const entries = [
      { kind: 'header', key: 'X-Api-Key', hint: '••••9f8e', sealed: true, value: null },
      { kind: 'header', key: 'X-Team', hint: '••••team', sealed: false, value: 'blue-team' },
    ];
    expect(added.entries).toEqual(entries);
    expect(mcp.list()[0]!.entries).toEqual(entries);
    expect(mcp.edit({ id: 's1', name: 'Docs 2' }).entries).toEqual(entries);
    expect(Buffer.from(store.mcpServers.secretRows('s1')[0]!.blob).toString('latin1')).not.toContain('SENTINEL');
  });

  test('a list reads every unlocked value in one query, not one per server', () => {
    const { store, mcp } = setup();
    for (const name of ['One', 'Two']) mcp.add({ name, config: { ...HTTP, headers: [{ key: 'X-Team', value: name, sealed: false }] } });
    const perServer = vi.spyOn(store.mcpServers, 'secretRows');
    const bulk = vi.spyOn(store.mcpServers, 'unlockedRows');
    expect(mcp.list().map((server) => server.entries[0]!.value)).toEqual(['One', 'Two']);
    expect(bulk).toHaveBeenCalledTimes(1);
    expect(perServer).not.toHaveBeenCalled();
  });

  test('an edit to another origin must enter header values again; the same origin keeps them', () => {
    const { mcp } = setup();
    mcp.add({ name: 'Docs', config: HTTP });
    const moved = (headers: { key: string; value?: string }[]): typeof HTTP => ({ ...HTTP, url: 'https://other.example.com/mcp', headers });
    expect(refusal(() => mcp.edit({ id: 's1', config: moved([{ key: 'X-Api-Key' }]) }))).toBe('invalid');
    expect(mcp.edit({ id: 's1', config: moved([{ key: 'X-Api-Key', value: 'fresh-value' }]) }).url).toBe('https://other.example.com/mcp');
    expect(mcp.edit({ id: 's1', config: { ...moved([{ key: 'X-Api-Key' }]), url: 'https://other.example.com/v2' } }).entries).toHaveLength(1);
    expect(refusal(() => mcp.edit({ id: 's1', config: { ...HTTP, headers: [{ key: 'X-New' }] } }))).toBe('invalid');
  });

  test('invalid configs, the 51st server and a duplicate slug are refused with their codes', () => {
    const { mcp } = setup();
    const invalidConfigs: McpConfig[] = [
      { ...HTTP, authMode: 'oauth', headers: [{ key: 'Authorization', value: 'x' }] },
      { ...HTTP, authMode: 'none' },
      { ...HTTP, url: 'http://public.example.com/mcp' },
      { ...HTTP, headers: [{ key: 'Host', value: 'x' }] },
      { ...HTTP, headers: [{ key: 'X-A', value: 'x' }, { key: 'x-a', value: 'y' }] },
      { ...HTTP, headers: [{ key: 'X-A', value: 'a\nb' }] },
      { transport: 'stdio', command: 'npx && rm', args: [] },
      { transport: 'stdio', command: 'npx', args: [], env: [{ key: 'LD_PRELOAD', value: 'x' }] },
      { transport: 'stdio', command: 'npx', args: Array.from({ length: 33 }, () => 'a') },
    ];
    for (const config of invalidConfigs) expect(refusal(() => mcp.add({ name: 'X', config }))).toBe('invalid');
    expect(refusal(() => mcp.add({ name: 'relay-extra', config: HTTP }))).toBe('invalid');
    mcp.add({ name: 'Docs', config: HTTP });
    expect(refusal(() => mcp.add({ name: 'docs!', config: HTTP }))).toBe('conflict');
    for (let i = 2; i <= 50; i++) mcp.add({ name: `Server ${i}`, config: HTTP });
    expect(refusal(() => mcp.add({ name: 'One more', config: HTTP }))).toBe('conflict');
  });

  test('a draft test leaves the stored state alone; a saved test stores the count and bounded names', async () => {
    const { mcp, probeHttp } = setup();
    mcp.add({ name: 'Docs', config: HTTP });
    await mcp.test({ id: 's1', config: HTTP });
    expect(mcp.list()[0]).toMatchObject({ status: 'untested', toolCount: null, lastTestedAt: null });

    const names = Array.from({ length: 150 }, (_, i) => `tool-${i}-${'x'.repeat(80)}`);
    probeHttp.mockResolvedValueOnce({ ...OK_PROBE, toolCount: 150, toolNames: names });
    expect(await mcp.test({ id: 's1' })).toMatchObject({ ok: true, toolCount: 150, httpKind: 'sse' });
    const saved = mcp.list()[0]!;
    expect(saved).toMatchObject({ status: 'connected', toolCount: 150, httpKind: 'sse', lastTestedAt: 1_000 });
    expect(saved.toolNames.length).toBeLessThanOrEqual(100);
    expect(saved.toolNames.every((name) => name.length <= 64)).toBe(true);
    expect(JSON.stringify(saved.toolNames).length).toBeLessThan(4_000);
    expect(probeHttp).toHaveBeenLastCalledWith({ url: HTTP.url, headers: { 'X-Api-Key': TOKEN } }, expect.anything());

    probeHttp.mockResolvedValueOnce({ ...OK_PROBE, ok: false, message: 'Connection failed', toolCount: null, toolNames: [], httpKind: 'http' });
    await mcp.test({ id: 's1' });
    expect(mcp.list()[0]).toMatchObject({ status: 'error', lastError: 'Connection failed', httpKind: 'sse' });
  });

  test('at most four probes run at once; a fifth is told to retry', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { mcp, probeHttp } = setup();
    probeHttp.mockImplementation(async () => (await gate, OK_PROBE));
    const running = Array.from({ length: 4 }, () => mcp.test({ config: HTTP }));
    expect(await mcp.test({ config: HTTP })).toMatchObject({ ok: false, message: expect.stringContaining('Too many tests') });
    release();
    expect((await Promise.all(running)).every((result) => result.ok)).toBe(true);
    expect(await mcp.test({ config: HTTP })).toMatchObject({ ok: true });
  });

  test('an OAuth server is probed with the injected bearer; without one it says sign-in is needed and records nothing', async () => {
    const bearerFor = vi.fn<(id: string) => Promise<string | null>>(async () => 'tok-1');
    const { mcp, probeHttp } = setup({ bearerFor });
    mcp.add({ name: 'Cloud', config: { transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'oauth' } });
    await mcp.test({ id: 's1' });
    expect(probeHttp).toHaveBeenLastCalledWith({ url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer tok-1' } }, expect.anything());
    bearerFor.mockResolvedValue(null);
    expect(await mcp.test({ id: 's1' })).toMatchObject({ ok: false, authRequired: true });
    expect(mcp.list()[0]).toMatchObject({ status: 'connected', lastError: null });
  });

  test('a value sealed for another server or key marks the server error once and is never probed', async () => {
    const { store, box, mcp, probeHttp, clock } = setup();
    mcp.add({ name: 'Docs', config: HTTP });
    store.mcpServers.save({
      id: 's1', name: 'Docs', slug: 'docs', transport: 'http', url: HTTP.url as string, authMode: 'headers', command: null, args: [], defaultScope: 'lead_and_playbooks',
      entries: [{ kind: 'header', key: 'X-Api-Key', sealed: false, secret: box.seal('other:header:X-Api-Key', TOKEN) }],
    });
    expect(mcp.list()[0]!.entries[0]!.value).toBeNull();
    const marked = store.mcpServers.get('s1')!;
    expect(marked).toMatchObject({ status: 'error' });
    clock.now = 5_000;
    mcp.list();
    expect(await mcp.test({ id: 's1' })).toMatchObject({ ok: false, message: expect.stringContaining('Re-enter') });
    expect(probeHttp).not.toHaveBeenCalled();
    expect(store.mcpServers.get('s1')!.updatedAt).toBe(marked.updatedAt);
  });

  test('a local command is probed with its env values; its secrets stay sealed', async () => {
    const { mcp, probeStdio } = setup();
    const added = mcp.add({ name: 'Local', config: { transport: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: [{ key: 'API_KEY', value: TOKEN }] } });
    expect(JSON.stringify(added)).not.toContain('SENTINEL');
    await mcp.test({ id: 's1' });
    expect(probeStdio).toHaveBeenCalledWith({ command: 'npx', args: ['-y', 'pkg'], env: { API_KEY: TOKEN } }, expect.anything());
    expect(refusal(() => mcp.edit({ id: 's1', config: { transport: 'stdio', command: 'other', args: [], env: [{ key: 'API_KEY' }] } }))).toBe('invalid');
  });

  test('enabling needs an attachable server, disabling is always allowed, and the scope follows the server default', async () => {
    const { mcp, probeHttp } = setup();
    mcp.add({ name: 'Docs', defaultScope: 'all_agents', config: HTTP });
    expect(mcp.setBinding('p-a', 's1', true)).toEqual([{ serverId: 's1', scope: 'all_agents' }]);
    expect(mcp.setBinding('p-a', 's1', true, 'lead_and_playbooks')).toEqual([{ serverId: 's1', scope: 'lead_and_playbooks' }]);
    expect(mcp.setBinding('p-a', 's1', true)).toEqual([{ serverId: 's1', scope: 'lead_and_playbooks' }]);
    probeHttp.mockResolvedValueOnce({ ...OK_PROBE, ok: false, message: 'down', toolCount: null, toolNames: [] });
    await mcp.test({ id: 's1' });
    expect(refusal(() => mcp.setBinding('p-b', 's1', true))).toBe('conflict');
    expect(mcp.setBinding('p-a', 's1', false)).toEqual([]);
    expect(refusal(() => mcp.setBinding('nope', 's1', false))).toBe('notFound');
    expect(refusal(() => mcp.remove('missing'))).toBe('notFound');
  });

  test('an edit that fails part-way keeps the server, its values and its sign-in as they were', () => {
    const { store, mcp } = setup();
    mcp.add({ name: 'Docs', config: { ...HTTP, authMode: 'oauth', headers: [] } });
    store.mcpServers.saveOauth(
      's1',
      { status: 'connected', issuer: null, authorizationEndpoint: null, tokenEndpoint: null, registrationEndpoint: null, resource: null, clientId: 'c', clientRegistration: 'manual', redirectUri: null, scope: null, grantedAt: 1, obtainedAt: 1, expiresAt: null, lastError: null },
      [{ key: 'access_token', secret: { blob: new Uint8Array([1]), keyVersion: 1, hint: '••••' } }],
    );
    const before = mcp.list();
    // the move forgets the sign-in first; the value without a stored or new secret then fails the write
    const input = { id: 's1', name: 'Docs', slug: 'docs', transport: 'http' as const, url: 'https://other.example.com/mcp', authMode: 'oauth' as const, command: null, args: [], defaultScope: 'lead_and_playbooks' as const };
    expect(() => store.mcpServers.save({ ...input, clearOauth: true, entries: [{ kind: 'header', key: 'X-Missing', sealed: true }] })).toThrow('no stored value');
    expect(mcp.list()).toEqual(before);
    expect(store.mcpServers.secretRows('s1')).toHaveLength(1);

    const cleared = vi.spyOn(store.mcpServers, 'clearOauth');
    expect(mcp.edit({ id: 's1', config: { ...HTTP, url: input.url, authMode: 'oauth', headers: [] } }).oauth).toBeNull();
    // forgotten inside the save's transaction, never in one of its own ahead of it
    expect(cleared).not.toHaveBeenCalled();
  });
});
