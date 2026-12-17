import { engineToServer, type EngineToServer } from '@relay-v3/contract';
import { randomBytes } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { controlStore } from './fixture';
import { IntegrationsService } from './integrations';
import { answerHostCall, type HostRoutes } from './rpcs';
import { SecretBox } from './secret-box';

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
