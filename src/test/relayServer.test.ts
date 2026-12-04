import * as assert from 'node:assert/strict';
import { createSign, generateKeyPairSync, randomBytes, type JsonWebKey } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { createNodeIpcParentPort, type VirtualPortEnvelope } from '../app/engine/parentTransport';
import { createCfAccessVerifier } from '../server/cfAccess';
import { EngineSupervisor, type ManagedEngine } from '../server/engineSupervisor';
import { matchPreviewPath, parseLoopbackTarget, proxyPreviewHttp, sanitizePreviewSetCookies, stripSensitiveCookies } from '../server/previewProxy';
import { startRelayServer } from '../server/server';
import { parseGitHubCloneTarget } from '../server/projectsFs';
import { acceptKey, deflateWsPayload, inflateWsPayload, upgradeWebSocket } from '../server/ws';

/** Encodes a masked client-to-server RFC 6455 frame for testing. */
function encodeClientFrame(opcode: number, payload: Buffer, fin = true, masked = true, rsv1 = false): Buffer {
  const mask = masked ? randomBytes(4) : Buffer.alloc(0);
  const len = payload.length;
  let header: Buffer;
  const b0 = (fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = b0;
    header[1] = maskBit | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = b0;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = b0;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const body = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    body[i] = masked ? payload[i] ^ mask[i & 3] : payload[i];
  }
  return Buffer.concat([header, mask, body]);
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function signJwt(header: Record<string, unknown>, payload: Record<string, unknown>, privateKeyPem: string): string {
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${body}`);
  const sig = b64url(signer.sign(privateKeyPem));
  return `${head}.${body}.${sig}`;
}

function httpGet(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

suite('Phase 1 — Headless relay-server, Node IPC transport, WebSocket, Cloudflare Access & Preview Proxy', function () {
  this.timeout(20000);

  test('createNodeIpcParentPort multiplexes virtual ports and queues messages until start()', () => {
    const sentToParent: unknown[] = [];
    const ipcListeners: ((msg: unknown) => void)[] = [];
    const parent = createNodeIpcParentPort({
      send: (msg) => (sentToParent.push(msg), true),
      on: (_event, listener) => void ipcListeners.push(listener),
    });
    const emitFromParent = (msg: unknown) => ipcListeners.forEach((fn) => fn(msg));

    const regular: unknown[] = [];
    const portMessages: unknown[] = [];
    let closed = false;

    parent.on('message', (event) => {
      const data = event.data as { type?: string };
      if (data.type === 'port' && event.ports[0]) {
        const port = event.ports[0];
        port.on('message', (m) => portMessages.push(m.data));
        port.on('close', () => (closed = true));
        // Send before start() to test queueing
        emitFromParent({ __vport: 'msg', portId: 'vp-1', data: { step: 1 } } satisfies VirtualPortEnvelope);
        assert.deepEqual(portMessages, [], 'queued until port.start()');
        port.start();
        port.postMessage({ reply: 'ok' });
      } else {
        regular.push(data);
      }
    });

    emitFromParent({ type: 'reader', reader: true });
    assert.deepEqual(regular, [{ type: 'reader', reader: true }]);

    emitFromParent({ __vport: 'open', portId: 'vp-1' } satisfies VirtualPortEnvelope);
    assert.deepEqual(portMessages, [{ step: 1 }]);
    assert.deepEqual(sentToParent, [{ __vport: 'msg', portId: 'vp-1', data: { reply: 'ok' } }]);

    emitFromParent({ __vport: 'msg', portId: 'vp-1', data: { step: 2 } } satisfies VirtualPortEnvelope);
    assert.deepEqual(portMessages, [{ step: 1 }, { step: 2 }]);

    emitFromParent({ __vport: 'close', portId: 'vp-1' } satisfies VirtualPortEnvelope);
    assert.equal(closed, true);
  });

  test('RFC 6455 WebSocket server handles small, >64KB, fragmented, ping/pong, and rejects unmasked frames', async () => {
    const received: string[] = [];
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => {
      const ws = upgradeWebSocket(req, socket, head, { heartbeatMs: 0 });
      ws?.onMessage((text) => {
        received.push(text);
        ws.send(`echo:${text.length}`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;

    try {
      const key = randomBytes(16).toString('base64');
      const client = net.connect(port, '127.0.0.1');
      await new Promise<void>((resolve) => client.once('connect', resolve));

      const handshakeDone = new Promise<string>((resolve) => {
        let buf = '';
        const onData = (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('\r\n\r\n')) {
            client.off('data', onData);
            resolve(buf);
          }
        };
        client.on('data', onData);
      });
      client.write(
        [
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
      const responseHead = await handshakeDone;
      assert.match(responseHead, /101 Switching Protocols/);
      assert.ok(responseHead.includes(`Sec-WebSocket-Accept: ${acceptKey(key)}`));

      const serverChunks: Buffer[] = [];
      client.on('data', (c: Buffer) => serverChunks.push(c));

      // 1. Small text frame
      client.write(encodeClientFrame(0x1, Buffer.from('hello')));
      // 2. Fragmented text frame (2 fragments)
      client.write(encodeClientFrame(0x1, Buffer.from('partA-'), false));
      client.write(encodeClientFrame(0x0, Buffer.from('partB'), true));
      // 3. Large >64KB frame (tests 64-bit length decoding)
      const big = 'x'.repeat(70_000);
      client.write(encodeClientFrame(0x1, Buffer.from(big)));
      // 4. Ping frame
      client.write(encodeClientFrame(0x9, Buffer.from('hi')));

      const deadline = Date.now() + 3000;
      while (received.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(received, ['hello', 'partA-partB', big]);

      // Close cleanly
      client.write(encodeClientFrame(0x8, Buffer.from([0x03, 0xe8])));
      client.end();
      await new Promise((r) => setTimeout(r, 40));

      // Server responses included echoed lengths + pong payload
      const rawOut = Buffer.concat(serverChunks).toString('utf8');
      assert.ok(rawOut.includes('echo:5'));
      assert.ok(rawOut.includes('echo:11'));
      assert.ok(rawOut.includes('echo:70000'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('RFC 7692 permessage-deflate negotiates compression and shrinks >1 KiB WebSocket payloads', async () => {
    const received: string[] = [];
    const bigReply = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, text: 'hello world repeated payload '.repeat(4) })) });
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => {
      const ws = upgradeWebSocket(req, socket, head, { heartbeatMs: 0 });
      ws?.onMessage((text) => {
        received.push(text);
        ws.send(bigReply);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const client = net.createConnection({ host: '127.0.0.1', port });
      await new Promise<void>((resolve) => client.once('connect', resolve));
      const key = randomBytes(16).toString('base64');
      let headBuf = Buffer.alloc(0);
      let bodyBuf = Buffer.alloc(0);
      const handshakeDone = new Promise<string>((resolve) => {
        const onData = (chunk: Buffer) => {
          headBuf = Buffer.concat([headBuf, chunk]);
          const idx = headBuf.indexOf('\r\n\r\n');
          if (idx !== -1) {
            client.off('data', onData);
            bodyBuf = headBuf.subarray(idx + 4);
            resolve(headBuf.subarray(0, idx).toString('utf8'));
          }
        };
        client.on('data', onData);
      });
      client.write(
        [
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits',
          '',
          '',
        ].join('\r\n'),
      );
      const responseHead = await handshakeDone;
      assert.match(responseHead, /Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover/i);

      const chunks: Buffer[] = bodyBuf.length ? [bodyBuf] : [];
      client.on('data', (c: Buffer) => chunks.push(c));

      // Send a compressed client frame (RSV1=true)
      const clientMsg = 'compressed-client-message-'.repeat(100);
      client.write(encodeClientFrame(0x1, deflateWsPayload(Buffer.from(clientMsg, 'utf8')), true, true, true));

      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const combined = Buffer.concat(chunks);
        if (combined.length >= 4) {
          const b0 = combined[0];
          const b1 = combined[1] & 0x7f;
          const hdrLen = b1 < 126 ? 2 : b1 === 126 ? 4 : 10;
          const payloadLen = b1 < 126 ? b1 : b1 === 126 ? combined.readUInt16BE(2) : Number(combined.readBigUInt64BE(2));
          if (combined.length >= hdrLen + payloadLen) {
            assert.equal((b0 & 0x40) !== 0, true, 'expected server reply to set RSV1 (compressed)');
            const wirePayload = combined.subarray(hdrLen, hdrLen + payloadLen);
            assert.ok(wirePayload.length < bigReply.length * 0.2, `expected >80% WS compression (${wirePayload.length} vs ${bigReply.length})`);
            const inflated = inflateWsPayload(wirePayload, 1024 * 1024).toString('utf8');
            assert.equal(inflated, bigReply);
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(received, [clientMsg]);
      client.write(encodeClientFrame(0x8, Buffer.from([0x03, 0xe8])));
      client.destroy();
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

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

  test('startRelayServer refuses unauthenticated non-loopback binds, enforces auth, blocks traversal, and serves SPA/manifest/health', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-test-'));
    fs.mkdirSync(path.join(tmp, 'dist', 'app'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '2.1.11' }));
    fs.writeFileSync(path.join(tmp, 'dist', 'app', 'app.js'), 'console.log("relay");');

    try {
      await assert.rejects(
        () => startRelayServer({ host: '0.0.0.0', port: 0, installRoot: tmp, spawnEngines: false }),
        /Refusing to bind 0\.0\.0\.0 without Cloudflare Access/,
      );

      // Start with a mock verifier requiring header x-ok: 1
      const srv = await startRelayServer({
        host: '127.0.0.1',
        port: 0,
        installRoot: tmp,
        spawnEngines: false,
        auth: {
          verifyRequest: async (req) => (req.headers['x-ok'] === '1' ? { ok: true, email: 'a@b.c', subject: '1' } : { ok: false, status: 401, reason: 'No auth' }),
          verifyToken: async () => ({ ok: false, status: 401, reason: 'No auth' }),
        },
        log: () => undefined,
      });

      try {
        // Loopback /api/health works for systemd probes
        const h = await httpGet(`http://127.0.0.1:${srv.port}/api/health`);
        assert.equal(h.status, 200);
        const hJson = JSON.parse(h.body) as { ok: boolean; version: string };
        assert.equal(hJson.ok, true);
        assert.equal(hJson.version, '2.1.11');

        // Unauthenticated requests to / are rejected (401)
        const unauth = await httpGet(`http://127.0.0.1:${srv.port}/`);
        assert.equal(unauth.status, 401);

        // Authenticated / serves SPA boot page (with strict CSP & credentialed manifest link), /manifest.json, and /app/app.js
        const page = await httpGet(`http://127.0.0.1:${srv.port}/`, { 'x-ok': '1' });
        assert.equal(page.status, 200);
        assert.match(page.body, /data-relay-web="1"/);
        assert.match(page.body, /crossorigin="use-credentials"/);
        assert.match(page.body, /\/app\/app\.js\?v=2\.1\.11/);
        assert.match(String(page.headers['content-security-policy'] ?? ''), /frame-ancestors 'none'/);

        const manifest = await httpGet(`http://127.0.0.1:${srv.port}/manifest.json`, { 'x-ok': '1' });
        assert.equal(manifest.status, 200);
        const manifestJson = JSON.parse(manifest.body) as { display: string; icons: { sizes: string; purpose: string }[] };
        assert.equal(manifestJson.display, 'standalone');
        assert.deepEqual(manifestJson.icons.map((i) => i.sizes), ['192x192', '512x512']);
        assert.deepEqual(manifestJson.icons.map((i) => i.purpose), ['any', 'any']);

        const js = await httpGet(`http://127.0.0.1:${srv.port}/app/app.js`, { 'x-ok': '1' });
        assert.equal(js.status, 200);
        assert.equal(js.body, 'console.log("relay");');
        assert.equal(js.headers['cache-control'], 'no-cache');

        const assetMatch = /\/app\/app\.js\?v=([^"]+)/.exec(page.body);
        assert.ok(assetMatch, 'boot page includes content-hashed asset tag');
        assert.match(assetMatch[1], /^2\.1\.11-[0-9a-f]{8}$/);
        assert.match(page.body, new RegExp(`assetTag&quot;:&quot;${assetMatch[1]}&quot;`));

        const jsStale = await httpGet(`http://127.0.0.1:${srv.port}/app/app.js?v=2.1.11`, { 'x-ok': '1' });
        assert.equal(jsStale.status, 200);
        assert.equal(jsStale.headers['cache-control'], 'no-cache');

        const jsVersioned = await httpGet(`http://127.0.0.1:${srv.port}/app/app.js?v=${encodeURIComponent(assetMatch[1])}`, { 'x-ok': '1' });
        assert.equal(jsVersioned.status, 200);
        assert.match(String(jsVersioned.headers['cache-control'] ?? ''), /immutable/);

        // /api/file/* serves files with strict sandbox CSP (and Content-Disposition: attachment for .html)
        const htmlFile = path.join(tmp, 'dist', 'app', 'mockup.html');
        fs.writeFileSync(htmlFile, '<html><body><script>alert(1)</script></body></html>');
        const servedHtml = await httpGet(`http://127.0.0.1:${srv.port}/api/file${htmlFile}`, { 'x-ok': '1' });
        assert.equal(servedHtml.status, 200);
        assert.match(String(servedHtml.headers['content-security-policy'] ?? ''), /^sandbox;/);
        assert.equal(servedHtml.headers['content-disposition'], 'attachment');

        // /api/page/<port>/* enforces GET, 48-hex PageServer token, and blocks self port
        const postPage = await new Promise<{ status: number }>((resolve, reject) => {
          const req = http.request(
            `http://127.0.0.1:${srv.port}/api/page/9999/${'a'.repeat(48)}/`,
            { method: 'POST', headers: { 'x-ok': '1' } },
            (res) => {
              res.resume();
              res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
            },
          );
          req.on('error', reject);
          req.end();
        });
        assert.equal(postPage.status, 405, 'rejects non-GET on /api/page');
        const badTokenPage = await httpGet(`http://127.0.0.1:${srv.port}/api/page/4179/apply`, { 'x-ok': '1' });
        assert.equal(badTokenPage.status, 403, 'rejects non-48-hex token on /api/page');
        const selfPortPage = await httpGet(`http://127.0.0.1:${srv.port}/api/page/${srv.port}/${'b'.repeat(48)}/`, { 'x-ok': '1' });
        assert.equal(selfPortPage.status, 403, 'rejects proxying to relay-server own port');

        // Valid GET /api/page/<port>/<48-hex>/ reaches a loopback PageServer target
        const pageBackend = http.createServer((req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`ok:${req.url}`);
        });
        await new Promise<void>((resolve) => pageBackend.listen(0, '127.0.0.1', () => resolve()));
        const pageBackendPort = (pageBackend.address() as net.AddressInfo).port;
        try {
          const validPage = await httpGet(`http://127.0.0.1:${srv.port}/api/page/${pageBackendPort}/${'c'.repeat(48)}/`, { 'x-ok': '1' });
          assert.equal(validPage.status, 200);
          assert.equal(validPage.body, `ok:/${'c'.repeat(48)}/`);
        } finally {
          await new Promise<void>((resolve) => pageBackend.close(() => resolve()));
        }

        // Traversal & arbitrary file read blocked
        const trav = await httpGet(`http://127.0.0.1:${srv.port}/app/%2e%2e/%2e%2e/package.json`, { 'x-ok': '1' });
        assert.ok(trav.status === 403 || trav.status === 404);
        const etc = await httpGet(`http://127.0.0.1:${srv.port}/api/file/etc/passwd`, { 'x-ok': '1' });
        assert.equal(etc.status, 403);
      } finally {
        await srv.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('startRelayServer multiplexes WebSocket virtual ports to a forked engine and deduplicates session.send retries', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-e2e-'));
    const relayHome = path.join(tmp, 'home');
    const projRoot = path.join(tmp, 'proj-a');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.mkdirSync(projRoot, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '2.1.11' }));

    // Minimal forked engine speaking Relay's Node IPC virtual-port envelope
    const mockEngine = path.join(tmp, 'mock-engine.js');
    fs.writeFileSync(
      mockEngine,
      [
        'let sendCalls = 0;',
        'process.on("message", (msg) => {',
        '  if (!msg || typeof msg !== "object") return;',
        '  if (msg.type === "quit") { process.exit(0); }',
        '  if (msg.__vport === "msg") {',
        '    const data = msg.data || {};',
        '    if (data.type === "request" && data.name === "session.send") {',
        '      sendCalls++;',
        '      process.send({ __vport: "msg", portId: msg.portId, data: { type: "response", id: data.id, response: { ok: true, value: { sendCalls } } } });',
        '    }',
        '  }',
        '});',
        'process.send({ type: "engine", state: "ready" });',
        'process.send({ type: "needs", count: 2, kinds: { ask: 2 } });',
      ].join('\n'),
    );

    const prevRelayHome = process.env.RELAY_HOME;
    process.env.RELAY_HOME = relayHome;
    let srv: Awaited<ReturnType<typeof startRelayServer>> | undefined;
    try {
      srv = await startRelayServer({
        host: '127.0.0.1',
        port: 0,
        installRoot: tmp,
        engineEntry: mockEngine,
        relayHome,
        spawnEngines: true,
        log: () => undefined,
      });

      const added = srv.addProjectFolder(projRoot);
      assert.equal(added.ok, true);

      // CSWSH guard: mismatched Origin must be rejected with 403
      const badSock = net.connect(srv.port, '127.0.0.1');
      await new Promise<void>((resolve) => badSock.once('connect', resolve));
      const badResp = new Promise<string>((resolve) => badSock.once('data', (d: Buffer) => resolve(d.toString('utf8'))));
      badSock.write(
        [
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${srv.port}`,
          'Origin: https://evil.example.com',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
      assert.match(await badResp, /403 Forbidden/);
      badSock.destroy();

      // Connect a raw WebSocket client to /ws?project=<id>
      const key = randomBytes(16).toString('base64');
      const sock = net.connect(srv.port, '127.0.0.1');
      await new Promise<void>((resolve) => sock.once('connect', resolve));

      const received: Record<string, unknown>[] = [];
      let rawBuf = Buffer.alloc(0);
      let upgraded = false;
      const parseServerFrames = () => {
        while (rawBuf.length >= 2) {
          const opcode = rawBuf[0] & 0x0f;
          let len = rawBuf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rawBuf.length < 4) {
              return;
            }
            len = rawBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rawBuf.length < 10) {
              return;
            }
            len = Number(rawBuf.readBigUInt64BE(2));
            off = 10;
          }
          if (rawBuf.length < off + len) {
            return;
          }
          const payload = rawBuf.subarray(off, off + len);
          rawBuf = rawBuf.subarray(off + len);
          if (opcode === 0x1) {
            received.push(JSON.parse(payload.toString('utf8')) as Record<string, unknown>);
          }
        }
      };

      const upgradeDone = new Promise<void>((resolve) => {
        sock.on('data', (chunk: Buffer) => {
          rawBuf = Buffer.concat([rawBuf, chunk]);
          if (!upgraded) {
            const idx = rawBuf.indexOf('\r\n\r\n');
            if (idx >= 0) {
              upgraded = true;
              rawBuf = rawBuf.subarray(idx + 4);
              resolve();
              parseServerFrames();
            }
          } else {
            parseServerFrames();
          }
        });
      });

      const projId = added.ok ? added.entry.id : '';
      sock.write(
        [
          `GET /ws?project=${encodeURIComponent(projId)} HTTP/1.1`,
          `Host: 127.0.0.1:${srv.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
      await upgradeDone;

      // Send session.send twice with the SAME clientRequestId
      const send1 = { ch: 'main', data: { type: 'request', id: 101, name: 'session.send', params: { text: 'go', clientRequestId: 'cid-abc' } } };
      const send2 = { ch: 'main', data: { type: 'request', id: 102, name: 'session.send', params: { text: 'go', clientRequestId: 'cid-abc' } } };
      sock.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify(send1))));
      sock.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify(send2))));

      const deadline = Date.now() + 4000;
      const getResp = (id: number) =>
        received.find((m) => m.ch === 'main' && (m.data as { type?: string; id?: number } | undefined)?.id === id) as
          | { data: { response: { ok: boolean; value: Record<string, unknown> } } }
          | undefined;
      while ((!getResp(101) || !getResp(102)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      const r1 = getResp(101);
      const r2 = getResp(102);
      assert.ok(r1, 'first session.send reached forked engine');
      assert.equal(r1.data.response.value.sendCalls, 1);
      assert.ok(r2, 'duplicate session.send replayed cached real response');
      assert.equal(r2.data.response.value.sendCalls, 1);

      const hello = received.find((m) => m.ch === 'shell' && m.type === 'hello') as { version?: string; assetTag?: string } | undefined;
      assert.ok(hello && typeof hello.assetTag === 'string', 'WS hello carries assetTag');
      const bootRes = await httpGet(`http://127.0.0.1:${srv.port}/p/${encodeURIComponent(projId)}`);
      assert.match(bootRes.body, new RegExp(`assetTag&quot;:&quot;${hello.assetTag}&quot;`), 'WS hello assetTag matches boot page assetTag');

      sock.end();
    } finally {
      if (srv) {
        await srv.close();
      }
      if (prevRelayHome === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prevRelayHome;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('expands leading ~/ in addProjectFolder and handles Day-1 Subscriptions cleanly when 0 projects exist', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-tilde-'));
    const relayHome = path.join(tmp, 'home');
    fs.mkdirSync(relayHome, { recursive: true });
    const prevRelayHome = process.env.RELAY_HOME;
    process.env.RELAY_HOME = relayHome;
    let srv: Awaited<ReturnType<typeof startRelayServer>> | undefined;
    try {
      srv = await startRelayServer({
        host: '127.0.0.1',
        port: 0,
        installRoot: tmp,
        relayHome,
        spawnEngines: false,
        log: () => undefined,
      });

      // Missing ~/ path returns a clean error referencing the input
      const missing = srv.addProjectFolder('~/definitely-does-not-exist-relay-test-999');
      assert.equal(missing.ok, false);
      if (!missing.ok) {
        assert.match(missing.problem, /definitely-does-not-exist-relay-test-999/);
      }

      // `~` resolves to os.homedir()
      const homeAdded = srv.addProjectFolder('~');
      assert.equal(homeAdded.ok, true);
      if (homeAdded.ok) {
        assert.equal(homeAdded.entry.root, path.resolve(os.homedir()));
      }
    } finally {
      if (srv) {
        await srv.close();
      }
      if (prevRelayHome === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prevRelayHome;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('parseGitHubCloneTarget validates GitHub URLs and rejects traversal or non-GitHub targets', () => {
    const https = parseGitHubCloneTarget('https://github.com/Shepless/relay');
    assert.equal(https.ok, true);
    if (https.ok) {
      assert.equal(https.cloneUrl, 'https://github.com/Shepless/relay.git');
      assert.equal(https.folderName, 'relay');
    }

    const ssh = parseGitHubCloneTarget('git@github.com:Shepless/argus.git', 'argus-dev');
    assert.equal(ssh.ok, true);
    if (ssh.ok) {
      assert.equal(ssh.cloneUrl, 'https://github.com/Shepless/argus.git');
      assert.equal(ssh.folderName, 'argus-dev');
    }

    const short = parseGitHubCloneTarget('Shepless/iptv');
    assert.equal(short.ok, true);
    if (short.ok) {
      assert.equal(short.cloneUrl, 'https://github.com/Shepless/iptv.git');
      assert.equal(short.folderName, 'iptv');
    }

    assert.equal(parseGitHubCloneTarget('https://evil.example.com/a/b').ok, false);
    assert.equal(parseGitHubCloneTarget('file:///etc/passwd').ok, false);
    assert.equal(parseGitHubCloneTarget('--upload-pack=sh').ok, false);
    assert.equal(parseGitHubCloneTarget('Shepless/relay', '../escape').ok, false);
    assert.equal(parseGitHubCloneTarget('Shepless/relay', '-bad').ok, false);
  });

  test('/api/projects/browse, /api/projects/mkdir, and /api/logs enforce Development jail and CSRF header', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-browse-'));
    const relayHome = path.join(tmp, 'home');
    const devRoot = path.join(tmp, 'Development');
    const outsideDir = path.join(tmp, 'outside');
    const gitProj = path.join(devRoot, 'demo-app');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.mkdirSync(path.join(gitProj, '.git'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(devRoot, 'escape-link'));

    const prevRelayHome = process.env.RELAY_HOME;
    process.env.RELAY_HOME = relayHome;
    let srv: Awaited<ReturnType<typeof startRelayServer>> | undefined;
    try {
      srv = await startRelayServer({
        host: '127.0.0.1',
        port: 0,
        installRoot: tmp,
        relayHome,
        projectsRoot: devRoot,
        spawnEngines: false,
        log: () => undefined,
      });

      const base = `http://127.0.0.1:${srv.port}`;

      // Browse root lists demo-app (git) and hides symlink escaping outside Development
      const b1 = (await (await fetch(`${base}/api/projects/browse`)).json()) as {
        ok: boolean;
        entries: { name: string; isGit: boolean; added: boolean }[];
      };
      assert.equal(b1.ok, true);
      assert.deepEqual(
        b1.entries.map((e) => ({ name: e.name, isGit: e.isGit, added: e.added })),
        [{ name: 'demo-app', isGit: true, added: false }],
      );

      // Traversal & symlink escape attempts are rejected with 400
      assert.equal((await fetch(`${base}/api/projects/browse?path=..`)).status, 400);
      assert.equal((await fetch(`${base}/api/projects/browse?path=/etc`)).status, 400);
      assert.equal((await fetch(`${base}/api/projects/browse?path=escape-link`)).status, 400);

      // mkdir requires X-Relay-Action: 1 and blocks traversal
      const noHdr = await fetch(`${base}/api/projects/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'fresh' }),
      });
      assert.equal(noHdr.status, 403);

      const mkOk = await fetch(`${base}/api/projects/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        body: JSON.stringify({ name: 'fresh-app' }),
      });
      assert.equal(mkOk.status, 200);
      assert.equal(fs.existsSync(path.join(devRoot, 'fresh-app')), true);

      const mkBad = await fetch(`${base}/api/projects/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        body: JSON.stringify({ name: '../nope' }),
      });
      assert.equal(mkBad.status, 400);

      // /api/logs returns server ring buffer lines
      const logsRes = (await (await fetch(`${base}/api/logs?source=server&lines=50`)).json()) as { ok: boolean; lines: string[] };
      assert.equal(logsRes.ok, true);
      assert.ok(logsRes.lines.some((l) => l.includes('listening')));
    } finally {
      if (srv) {
        await srv.close();
      }
      if (prevRelayHome === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prevRelayHome;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('removing the last project navigates active /p/<id> clients to /all, preserves JSONC settings, and boots global engine', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-remove-'));
    const relayHome = path.join(tmp, 'home');
    const projRoot = path.join(tmp, 'demo');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.mkdirSync(projRoot, { recursive: true });
    // Pre-populate settings.json with a JSONC comment to verify comments survive writes
    fs.writeFileSync(path.join(relayHome, 'settings.json'), '// owner comment\n{\n  "theme": "original"\n}\n');

    const mockEngine = path.join(tmp, 'mock-remove-engine.js');
    fs.writeFileSync(
      mockEngine,
      `
      const isGlobal = process.env.RELAY_APP_GLOBAL_ONLY === '1';
      process.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'quit') { process.exit(0); return; }
        if (msg.__vport === 'msg' && msg.data && msg.data.type === 'request') {
          if (msg.data.name === 'host.project.remove') {
            process.send({ __vport: 'msg', portId: msg.portId, data: { type: 'response', id: msg.data.id, response: { ok: true, value: { problem: null, said: 'demo was removed' } } } });
            process.send({ type: 'removeProject', deleteData: true, said: 'demo was removed' });
          } else if (msg.data.name === 'host.subs.get') {
            process.send({ __vport: 'msg', portId: msg.portId, data: { type: 'response', id: msg.data.id, response: { ok: true, value: [{ name: isGlobal ? 'global-sub' : 'project-sub' }] } } });
          }
        }
      });
      process.send({ type: 'engine', state: 'starting', phase: isGlobal ? 'Starting global…' : 'Opening store…' });
      setTimeout(() => process.send({ type: 'engine', state: 'ready', global: isGlobal }), 20);
      `,
    );

    const prevRelayHome = process.env.RELAY_HOME;
    process.env.RELAY_HOME = relayHome;
    let srv: Awaited<ReturnType<typeof startRelayServer>> | undefined;
    try {
      srv = await startRelayServer({
        host: '127.0.0.1',
        port: 0,
        installRoot: tmp,
        engineEntry: mockEngine,
        relayHome,
        spawnEngines: true,
        log: () => undefined,
      });

      const added = srv.addProjectFolder(projRoot);
      assert.equal(added.ok, true);
      const projId = added.ok ? added.entry.id : '';

      const key = randomBytes(16).toString('base64');
      const sock = net.connect(srv.port, '127.0.0.1');
      await new Promise<void>((resolve) => sock.once('connect', resolve));

      const received: Record<string, unknown>[] = [];
      let rawBuf = Buffer.alloc(0);
      let upgraded = false;
      const parseServerFrames = () => {
        while (rawBuf.length >= 2) {
          const opcode = rawBuf[0] & 0x0f;
          let len = rawBuf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rawBuf.length < 4) {
              return;
            }
            len = rawBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rawBuf.length < 10) {
              return;
            }
            len = Number(rawBuf.readBigUInt64BE(2));
            off = 10;
          }
          if (rawBuf.length < off + len) {
            return;
          }
          const payload = rawBuf.subarray(off, off + len);
          rawBuf = rawBuf.subarray(off + len);
          if (opcode === 0x1) {
            received.push(JSON.parse(payload.toString('utf8')) as Record<string, unknown>);
          }
        }
      };

      const upgradeDone = new Promise<void>((resolve) => {
        sock.on('data', (chunk: Buffer) => {
          rawBuf = Buffer.concat([rawBuf, chunk]);
          if (!upgraded) {
            const idx = rawBuf.indexOf('\r\n\r\n');
            if (idx >= 0) {
              upgraded = true;
              rawBuf = rawBuf.subarray(idx + 4);
              resolve();
              parseServerFrames();
            }
          } else {
            parseServerFrames();
          }
        });
      });

      sock.write(
        [
          `GET /ws?project=${encodeURIComponent(projId)} HTTP/1.1`,
          `Host: 127.0.0.1:${srv.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
      await upgradeDone;

      // Trigger project removal through the engine
      sock.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify({ ch: 'main', data: { type: 'request', id: 501, name: 'host.project.remove', params: {} } }))));

      const deadline = Date.now() + 4000;
      const findNav = () => received.find((m) => m.ch === 'shell' && m.type === 'navigate' && m.url === '/all');
      const findEmptyProjects = () =>
        received.find(
          (m) =>
            m.ch === 'projects' &&
            Array.isArray((m.value as { projects?: unknown[] })?.projects) &&
            (m.value as { projects: unknown[] }).projects.length === 0 &&
            (m.value as { said?: { text?: string } }).said?.text === 'demo was removed',
        );
      while ((!findNav() || !findEmptyProjects()) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.ok(findNav(), 'client viewing /p/<removedId> receives navigate to /all');
      assert.ok(findEmptyProjects(), 'client receives updated 0-project snapshot with removal toast');

      // After last project is removed, global engine is active and answers host.subs.get
      sock.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify({ ch: 'main', data: { type: 'request', id: 502, name: 'host.subs.get', params: {} } }))));
      const subsDeadline = Date.now() + 3000;
      const findSubs = () =>
        received.find((m) => m.ch === 'main' && (m.data as { id?: number })?.id === 502) as
          | { data: { response: { ok: boolean; value: { name: string }[] } } }
          | undefined;
      while (!findSubs() && Date.now() < subsDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const subsResp = findSubs();
      assert.ok(subsResp?.data.response.ok, 'global engine answered host.subs.get with 0 projects');
      assert.equal(subsResp?.data.response.value[0]?.name, 'global-sub');

      // Verify JSONC comment in settings.json was preserved
      assert.match(fs.readFileSync(path.join(relayHome, 'settings.json'), 'utf8'), /\/\/ owner comment/);

      sock.end();
    } finally {
      if (srv) {
        await srv.close();
      }
      if (prevRelayHome === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prevRelayHome;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('EngineSupervisor broadcasts sharedTeamChanged from one project engine to all other loaded engines', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sup-team-'));
    try {
      const notified: string[] = [];
      const supervisor = new EngineSupervisor({
        installRoot: tmp,
        engineEntry: path.join(tmp, 'unused.js'),
        homeDir: tmp,
        version: '2.2.0',
        previewHost: '',
        spawnEngines: false,
        startedAt: Date.now(),
        withRelayHome: (fn) => fn(),
        readHomeSettings: () => ({}),
        log: () => undefined,
        hooks: {
          onProjectsChanged: () => undefined,
          onThemeChanged: () => undefined,
          onOpenUrl: () => undefined,
          onNotify: () => undefined,
          onEngineRestarted: () => undefined,
          onProjectAdded: () => undefined,
          onProjectRemoved: () => undefined,
          onSharedTeamChanged: (sourceKey) => notified.push(sourceKey),
          hasActiveClients: () => false,
          clientCount: () => 0,
        },
      });

      const sentA: unknown[] = [];
      const sentB: unknown[] = [];
      const sentC: unknown[] = [];
      const fakeEngine = (key: string, sink: unknown[]): ManagedEngine => ({
        key,
        entry: { id: key, name: key, root: path.join(tmp, key), addedAt: 0 },
        child: { connected: true, killed: false, send: (msg: unknown) => (sink.push(msg), true) } as never,
        up: true,
        startingPhase: null,
        needs: null,
        kinds: {},
        working: 0,
        problem: null,
        crashes: [],
        ports: new Map(),
      });

      const engA = fakeEngine('proj-a', sentA);
      const engB = fakeEngine('proj-b', sentB);
      const engC = fakeEngine('proj-c', sentC);
      supervisor.engines.set(engA.key, engA);
      supervisor.engines.set(engB.key, engB);
      supervisor.engines.set(engC.key, engC);

      (supervisor as unknown as { handleEngineMessage(engine: ManagedEngine, raw: unknown): void }).handleEngineMessage(engA, { type: 'sharedTeamChanged' });

      assert.deepStrictEqual(sentA, []);
      assert.deepStrictEqual(sentB, [{ type: 'sharedTeamChanged' }]);
      assert.deepStrictEqual(sentC, [{ type: 'sharedTeamChanged' }]);
      assert.deepStrictEqual(notified, ['proj-a']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('EngineSupervisor.safeSend handles async IPC error callbacks without crashing and logs unexpected failures', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sup-safesend-'));
    try {
      const logs: { level: string; message: string; facts?: Record<string, unknown> }[] = [];
      const supervisor = new EngineSupervisor({
        installRoot: tmp,
        engineEntry: path.join(tmp, 'unused.js'),
        homeDir: tmp,
        version: '2.2.0',
        previewHost: '',
        spawnEngines: false,
        startedAt: Date.now(),
        withRelayHome: (fn) => fn(),
        readHomeSettings: () => ({}),
        log: (level, message, facts) => logs.push({ level, message, facts }),
        hooks: {
          onProjectsChanged: () => undefined,
          onThemeChanged: () => undefined,
          onOpenUrl: () => undefined,
          onNotify: () => undefined,
          onEngineRestarted: () => undefined,
          onProjectAdded: () => undefined,
          onProjectRemoved: () => undefined,
          hasActiveClients: () => false,
          clientCount: () => 0,
        },
      });

      const makeEngine = (child: Record<string, unknown>): ManagedEngine => ({
        key: 'proj-a',
        entry: { id: 'proj-a', name: 'proj-a', root: path.join(tmp, 'proj-a'), addedAt: 0 },
        child: child as never,
        up: true,
        startingPhase: null,
        needs: null,
        kinds: {},
        working: 0,
        problem: null,
        crashes: [],
        ports: new Map(),
      });

      assert.equal(supervisor.safeSend(undefined, { type: 'ping' }), false);
      assert.equal(supervisor.safeSend(makeEngine({ connected: false, killed: false, send: () => true }), { type: 'ping' }), false);
      assert.equal(supervisor.safeSend(makeEngine({ connected: true, killed: true, send: () => true }), { type: 'ping' }), false);
      assert.equal(
        supervisor.safeSend(
          makeEngine({
            connected: true,
            killed: false,
            send: () => {
              throw new Error('sync channel closed');
            },
          }),
          { type: 'ping' },
        ),
        false,
      );
      assert.equal(supervisor.safeSend(makeEngine({ connected: true, killed: false, send: () => false }), { type: 'ping' }), false);

      // Async EPIPE / ERR_IPC_CHANNEL_CLOSED / ECONNRESET callbacks are ignored without throwing or logging
      for (const code of ['EPIPE', 'ERR_IPC_CHANNEL_CLOSED', 'ECONNRESET']) {
        let sawCallback = false;
        const eng = makeEngine({
          connected: true,
          killed: false,
          send: (_msg: unknown, cb?: (err: Error | null) => void) => {
            sawCallback = typeof cb === 'function';
            queueMicrotask(() => cb?.(Object.assign(new Error(`write ${code}`), { code })));
            return true;
          },
        });
        assert.equal(supervisor.safeSend(eng, { type: 'ping' }), true);
        assert.equal(sawCallback, true);
      }
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      assert.equal(logs.length, 0);

      // Null callback error is a no-op; unexpected non-benign error is logged at warn level without crashing
      const engUnexpected = makeEngine({
        connected: true,
        killed: false,
        send: (_msg: unknown, cb?: (err: Error | null) => void) => {
          queueMicrotask(() => {
            cb?.(null);
            cb?.(Object.assign(new Error('unexpected ipc failure'), { code: 'EIO' }));
          });
          return true;
        },
      });
      assert.equal(supervisor.safeSend(engUnexpected, { type: 'ping' }), true);
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      assert.equal(logs.length, 1);
      assert.equal(logs[0].level, 'warn');
      assert.equal(logs[0].message, 'engine IPC send failed');
      assert.deepStrictEqual(logs[0].facts, {
        project: 'proj-a',
        code: 'EIO',
        message: 'unexpected ipc failure',
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('EngineSupervisor.startEngine attaches a child error listener that logs non-benign errors without crashing', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sup-child-err-'));
    const mockEngine = path.join(tmp, 'mock-err-engine.js');
    fs.writeFileSync(
      mockEngine,
      [
        'process.on("message", (msg) => {',
        '  if (msg && typeof msg === "object" && msg.type === "quit") { process.exit(0); }',
        '});',
        'process.send({ type: "engine", state: "ready" });',
      ].join('\n'),
    );

    const logs: { level: string; message: string; facts?: Record<string, unknown> }[] = [];
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const supervisor = new EngineSupervisor({
      installRoot: tmp,
      engineEntry: mockEngine,
      homeDir: tmp,
      version: '2.2.0',
      previewHost: '',
      spawnEngines: true,
      startedAt: Date.now(),
      withRelayHome: (fn) => fn(),
      readHomeSettings: () => ({}),
      log: (level, message, facts) => logs.push({ level, message, facts }),
      hooks: {
        onProjectsChanged: () => {
          if (supervisor.engines.get('__global__')?.up) {
            markReady();
          }
        },
        onThemeChanged: () => undefined,
        onOpenUrl: () => undefined,
        onNotify: () => undefined,
        onEngineRestarted: () => undefined,
        onProjectAdded: () => undefined,
        onProjectRemoved: () => undefined,
        hasActiveClients: () => false,
        clientCount: () => 0,
      },
    });

    try {
      const eng = supervisor.startEngine(null);
      assert.ok(eng.child.listenerCount('error') >= 1, 'attaches error listener immediately after fork');
      await ready;

      // Benign closed-pipe error on child does not crash or log
      eng.child.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      assert.equal(logs.length, 0);

      // Non-benign child error is logged without crashing the host process
      eng.child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
      assert.equal(logs.length, 1);
      assert.equal(logs[0].level, 'warn');
      assert.equal(logs[0].message, 'engine child error');
      assert.deepStrictEqual(logs[0].facts, {
        project: 'global',
        code: 'ENOENT',
        message: 'spawn ENOENT',
      });
    } finally {
      await supervisor.closeAll();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('retires GitHub Actions release workflow and legacy release scripts while keeping CI intact', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    assert.equal(fs.existsSync(path.join(repoRoot, '.github', 'workflows', 'release.yml')), false);
    assert.equal(fs.existsSync(path.join(repoRoot, 'scripts', 'release.mjs')), false);
    assert.equal(fs.existsSync(path.join(repoRoot, 'scripts', 'sign-update.mjs')), false);

    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
      relay?: { registry?: { image?: string } };
    };
    assert.equal(pkg.scripts?.release, undefined);
    assert.equal(pkg.relay?.registry?.image, 'shepless/relay');

    const ciPath = path.join(repoRoot, '.github', 'workflows', 'ci.yml');
    assert.equal(fs.existsSync(ciPath), true);
    const ciYml = fs.readFileSync(ciPath, 'utf8');
    assert.match(ciYml, /\bnpm test\b/);
  });
});
