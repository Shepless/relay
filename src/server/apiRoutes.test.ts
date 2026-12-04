import * as assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { DEFAULT_NOTIFICATION_PREFS } from '../shared/notifications';
import { handleApiRoute, type ApiRoutesContext } from './apiRoutes';
import { startRelayServer } from './server';
import { createWebPushManager, type WebPushManager } from './webPush';

interface CapturedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function makeRes(captured: CapturedResponse): http.ServerResponse {
  const res = new Writable({
    write(chunk, _encoding, callback) {
      captured.body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      callback();
    },
  });
  return Object.assign(res, {
    headersSent: false,
    writeHead(status: number, headers?: Record<string, string>) {
      captured.status = status;
      captured.headers = headers ?? {};
      (res as unknown as { headersSent: boolean }).headersSent = true;
      return res;
    },
  }) as unknown as http.ServerResponse;
}

function makeReq(pathname: string, method = 'POST', headers: Record<string, string> = {}): { req: http.IncomingMessage; url: URL } {
  return {
    req: { method, headers } as http.IncomingMessage,
    url: new URL(pathname, 'http://127.0.0.1:4170'),
  };
}

function makeApiCtx(homeDir: string, webPush: WebPushManager): ApiRoutesContext {
  return {
    homeDir,
    projectsRoot: () => homeDir,
    listProjects: () => [],
    projectHome: (id) => path.join(homeDir, id),
    projectIdFor: () => 'proj-1',
    health: () => ({ ok: true }),
    serverStatus: async () => ({}),
    serverOps: async () => ({}),
    triggerUpdaterApply: async () => ({ ok: true, status: 200, message: '' }),
    triggerUpdaterRestart: async () => ({ ok: true, status: 200, message: '' }),
    triggerUpdaterBackup: async () => ({ ok: true, status: 200, message: '' }),
    pruneDockerBuildCache: async () => ({ ok: true, message: '' }),
    stopProjectEngine: async () => false,
    restartProjectEngine: async () => ({ ok: true, message: '' }),
    previewStatus: () => ({ previewHost: null, activeProjectId: null, projects: [] }),
    selectActivePreview: () => ({ ok: true, activeProjectId: null, message: '' }),
    isUpdateInProgress: () => false,
    setUpdateInProgress: () => undefined,
    addProjectFolder: () => ({ ok: false, problem: 'none' }),
    listProjectStoreBackups: () => [],
    restoreProjectStoreBackup: async () => ({ ok: true, message: '' }),
    getServerLogs: () => [],
    uploads: {} as never,
    webPush,
    log: () => undefined,
  };
}

function encodeClientFrame(payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  const header = len < 126 ? Buffer.from([0x81, 0x80 | len]) : Buffer.from([0x81, 0x80 | 126, (len >> 8) & 0xff, len & 0xff]);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

/** A relay-server with no engines over `relayHome`, and a way to ask it a `ch: 'main'` request over its WebSocket. */
async function noEngineServer(tmpDir: string, relayHome: string) {
  const srv = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    installRoot: tmpDir,
    relayHome,
    spawnEngines: false,
    log: () => undefined,
  });
  const sock = net.connect(srv.port, '127.0.0.1');
  await new Promise<void>((resolve) => sock.once('connect', resolve));
  let rawBuf = Buffer.alloc(0);
  let upgraded = false;
  const received: Record<string, unknown>[] = [];
  const parseFrames = () => {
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
          parseFrames();
        }
      } else {
        parseFrames();
      }
    });
  });
  sock.write(
    [
      'GET /ws HTTP/1.1',
      `Host: 127.0.0.1:${srv.port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n'),
  );
  await upgradeDone;

  const ask = async (id: number, name: string, params: Record<string, unknown> = {}) => {
    sock.write(encodeClientFrame(Buffer.from(JSON.stringify({ ch: 'main', data: { type: 'request', id, name, params } }))));
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const hit = received.find((m) => m.ch === 'main' && (m.data as { id?: number })?.id === id) as
        | { data: { response: { ok: boolean; value?: Record<string, unknown> } } }
        | undefined;
      if (hit) {
        return hit.data.response;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`Timed out waiting for response to ${name}`);
  };
  return { ask, close: async () => (sock.end(), await srv.close()) };
}

suite('Server API routes: POST /api/push/test & fallback app prefs', () => {
  let tmpDir: string;

  setup(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-api-routes-'));
  });

  teardown(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('POST /api/push/test requires X-Relay-Action: 1 and handles 0 subscriptions, delivery, 410 pruning, and failure', async () => {
    let fetchStatus = 201;
    let fetchCalls = 0;
    const webPush = createWebPushManager(tmpDir, {
      fetchImpl: (async () => {
        fetchCalls++;
        return new Response(null, { status: fetchStatus });
      }) as typeof fetch,
    });
    const ctx = makeApiCtx(tmpDir, webPush);

    // 1. Missing X-Relay-Action -> 403
    {
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq('/api/push/test', 'POST');
      assert.equal(await handleApiRoute(req, makeRes(captured), url, ctx), true);
      assert.equal(captured.status, 403);
      assert.equal(JSON.parse(captured.body).ok, false);
    }

    // 2. Zero subscriptions -> 200 { ok: false, sent: 0 } with plain-English message
    {
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq('/api/push/test', 'POST', { 'x-relay-action': '1' });
      assert.equal(await handleApiRoute(req, makeRes(captured), url, ctx), true);
      assert.equal(captured.status, 200);
      const parsed = JSON.parse(captured.body) as { ok: boolean; sent: number; message: string };
      assert.equal(parsed.ok, false);
      assert.equal(parsed.sent, 0);
      assert.match(parsed.message, /No devices are subscribed/);
      assert.equal(fetchCalls, 0);
    }

    // Subscribe one valid device
    const ecdh = createECDH('prime256v1');
    const p256dh = ecdh.generateKeys().toString('base64url');
    const auth = randomBytes(16).toString('base64url');
    assert.equal(webPush.subscribe({ endpoint: 'https://push.example.com/device-1', keys: { p256dh, auth } }).ok, true);

    // 3. Successful delivery -> 200 { ok: true, sent: 1 }
    {
      fetchStatus = 201;
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq('/api/push/test', 'POST', { 'x-relay-action': '1' });
      assert.equal(await handleApiRoute(req, makeRes(captured), url, ctx), true);
      assert.equal(captured.status, 200);
      const parsed = JSON.parse(captured.body) as { ok: boolean; sent: number; removed: number; failed: number; message: string };
      assert.deepEqual({ ok: parsed.ok, sent: parsed.sent, removed: parsed.removed, failed: parsed.failed }, { ok: true, sent: 1, removed: 0, failed: 0 });
      assert.match(parsed.message, /1 device/);
      assert.equal(fetchCalls, 1);
    }

    // 4. Upstream failure (500) -> 200 { ok: false, failed: 1 }, subscription kept
    {
      fetchStatus = 500;
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq('/api/push/test', 'POST', { 'x-relay-action': '1' });
      assert.equal(await handleApiRoute(req, makeRes(captured), url, ctx), true);
      assert.equal(captured.status, 200);
      const parsed = JSON.parse(captured.body) as { ok: boolean; sent: number; removed: number; failed: number };
      assert.deepEqual(
        { ok: parsed.ok, sent: parsed.sent, removed: parsed.removed, failed: parsed.failed },
        { ok: false, sent: 0, removed: 0, failed: 1 },
      );
      assert.equal(webPush.list().length, 1);
    }

    // 5. Expired 410 subscription -> 200 { ok: false, removed: 1 }, pruned from store
    {
      fetchStatus = 410;
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq('/api/push/test', 'POST', { 'x-relay-action': '1' });
      assert.equal(await handleApiRoute(req, makeRes(captured), url, ctx), true);
      assert.equal(captured.status, 200);
      const parsed = JSON.parse(captured.body) as { ok: boolean; sent: number; removed: number; failed: number; message: string };
      assert.deepEqual(
        { ok: parsed.ok, sent: parsed.sent, removed: parsed.removed, failed: parsed.failed },
        { ok: false, sent: 0, removed: 1, failed: 0 },
      );
      assert.match(parsed.message, /expired/i);
      assert.equal(webPush.list().length, 0);
    }
  });

  test('no-engine host.app.get / host.app.set reads and persists partial notifyEvents in settings.json', async () => {
    const relayHome = path.join(tmpDir, 'home');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(path.join(relayHome, 'settings.json'), '// keep comment\n{\n  "notifyEvents": { "questions": false }\n}\n');
    const { ask, close } = await noEngineServer(tmpDir, relayHome);
    try {
      const initial = await ask(1, 'host.app.get');
      assert.equal(initial.ok, true);
      assert.deepEqual(initial.value, {
        startAtLogin: true,
        notify: true,
        notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS, questions: false },
      });

      const saved = await ask(2, 'host.app.set', { notifyEvents: { sliceCompleted: true } });
      assert.deepEqual(saved, { ok: true, value: { problem: null } });

      const after = await ask(3, 'host.app.get');
      assert.deepEqual(after.value, {
        startAtLogin: true,
        notify: true,
        notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS, questions: false, sliceCompleted: true },
      });
      assert.match(fs.readFileSync(path.join(relayHome, 'settings.json'), 'utf8'), /\/\/ keep comment/);
    } finally {
      await close();
    }
  });

  test('no-engine host.tiers.get / host.tiers.set read and write the global modelTiers settings, refusing bad input whole', async () => {
    const relayHome = path.join(tmpDir, 'home-tiers');
    fs.mkdirSync(relayHome, { recursive: true });
    const file = path.join(relayHome, 'settings.json');
    fs.writeFileSync(file, '// keep comment\n{\n  "modelTiers.deepEffort": "medium"\n}\n');
    const { ask, close } = await noEngineServer(tmpDir, relayHome);
    try {
      assert.deepEqual((await ask(1, 'host.tiers.get')).value, { fast: ['Claude Code/haiku', 'Antigravity/gemini-4-hydrogen'], standard: ['Claude Code/opus', 'Antigravity/gemini-4-argon'], deep: ['Claude Code/fable', 'Antigravity/gemini-4-carbon'], effort: { fast: 'low', standard: 'medium', deep: 'medium' } });

      const saved = await ask(2, 'host.tiers.set', { fast: ['Antigravity/gemini-4-hydrogen', 'Claude Code/haiku'], effort: { fast: 'high' } });
      assert.deepEqual(saved, { ok: true, value: { problem: null } });
      assert.deepEqual((await ask(3, 'host.tiers.get')).value, { fast: ['Antigravity/gemini-4-hydrogen', 'Claude Code/haiku'], standard: ['Claude Code/opus', 'Antigravity/gemini-4-argon'], deep: ['Claude Code/fable', 'Antigravity/gemini-4-carbon'], effort: { fast: 'high', standard: 'medium', deep: 'medium' } });
      const written = fs.readFileSync(file, 'utf8');
      assert.match(written, /\/\/ keep comment/);
      assert.match(written, /"modelTiers\.fast": "Antigravity\/gemini-4-hydrogen, Claude Code\/haiku"/);

      // (a malformed entry, an AI tool not set up, a model that is not a model's name, or an unknown effort: a problem, and nothing written, as Lead's `fallbacksProblem` says)
      for (const [id, change] of [[4, { deep: ['opus'] }], [5, { deep: ['Nope/model'] }], [6, { standard: ['Claude Code/sonnet'], effort: { deep: 'max' } }], [9, { deep: ['Claude Code/'] }], [10, { deep: ['Claude Code/bad model!'] }]] as const) {
        const refused = await ask(id, 'host.tiers.set', change as unknown as Record<string, unknown>);
        assert.equal(refused.ok, true);
        assert.match(String(refused.value?.problem), /\S/);
        assert.equal(fs.readFileSync(file, 'utf8'), written);
      }

      assert.deepEqual(await ask(7, 'host.tiers.set', { fast: [] }), { ok: true, value: { problem: null } });
      assert.deepEqual(((await ask(8, 'host.tiers.get')).value as { fast: string[] }).fast, []);
    } finally {
      await close();
    }
  });
});
