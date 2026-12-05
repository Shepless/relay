import * as assert from 'node:assert/strict';
import { generateKeyPairSync, type JsonWebKey } from 'node:crypto';
import * as http from 'node:http';
import * as net from 'node:net';
import { createCfAccessVerifier } from '../server/cfAccess';
import { matchPreviewPath, parseLoopbackTarget, proxyPreviewHttp, sanitizePreviewSetCookies, stripSensitiveCookies } from '../server/previewProxy';
import { httpGet, signJwt } from './relayServerFixture';

suite('Phase 1 — Headless relay-server, Node IPC transport, WebSocket, Cloudflare Access & Preview Proxy', function () {
  this.timeout(20000);

  test('Cloudflare Access verifier validates RS256 JWTs, cookies, claims, and JWKS key rotation', async () => {
    const k1 = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const k2 = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk1 = { ...(k1.publicKey.export({ format: 'jwk' }) as JsonWebKey), kid: 'key-1' };
    const jwk2 = { ...(k2.publicKey.export({ format: 'jwk' }) as JsonWebKey), kid: 'key-2' };
    const priv1 = k1.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const priv2 = k2.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

    let rotated = false;
    let fetches = 0;
    const now = 1_800_000_000;
    const verifier = createCfAccessVerifier({
      teamDomain: 'shep.cloudflareaccess.com',
      audience: 'aud-relay-123, aud-preview-456',
      allowedEmails: ['owner@example.com'],
      nowSec: () => now,
      fetchJwks: async () => {
        fetches++;
        return { keys: rotated ? [jwk1, jwk2] : [jwk1] };
      },
    });

    const baseClaims = { iss: 'https://shep.cloudflareaccess.com', aud: ['aud-relay-123'], exp: now + 3600, nbf: now - 10, email: 'owner@example.com', sub: 'user-1' };
    const valid = signJwt({ alg: 'RS256', kid: 'key-1' }, baseClaims, priv1);
    const validPreviewAud = signJwt({ alg: 'RS256', kid: 'key-1' }, { ...baseClaims, aud: ['aud-preview-456'] }, priv1);

    // Valid via header, multi-AUD, and multiple CF_Authorization cookies (second valid after shadowed first)
    assert.deepEqual(await verifier.verifyRequest({ headers: { 'cf-access-jwt-assertion': valid } } as unknown as http.IncomingMessage), {
      ok: true,
      email: 'owner@example.com',
      subject: 'user-1',
    });
    assert.equal((await verifier.verifyToken(validPreviewAud)).ok, true, 'accepts second comma-separated AUD');
    assert.equal(
      (await verifier.verifyRequest({ headers: { cookie: `CF_Authorization=stale.bad.tok; other=1; CF_Authorization=${encodeURIComponent(valid)}` } } as unknown as http.IncomingMessage)).ok,
      true,
      'checks all CF_Authorization cookies',
    );
    assert.equal(fetches, 1, 'JWKS cached across checks');

    // Invalid cases: missing, malformed cookie, expired, wrong audience, wrong email, tampered
    assert.equal((await verifier.verifyRequest({ headers: {} } as unknown as http.IncomingMessage)).ok, false);
    assert.equal((await verifier.verifyRequest({ headers: { cookie: 'CF_Authorization=%E0%A4%A' } } as unknown as http.IncomingMessage)).ok, false);
    assert.equal((await verifier.verifyToken(signJwt({ alg: 'RS256', kid: 'key-1' }, { ...baseClaims, exp: now - 1 }, priv1))).ok, false);
    assert.equal((await verifier.verifyToken(signJwt({ alg: 'RS256', kid: 'key-1' }, { ...baseClaims, aud: ['wrong'] }, priv1))).ok, false);
    assert.equal((await verifier.verifyToken(signJwt({ alg: 'RS256', kid: 'key-1' }, { ...baseClaims, email: 'intruder@example.com' }, priv1))).ok, false);
    assert.equal((await verifier.verifyToken(`${valid.slice(0, -4)}AAAA`)).ok, false);

    // Key rotation: unknown kid triggers JWKS refetch and verifies cleanly
    rotated = true;
    const validK2 = signJwt({ alg: 'RS256', kid: 'key-2' }, baseClaims, priv2);
    assert.equal((await verifier.verifyToken(validK2)).ok, true);
    assert.equal(fetches, 2, 'refetched JWKS once on unknown kid');
  });

  test('previewProxy enforces loopback-only SSRF guard and strips Cf-Access headers', async () => {
    assert.ok(parseLoopbackTarget('http://127.0.0.1:5175/app'));
    assert.ok(parseLoopbackTarget('http://localhost:3000'));
    assert.ok(parseLoopbackTarget('https://localhost:8443'));
    assert.equal(parseLoopbackTarget('http://169.254.169.254/latest/meta-data/'), null);
    assert.equal(parseLoopbackTarget('https://evil.example.com'), null);
    assert.equal(parseLoopbackTarget('file:///etc/passwd'), null);
    assert.deepEqual(matchPreviewPath('/preview/proj-1/dashboard?tab=1'), { projectId: 'proj-1', strippedPath: '/dashboard?tab=1' });
    assert.equal(matchPreviewPath('/app/app.js'), null);

    // Spin up upstream loopback server + proxy server
    let seenHeaders: http.IncomingHttpHeaders = {};
    const upstream = http.createServer((req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Set-Cookie': 'evil=1; Path=/' });
      res.end(`upstream:${req.url}`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const upPort = (upstream.address() as net.AddressInfo).port;

    const proxy = http.createServer((req, res) => {
      const m = matchPreviewPath(req.url ?? '/');
      proxyPreviewHttp(req, res, m ? { projectId: m.projectId, projectName: 'Demo', url: `http://127.0.0.1:${upPort}` } : null, m?.strippedPath ?? '/');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
    const proxyPort = (proxy.address() as net.AddressInfo).port;

    try {
      const res = await httpGet(`http://127.0.0.1:${proxyPort}/preview/demo/hello?a=1`, {
        'cf-access-jwt-assertion': 'secret-jwt',
        'cf-access-client-secret': 'secret-token',
        cookie: 'CF_Authorization=secret-cookie; app_session=keepme; CF_AppSession=also-strip',
      });
      assert.equal(res.status, 200);
      assert.equal(res.body, 'upstream:/hello?a=1');
      assert.equal(res.headers['set-cookie'], undefined, 'strips upstream Set-Cookie');
      assert.equal(seenHeaders['cf-access-jwt-assertion'], undefined);
      assert.equal(seenHeaders['cf-access-client-secret'], undefined);
      assert.equal(seenHeaders.cookie, 'app_session=keepme');
      assert.equal(stripSensitiveCookies('CF_Authorization=only'), undefined);

      const offline = await httpGet(`http://127.0.0.1:${proxyPort}/not-running`);
      assert.equal(offline.status, 503);
      assert.match(offline.body, /isn't running/);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  test('previewProxy forwards sanitized multi-value Set-Cookie and rewrites same-host Origin/Referer/Location on isolated preview host', async () => {
    assert.deepEqual(
      sanitizePreviewSetCookies([
        'session=abc; Path=/; HttpOnly; Domain=.shepless.uk; SameSite=Lax',
        'csrf=xyz; Domain=localhost; Path=/',
        'CF_Authorization=forged; Path=/',
        'cf_appsession=forged; Path=/',
      ]),
      ['session=abc; Path=/; HttpOnly; SameSite=Lax', 'csrf=xyz; Path=/'],
    );

    const seen: { origin?: string; referer?: string; xfh?: string }[] = [];
    const upstream = http.createServer((req, res) => {
      seen.push({
        origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
        referer: typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
        xfh: typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'] : undefined,
      });
      res.setHeader('Set-Cookie', [
        'app_session=ok123; Path=/; HttpOnly; Domain=localhost; SameSite=Lax',
        'csrf_token=tok456; Path=/; Domain=.shepless.uk',
        'CF_Authorization=nope; Path=/',
      ]);
      res.setHeader('Location', `http://localhost:${(upstream.address() as net.AddressInfo).port}/dashboard?ok=1`);
      res.writeHead(302);
      res.end('redirecting');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const upPort = (upstream.address() as net.AddressInfo).port;

    const proxy = http.createServer((req, res) => {
      proxyPreviewHttp(req, res, { projectId: 'demo', projectName: 'Demo', url: `http://127.0.0.1:${upPort}` }, req.url ?? '/', { isolatedOrigin: true });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
    const proxyPort = (proxy.address() as net.AddressInfo).port;

    try {
      // 1. Same-host Origin/Referer rewritten to upstream origin; sanitized Set-Cookie & rewritten Location returned
      const res = await httpGet(`http://127.0.0.1:${proxyPort}/login`, {
        host: 'preview.shepless.uk',
        origin: 'https://preview.shepless.uk',
        referer: 'https://preview.shepless.uk/login?next=/',
      });
      assert.equal(res.status, 302);
      assert.deepEqual(res.headers['set-cookie'], [
        'app_session=ok123; Path=/; HttpOnly; SameSite=Lax',
        'csrf_token=tok456; Path=/',
      ]);
      assert.equal(res.headers.location, '/dashboard?ok=1');
      assert.equal(seen[0].origin, `http://127.0.0.1:${upPort}`);
      assert.equal(seen[0].referer, `http://127.0.0.1:${upPort}/login?next=/`);
      assert.equal(seen[0].xfh, 'preview.shepless.uk');

      // 2. Cross-site Origin is NOT rewritten so upstream CSRF checks still reject third-party origins
      await httpGet(`http://127.0.0.1:${proxyPort}/login`, {
        host: 'preview.shepless.uk',
        origin: 'https://evil.example',
      });
      assert.equal(seen[1].origin, 'https://evil.example');
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
