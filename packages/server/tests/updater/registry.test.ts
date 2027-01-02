import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { scratch } from './fixture';
import { assertRepositoryPath, latestDigest, matchesRepoDigest, parseAuthBody, probeRegistryTag, probeRegistryTags, parseSchemeBody, registryEndpoint, registryVersion, sameRegistry, sweepDockerConfigs, testRegistryConnection, testRegistryRepositories, testRepositoryPush } from '../../src/updater/registry';

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | null;
}
type Route = (seen: Seen) => Response;

/** A mock `fetch` answering `origin + path` from `routes` (404 otherwise), keeping every request it was sent. */
function mockRegistry(routes: Record<string, Route>) {
  const calls: Seen[] = [];
  const get = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const seen = { method: init?.method ?? 'GET', url: `${url.origin}${url.pathname}`, authorization: new Headers(init?.headers).get('authorization') };
    calls.push({ ...seen, url: url.href });
    return routes[seen.url]?.(seen) ?? new Response('missing', { status: 404 });
  };
  return { get: get as typeof fetch, calls };
}

/** A route that answers `ok` only to `Bearer <token>`, and otherwise challenges with `realm`. */
const bearer = (token: string, realm: string, ok: Route): Route => (seen) =>
  seen.authorization === `Bearer ${token}` ? ok(seen) : new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer realm="${realm}",service="reg"` } });
const digestAnswer = (): Response => new Response(null, { headers: { 'docker-content-digest': 'sha256:new' } });
const config = (env: string[]) => () => Response.json({ config: { Env: ['PATH=/usr/bin', ...env] } });
const basic = (user: string, pass: string): string => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

test('local registries speak plain HTTP, Docker Hub maps to its API and auth key, other hosts use HTTPS', () => {
  expect(registryEndpoint('10.0.0.5:5000')).toEqual({ apiBase: 'http://10.0.0.5:5000', dockerAuthKey: '10.0.0.5:5000', scheme: 'http' });
  expect(registryEndpoint('localhost:5000').scheme).toBe('http');
  expect(registryEndpoint('172.32.0.1').scheme).toBe('https');
  expect(registryEndpoint('docker.io')).toEqual({ apiBase: 'https://registry-1.docker.io', dockerAuthKey: 'https://index.docker.io/v1/', scheme: 'https' });
  expect(registryEndpoint('ghcr.io')).toEqual({ apiBase: 'https://ghcr.io', dockerAuthKey: 'ghcr.io', scheme: 'https' });
  expect(registryEndpoint('10.0.0.5', 'https').apiBase).toBe('https://10.0.0.5');
  expect(() => registryEndpoint('evil.io/../x')).toThrow(/Invalid registry host/);
});

test('registries are the same as Docker resolves them: Docker Hub aliases match, other hosts and ports do not', () => {
  expect(sameRegistry('docker.io', 'Registry-1.Docker.io')).toBe(true);
  expect(sameRegistry('ghcr.io', 'GHCR.io')).toBe(true);
  expect(sameRegistry('ghcr.io', 'docker.io')).toBe(false);
  expect(sameRegistry('reg:5000', 'reg:5001')).toBe(false);
});

test('a plain-HTTP local registry answers the digest and the version without any auth', async () => {
  const base = 'http://localhost:5000/v2/shepless/relay';
  const { get, calls } = mockRegistry({
    [`${base}/manifests/latest`]: digestAnswer,
    [`${base}/manifests/sha256:m`]: () => Response.json({ config: { digest: 'sha256:c' } }),
    [`${base}/blobs/sha256:c`]: config(['RELAY_VERSION=3.13.0']),
  });
  expect(await latestDigest(get, 'localhost:5000', 'shepless/relay', 'latest')).toBe('sha256:new');
  expect(await registryVersion(get, 'localhost:5000', 'shepless/relay', 'sha256:m')).toBe('3.13.0');
  expect(calls.every((call) => call.authorization === null)).toBe(true);
});

test('Docker Hub: the Bearer challenge is exchanged once with Basic credentials, and a CDN redirect never gets the token', async () => {
  const base = 'https://registry-1.docker.io/v2/shepless/relay';
  const { get, calls } = mockRegistry({
    'https://auth.docker.io/token': ({ authorization }) => (authorization === basic('me', 'pw') ? Response.json({ token: 'tk' }) : new Response(null, { status: 401 })),
    [`${base}/manifests/sha256:m`]: bearer('tk', 'https://auth.docker.io/token', () => Response.json({ config: { digest: 'sha256:c' } })),
    [`${base}/blobs/sha256:c`]: bearer('tk', 'https://auth.docker.io/token', () => new Response(null, { status: 307, headers: { location: 'https://cdn.example/blob' } })),
    'https://cdn.example/blob': config(['RELAY_VERSION=3.14.0']),
  });
  expect(await registryVersion(get, 'docker.io', 'shepless/relay', 'sha256:m', { username: 'me', password: 'pw' })).toBe('3.14.0');
  const tokenCalls = calls.filter((call) => call.url.startsWith('https://auth.docker.io/'));
  expect(tokenCalls).toHaveLength(1);
  expect(new URL(tokenCalls[0]!.url).searchParams.get('scope')).toBe('repository:shepless/relay:pull');
  expect(calls.find((call) => call.url === 'https://cdn.example/blob')?.authorization).toBeNull();
});

test('GHCR: an anonymous HEAD learns the digest via access_token, and a multi-arch index is followed past attestations', async () => {
  const base = 'https://ghcr.io/v2/acme/relay';
  const realm = 'https://ghcr.io/token';
  const { get } = mockRegistry({
    [realm]: () => Response.json({ access_token: 'gt' }),
    [`${base}/manifests/latest`]: bearer('gt', realm, digestAnswer),
    [`${base}/manifests/sha256:idx`]: bearer('gt', realm, () =>
      Response.json({ manifests: [{ digest: 'sha256:att', platform: { architecture: 'unknown' } }, { digest: 'sha256:img', platform: { architecture: 'amd64' } }] }),
    ),
    [`${base}/manifests/sha256:img`]: bearer('gt', realm, () => Response.json({ config: { digest: 'sha256:c' } })),
    [`${base}/blobs/sha256:c`]: bearer('gt', realm, config(['RELAY_VERSION=3.13.0'])),
  });
  expect(await latestDigest(get, 'ghcr.io', 'acme/relay', 'latest')).toBe('sha256:new');
  expect(await registryVersion(get, 'ghcr.io', 'acme/relay', 'sha256:idx', { username: 'me', password: 'pw' })).toBe('3.13.0');
});

test('an HTTPS registry whose token realm is plain HTTP never receives the credentials', async () => {
  const { get, calls } = mockRegistry({
    'https://ghcr.io/v2/acme/relay/manifests/latest': bearer('t', 'http://ghcr.io/token', digestAnswer),
    'http://ghcr.io/token': () => Response.json({ token: 't' }),
  });
  expect(await latestDigest(get, 'ghcr.io', 'acme/relay', 'latest', { username: 'me', password: 'pw' })).toBeNull();
  expect(calls.map((call) => call.url)).toEqual(['https://ghcr.io/v2/acme/relay/manifests/latest']);
});

test('no version when the image bakes none (empty), or the registry cannot answer', async () => {
  const base = 'https://reg.example/v2/shepless/relay';
  const empty = mockRegistry({ [`${base}/manifests/sha256:m`]: () => Response.json({ config: { digest: 'sha256:c' } }), [`${base}/blobs/sha256:c`]: config(['RELAY_VERSION=']) });
  expect(await registryVersion(empty.get, 'reg.example', 'shepless/relay', 'sha256:m')).toBeNull();
  expect(await registryVersion(mockRegistry({}).get, 'reg.example', 'shepless/relay', 'sha256:m')).toBeNull();
  expect(await registryVersion(async () => Promise.reject(new Error('down')), 'reg.example', 'shepless/relay', 'sha256:m')).toBeNull();
});

test('request auth is optional, but a malformed one is refused rather than ignored', () => {
  expect(parseAuthBody({})).toBeUndefined();
  expect(parseAuthBody({ auth: { username: 'me', password: 'pw' } })).toEqual({ username: 'me', password: 'pw' });
  for (const auth of ['me:pw', { username: 'me' }, { username: 'a:b', password: 'pw' }, { username: 'me', password: '' }]) expect(() => parseAuthBody({ auth })).toThrow(/auth must be/);
});

test('the start-up sweep removes only stale relay-docker-cfg folders', async () => {
  const dir = scratch();
  for (const name of ['relay-docker-cfg-abc', 'relay-docker-cfg-def', 'keep-me']) mkdirSync(join(dir, name, 'inner'), { recursive: true });
  expect(await sweepDockerConfigs(dir)).toBe(2);
  expect(readdirSync(dir)).toEqual(['keep-me']);
  expect(existsSync(join(dir, 'keep-me', 'inner'))).toBe(true);
});

/** What an upstream registry might put in an error body; no test message may ever carry it. */
const UPSTREAM = 'upstream-body-SENTINEL';
const AUTH = { username: 'me', password: 'pw-SENTINEL' };

test('the connection test signs in with GET /v2/ (GHCR answers HEAD 405), exchanging a Bearer token without a scope', async () => {
  const realm = 'https://ghcr.io/token';
  const { get, calls } = mockRegistry({
    [realm]: ({ authorization }) => (authorization === basic(AUTH.username, AUTH.password) ? Response.json({ token: 'gt' }) : new Response(null, { status: 401 })),
    'https://ghcr.io/v2/': (seen) => (seen.method === 'HEAD' ? new Response(null, { status: 405 }) : bearer('gt', realm, () => Response.json({}))(seen)),
  });
  expect(await testRegistryConnection(get, 'ghcr.io', AUTH)).toEqual({ ok: true, status: 200, message: 'Connected to ghcr.io' });
  expect(calls.every((call) => call.method === 'GET')).toBe(true);
  expect(new URL(calls.find((call) => call.url.startsWith(realm))!.url).searchParams.has('scope')).toBe(false);
});

test('the connection test answers a Basic challenge once, over plain HTTP to a private registry', async () => {
  const { get, calls } = mockRegistry({
    'http://10.0.0.5:5000/v2/': ({ authorization }) =>
      authorization === basic(AUTH.username, AUTH.password) ? Response.json({}) : new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="reg"' } }),
  });
  expect((await testRegistryConnection(get, '10.0.0.5:5000', AUTH)).ok).toBe(true);
  expect(calls).toHaveLength(2);
});

test('a failed connection test says what failed in Relay\'s words, never the upstream body or the secret', async () => {
  const answering = (status: number, headers: Record<string, string> = {}) => mockRegistry({ 'https://reg.example/v2/': () => new Response(UPSTREAM, { status, headers }) }).get;
  const challenge = { 'www-authenticate': 'Basic realm="reg"' };
  const results = [
    await testRegistryConnection(answering(401, challenge), 'reg.example', AUTH),
    await testRegistryConnection(answering(401, challenge), 'reg.example'),
    await testRegistryConnection(answering(403), 'reg.example', AUTH),
    await testRegistryConnection(answering(500), 'reg.example', AUTH),
    // a Bearer token service that turns the credentials down is a refusal, not an unreachable registry
    await testRegistryConnection(mockRegistry({
      'https://reg.example/v2/': bearer('t', 'https://reg.example/token', () => Response.json({})),
      'https://reg.example/token': () => new Response(UPSTREAM, { status: 401 }),
    }).get, 'reg.example', AUTH),
    await testRegistryConnection(async () => Promise.reject(new Error(`refused ${AUTH.password}`)), 'reg.example', AUTH),
  ];
  expect(results.map(({ ok, status, message }) => [ok, status, message])).toEqual([
    [false, 401, 'The registry refused these credentials'],
    [false, 401, 'The registry needs credentials'],
    [false, 403, 'These credentials are not allowed to use this registry'],
    [false, 500, 'The registry answered HTTP 500'],
    [false, 401, 'The registry refused these credentials'],
    [false, null, 'Could not reach reg.example: refused ***'],
  ]);
  expect(JSON.stringify(results)).not.toMatch(/SENTINEL/);
});

/** What each registry really answers a blob-upload `POST`: the challenge, `202` + `Location`, and a refusal. */
const upload = (registry: string, repository: string) => `${registry}/v2/${repository}/blobs/uploads/`;
const pushChallenge = (realm: string, service: string, repository: string): Response =>
  new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer realm="${realm}",service="${service}",scope="repository:${repository}:pull,push"` } });
const accepted = (location: string): Response => new Response(null, { status: 202, headers: { location, range: '0-0', 'docker-upload-uuid': 'u1' } });
const denied = (): Response =>
  Response.json({ errors: [{ code: 'DENIED', message: 'requested access to the resource is denied' }] }, { status: 403 });

test('a Docker Hub push probe asks a push-scoped token, opens an upload and drops it', async () => {
  const { get, calls } = mockRegistry({
    'https://registry-1.docker.io/v2/': bearer('ht', 'https://auth.docker.io/token', () => Response.json({})),
    'https://auth.docker.io/token': () => Response.json({ token: 'ht', access_token: 'ht', expires_in: 300 }),
    [upload('https://registry-1.docker.io', 'library/nginx')]: (seen) =>
      seen.authorization === 'Bearer ht' ? accepted('https://registry-1.docker.io/v2/library/nginx/blobs/uploads/u1?_state=abc') : pushChallenge('https://auth.docker.io/token', 'registry.docker.io', 'library/nginx'),
    'https://registry-1.docker.io/v2/library/nginx/blobs/uploads/u1': () => new Response(null, { status: 204 }),
  });
  expect(await testRepositoryPush(get, 'docker.io', 'nginx', AUTH)).toEqual({ image: 'nginx', ok: true, status: 202, message: 'Can push to nginx' });
  const probe = calls.filter((call) => call.method === 'POST');
  expect(probe.map((call) => call.authorization)).toEqual([null, 'Bearer ht']);
  expect(calls.at(-1)).toMatchObject({ method: 'DELETE', authorization: 'Bearer ht' });
  expect(new URL(calls.find((call) => call.url.startsWith('https://auth.docker.io/token?') && call.url.includes('library'))!.url).searchParams.get('scope')).toBe('repository:library/nginx:pull,push');
});

test('a read-only token passes the sign-in but is refused the upload, and a refused repository fails the aggregate', async () => {
  const { get } = mockRegistry({
    'https://ghcr.io/v2/': bearer('ro', 'https://ghcr.io/token', () => Response.json({})),
    'https://ghcr.io/token': () => Response.json({ token: 'ro' }),
    [upload('https://ghcr.io', 'acme/app')]: (seen) => (seen.authorization === 'Bearer ro' ? accepted('https://ghcr.io/v2/acme/app/blobs/uploads/u2') : pushChallenge('https://ghcr.io/token', 'ghcr.io', 'acme/app')),
    [upload('https://ghcr.io', 'acme/app-web')]: (seen) => (seen.authorization === 'Bearer ro' ? denied() : pushChallenge('https://ghcr.io/token', 'ghcr.io', 'acme/app-web')),
    'https://ghcr.io/v2/acme/app/blobs/uploads/u2': () => new Response(null, { status: 204 }),
  });
  const result = await testRegistryRepositories(get, 'ghcr.io', ['acme/app', 'acme/app-web'], AUTH);
  expect(result).toEqual({
    ok: false, status: 403, message: 'Cannot push to acme/app-web',
    repositories: [
      { image: 'acme/app', ok: true, status: 202, message: 'Can push to acme/app' },
      { image: 'acme/app-web', ok: false, status: 403, message: 'These credentials cannot push to acme/app-web' },
    ],
  });
  expect(JSON.stringify(result)).not.toMatch(/denied|SENTINEL/);
});

test('a local registry:2 accepts the upload without auth, and a failed sign-in checks no repository', async () => {
  const { get, calls } = mockRegistry({
    'http://localhost:5000/v2/': () => Response.json({}),
    [upload('http://localhost:5000', 'acme/app')]: () => accepted('/v2/acme/app/blobs/uploads/u3?_state=x'),
    'http://localhost:5000/v2/acme/app/blobs/uploads/u3': () => new Response(null, { status: 204 }),
  });
  expect(await testRegistryRepositories(get, 'localhost:5000', ['acme/app'])).toMatchObject({ ok: true, status: 200, message: 'Can push to acme/app', repositories: [{ ok: true }] });
  expect(calls.map((call) => call.method)).toEqual(['GET', 'POST', 'DELETE']);
  const refused = mockRegistry({ 'https://reg.example/v2/': () => new Response(UPSTREAM, { status: 403 }) });
  expect(await testRegistryRepositories(refused.get, 'reg.example', ['a/b'], AUTH)).toEqual({
    ok: false, status: 403, message: 'These credentials are not allowed to use this registry', repositories: [],
  });
});

test('a probe never sends credentials to another origin and redacts secrets', async () => {
  const { get, calls } = mockRegistry({
    [upload('https://reg.example', 'a/b')]: ({ authorization }) =>
      authorization === basic(AUTH.username, AUTH.password) ? accepted('https://cdn.example/uploads/u4') : new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="reg"' } }),
  });
  expect((await testRepositoryPush(get, 'reg.example', 'a/b', AUTH)).ok).toBe(true);
  expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
  expect(await testRepositoryPush(async () => Promise.reject(new Error(`refused ${AUTH.password}`)), 'reg.example', 'a/b', AUTH))
    .toEqual({ image: 'a/b', ok: false, status: null, message: 'Could not reach reg.example: refused ***' });
});

test('a same-origin upload that cannot be dropped still passes the probe', async () => {
  for (const drop of [() => new Response(null, { status: 500 }), () => { throw new Error('connection reset'); }]) {
    const { get, calls } = mockRegistry({
      [upload('http://localhost:5000', 'a/b')]: () => accepted('/v2/a/b/blobs/uploads/u5'),
      'http://localhost:5000/v2/a/b/blobs/uploads/u5': drop,
    });
    expect(await testRepositoryPush(get, 'localhost:5000', 'a/b')).toEqual({ image: 'a/b', ok: true, status: 202, message: 'Can push to a/b' });
    expect(calls.map((call) => call.method)).toEqual(['POST', 'DELETE']);
  }
});

test('an anonymous probe the registry challenges asks for credentials, and the upload start sends an empty body length', async () => {
  const headers: Array<Headers> = [];
  const get = (async (_url: string, init?: RequestInit) => {
    headers.push(new Headers(init?.headers));
    return new Response(null, { status: 401 });
  }) as unknown as typeof fetch;
  expect(await testRepositoryPush(get, 'reg.example', 'a/b')).toMatchObject({ ok: false, status: 401, message: 'The registry needs credentials' });
  expect(headers[0]!.get('content-length')).toBe('0');
});

test('an image that could escape /v2/<repository>/ is refused before any request is sent', async () => {
  const get = vi.fn();
  for (const image of ['../../api/v2.0/projects#', 'a/b?x=1', 'a/b#frag', 'a b', 'a/../b', 'a/b:tag', 'a/b@sha256:1', 'A/B', '/a/b', 'a/', 'x'.repeat(201)]) {
    expect(() => assertRepositoryPath(image), image).toThrow(/lower-case repository path/);
    expect(await testRepositoryPush(get as unknown as typeof fetch, 'reg.example', image, AUTH)).toMatchObject({ image, ok: false, status: null });
  }
  expect(get).not.toHaveBeenCalled();
  expect(() => assertRepositoryPath('acme/app-web_2.x')).not.toThrow();
});

test('a RepoDigest names the image bare on Docker Hub (and its aliases) and host-prefixed on every other registry', () => {
  expect(matchesRepoDigest('shepless/relay@sha256:a', 'docker.io', 'shepless/relay')).toBe(true);
  expect(matchesRepoDigest('shepless/relay@sha256:a', 'Registry-1.Docker.io', 'shepless/relay')).toBe(true);
  expect(matchesRepoDigest('ghcr.io/org/app@sha256:a', 'ghcr.io', 'org/app')).toBe(true);
  expect(matchesRepoDigest('org/app@sha256:a', 'ghcr.io', 'org/app')).toBe(false);
  expect(matchesRepoDigest('ghcr.io/org/app@sha256:a', 'docker.io', 'org/app')).toBe(false);
  expect(matchesRepoDigest('other/app@sha256:a', 'docker.io', 'org/app')).toBe(false);
  expect(matchesRepoDigest('ghcr.io/org/app@sha256:a', 'GHCR.io', 'org/app')).toBe(true);
});

test('a link-local registry, redirect or token realm is never contacted, while loopback and private registries are', async () => {
  const metadata = mockRegistry({});
  for (const host of ['169.254.169.254', '[fe80::1]', '[::ffff:169.254.169.254]', '2852039166']) {
    expect(await testRegistryConnection(metadata.get, host, undefined, 'http')).toMatchObject({ ok: false, status: null, message: expect.stringContaining('link-local') });
  }
  const hop = mockRegistry({ 'https://reg.example/v2/': () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }) });
  expect(await testRegistryConnection(hop.get, 'reg.example')).toMatchObject({ ok: false, message: expect.stringContaining('link-local') });
  const realm = mockRegistry({ 'https://reg.example/v2/': () => new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://[fe80::1]/token"' } }) });
  expect(await testRegistryConnection(realm.get, 'reg.example')).toMatchObject({ ok: false, message: expect.stringContaining('link-local') });
  expect([...metadata.calls, ...hop.calls, ...realm.calls].map((call) => call.url)).toEqual(['https://reg.example/v2/', 'https://reg.example/v2/']);

  const local = mockRegistry({ 'http://localhost:5000/v2/': () => new Response('{}'), 'http://10.0.0.5:5000/v2/': () => new Response('{}') });
  expect((await testRegistryConnection(local.get, 'localhost:5000')).ok).toBe(true);
  expect((await testRegistryConnection(local.get, '10.0.0.5:5000')).ok).toBe(true);
});

test('a chunked JSON answer is cut off at the size cap instead of being buffered whole', async () => {
  const chunk = new Uint8Array(1024 * 1024);
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({ pull: (controller) => { pulled++; controller.enqueue(chunk); } });
  const { get } = mockRegistry({ 'https://reg.example/v2/org/app/manifests/sha256:m': () => new Response(endless) });
  expect(await registryVersion(get, 'reg.example', 'org/app', 'sha256:m')).toBeNull();
  expect(pulled).toBeLessThan(10);
});

test('the optional body scheme is auto, http or https; anything else is refused', () => {
  expect(parseSchemeBody({})).toBeUndefined();
  expect(parseSchemeBody({ scheme: 'http' })).toBe('http');
  for (const scheme of ['ftp', 1, '']) expect(() => parseSchemeBody({ scheme })).toThrow(/scheme must be/);
});

test('a tag probe is exists on 200 with its digest, missing on 404, and error for every other answer, never a guess', async () => {
  const base = 'http://localhost:5000/v2/shepless/relay/manifests';
  const { get, calls } = mockRegistry({
    [`${base}/1.0.0`]: digestAnswer,
    [`${base}/forbidden`]: () => new Response(null, { status: 403 }),
    [`${base}/throttled`]: () => new Response(null, { status: 429 }),
    [`${base}/down`]: () => new Response(null, { status: 503 }),
    [`${base}/challenged`]: () => new Response(null, { status: 401 }),
  });
  const probe = (tag: string) => probeRegistryTag(get, 'localhost:5000', 'shepless/relay', tag);
  expect(await probe('1.0.0')).toEqual({ status: 'exists', digest: 'sha256:new', error: null });
  expect(await probe('0.9.0')).toEqual({ status: 'missing', digest: null, error: null });
  expect(await probe('forbidden')).toEqual({ status: 'error', digest: null, error: 'These credentials are not allowed to use this registry' });
  expect(await probe('throttled')).toMatchObject({ status: 'error', error: 'The registry answered HTTP 429' });
  expect(await probe('down')).toMatchObject({ status: 'error', error: 'The registry answered HTTP 503' });
  expect(await probe('challenged')).toMatchObject({ status: 'error', error: 'The registry needs credentials' });
  expect(calls.every((call) => call.method === 'HEAD')).toBe(true);
});

test('a tag probe on Docker Hub exchanges a Bearer token once, and a refused sign-in or a dead network is an error in Relay\'s words', async () => {
  const base = 'https://registry-1.docker.io/v2/shepless/relay/manifests/2.0.0';
  const { get, calls } = mockRegistry({
    'https://auth.docker.io/token': ({ authorization }) => (authorization === basic('me', 'pw') ? Response.json({ token: 'tk' }) : new Response('nope: pw', { status: 401 })),
    [base]: bearer('tk', 'https://auth.docker.io/token', digestAnswer),
  });
  expect(await probeRegistryTag(get, 'docker.io', 'shepless/relay', '2.0.0', { username: 'me', password: 'pw' })).toMatchObject({ status: 'exists', digest: 'sha256:new' });
  expect(new URL(calls.find((call) => call.url.startsWith('https://auth.docker.io/'))!.url).searchParams.get('scope')).toBe('repository:shepless/relay:pull');

  const refused = await probeRegistryTag(get, 'docker.io', 'shepless/relay', '2.0.0', { username: 'me', password: 'wrong' });
  expect(refused).toEqual({ status: 'error', digest: null, error: 'The registry refused these credentials' });

  const offline = (async () => {
    throw new Error('connect ECONNREFUSED while using pw');
  }) as unknown as typeof fetch;
  const dead = await probeRegistryTag(offline, 'ghcr.io', 'acme/relay', '1.0.0', { username: 'me', password: 'pw' });
  expect(dead).toMatchObject({ status: 'error', error: 'Could not reach ghcr.io: connect ECONNREFUSED while using ***' });
});

test('a tag probe of an image that could escape /v2/<repository>/ answers error without any request', async () => {
  const { get, calls } = mockRegistry({});
  expect(await probeRegistryTag(get, 'localhost:5000', '../admin', 'latest')).toMatchObject({ status: 'error' });
  for (const tag of ['.', '..', '', '-lead', 'a/b']) expect(await probeRegistryTag(get, 'localhost:5000', 'shepless/relay', tag)).toMatchObject({ status: 'error' });
  expect(calls).toEqual([]);
});

test('batch probes answer in the order asked, at most four at once', async () => {
  let running = 0;
  let peak = 0;
  const get = (async (input: string | URL | Request) => {
    peak = Math.max(peak, ++running);
    await new Promise((resolve) => setImmediate(resolve));
    running--;
    return String(input).endsWith('/missing') ? new Response(null, { status: 404 }) : digestAnswer();
  }) as typeof fetch;
  const targets = ['a', 'b', 'missing', 'd', 'e', 'f', 'g'].map((tag, at) => ({ id: `t${at}`, image: 'shepless/relay', tag }));
  const results = await probeRegistryTags(get, 'localhost:5000', targets);
  expect(results.map((result) => [result.id, result.tag, result.status])).toEqual(targets.map((target) => [target.id, target.tag, target.tag === 'missing' ? 'missing' : 'exists']));
  expect(peak).toBe(4);
});

test('a batch that outlasts its budget answers error for what was cut off, and keeps what finished', async () => {
  const get = ((input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith('/fast')) return Promise.resolve(digestAnswer());
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  }) as typeof fetch;
  const targets = ['fast', 'hung'].map((tag) => ({ id: tag, image: 'shepless/relay', tag }));
  const results = await probeRegistryTags(get, 'localhost:5000', targets, undefined, 'auto', 20);
  expect(results.map((result) => result.status)).toEqual(['exists', 'error']);
  expect(results[1]?.error).toContain('aborted');
});
