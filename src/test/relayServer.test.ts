import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { startRelayServer } from '../server/server';
import { encodeClientFrame, httpGet } from './relayServerFixture';

suite('Phase 1 — Headless relay-server, Node IPC transport, WebSocket, Cloudflare Access & Preview Proxy', function () {
  this.timeout(20000);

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
