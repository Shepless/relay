import * as assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_NOTIFICATION_PREFS, type NotificationEvent } from '../shared/notifications';
import { EngineSupervisor, type ManagedEngine } from './engineSupervisor';
import { startRelayServer, type RelayServer } from './server';
import { createWebPushManager } from './webPush';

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

async function connectWs(port: number): Promise<{
  messages: Record<string, unknown>[];
  send(msg: unknown): void;
  close(): void;
}> {
  const sock = net.connect(port, '127.0.0.1');
  await new Promise<void>((resolve) => sock.once('connect', resolve));
  let rawBuf = Buffer.alloc(0);
  let upgraded = false;
  const messages: Record<string, unknown>[] = [];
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
        messages.push(JSON.parse(payload.toString('utf8')) as Record<string, unknown>);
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
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n'),
  );
  await upgradeDone;
  return {
    messages,
    send: (msg: unknown) => sock.write(encodeClientFrame(Buffer.from(JSON.stringify(msg)))),
    close: () => sock.end(),
  };
}

async function waitFor(fn: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail('Timed out waiting for condition');
}

function subscribeDevice(relayHome: string, endpoint = 'https://push.example.com/device-1'): void {
  const mgr = createWebPushManager(relayHome);
  const ecdh = createECDH('prime256v1');
  const p256dh = ecdh.generateKeys().toString('base64url');
  const auth = randomBytes(16).toString('base64url');
  const res = mgr.subscribe({ endpoint, keys: { p256dh, auth } });
  assert.equal(res.ok, true);
}

suite('Server notifications: EngineSupervisor routing, updater deduplication, and uniform filtering', () => {
  let tmpDir: string;

  setup(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-server-notify-'));
  });

  teardown(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('EngineSupervisor preserves NotificationEvent and maps open targets to canonical /p/:projectId/... URLs', () => {
    const received: { title: string; body: string; tag: string; url: string; event?: NotificationEvent }[] = [];
    const supervisor = new EngineSupervisor({
      installRoot: tmpDir,
      engineEntry: path.join(tmpDir, 'unused.js'),
      homeDir: tmpDir,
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
        onNotify: (payload) => received.push(payload),
        onEngineRestarted: () => undefined,
        onProjectAdded: () => undefined,
        onProjectRemoved: () => undefined,
        hasActiveClients: () => false,
        clientCount: () => 0,
      },
    });

    const projectEngine: ManagedEngine = {
      key: 'proj-1',
      entry: { id: 'proj-1', name: 'Argus', root: path.join(tmpDir, 'argus'), addedAt: 0 },
      child: { connected: true, killed: false } as never,
      up: true,
      startingPhase: null,
      needs: null,
      kinds: {},
      working: 0,
      problem: null,
      crashes: [],
      ports: new Map(),
    };
    const globalEngine: ManagedEngine = {
      ...projectEngine,
      key: '__global__',
      entry: null,
    };

    const handle = (supervisor as unknown as { handleEngineMessage(engine: ManagedEngine, raw: unknown): void }).handleEngineMessage.bind(supervisor);

    handle(projectEngine, {
      type: 'notify',
      title: 'Relay · Argus',
      body: 'Lead asks: Ship it?',
      event: 'questions',
      key: 'need:c1:q1',
      open: { kind: 'chat', sessionId: 'chat/1' },
    });
    handle(projectEngine, {
      type: 'notify',
      title: 'Relay · Argus',
      body: 'Slice completed: Alerts',
      event: 'sliceCompleted',
      key: 'done:.relay/milestones/M6/02.md',
      open: { kind: 'slice', specPath: '.relay/milestones/M6/02.md' },
    });
    handle(projectEngine, {
      type: 'notify',
      title: 'Relay · Argus',
      body: 'App preview failed',
      event: 'previewFailed',
      key: 'preview:failed:1',
      open: { kind: 'preview' },
    });
    handle(projectEngine, {
      type: 'notify',
      title: 'Relay · Argus',
      body: 'M6 was released',
      event: 'milestoneReleased',
      key: 'released:M6',
      open: { kind: 'milestone', milestoneId: 'M6' },
    });
    handle(projectEngine, {
      type: 'notify',
      title: 'Relay · Argus',
      body: 'Lead finished replying.',
      event: 'leadReplied',
      key: 'lead:own:1',
      open: { kind: 'home' },
    });
    handle(globalEngine, {
      type: 'notify',
      title: 'Relay',
      body: 'Global notice',
      event: 'failures',
      open: { kind: 'home' },
    });

    assert.deepStrictEqual(received, [
      {
        title: 'Relay · Argus',
        body: 'Lead asks: Ship it?',
        tag: 'relay:proj-1:need:c1:q1',
        url: '/p/proj-1/chats/chat%2F1',
        event: 'questions',
      },
      {
        title: 'Relay · Argus',
        body: 'Slice completed: Alerts',
        tag: 'relay:proj-1:done:.relay/milestones/M6/02.md',
        url: '/p/proj-1/roadmap?slice=.relay%2Fmilestones%2FM6%2F02.md&tab=overview',
        event: 'sliceCompleted',
      },
      {
        title: 'Relay · Argus',
        body: 'App preview failed',
        tag: 'relay:proj-1:preview:failed:1',
        url: '/p/proj-1/preview',
        event: 'previewFailed',
      },
      {
        title: 'Relay · Argus',
        body: 'M6 was released',
        tag: 'relay:proj-1:released:M6',
        url: '/p/proj-1/roadmap?milestone=M6',
        event: 'milestoneReleased',
      },
      {
        title: 'Relay · Argus',
        body: 'Lead finished replying.',
        tag: 'relay:proj-1:lead:own:1',
        url: '/p/proj-1',
        event: 'leadReplied',
      },
      {
        title: 'Relay',
        body: 'Global notice',
        tag: 'relay:__global__',
        url: '/',
        event: 'failures',
      },
    ]);
  });

  test('server watches app-updater status, dedupes updateAvailable by latestDigest, and filters Web Push & WS alerts via shouldNotify', async () => {
    const relayHome = path.join(tmpDir, 'home');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(
      path.join(relayHome, 'settings.json'),
      JSON.stringify({ notify: true, notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS, updateAvailable: true } }),
    );
    subscribeDevice(relayHome);

    let updaterStatus: Record<string, unknown> = {
      ok: true,
      updateAvailable: false,
      latestDigest: 'sha256:111',
      latestTag: 'v2.4.1',
      busy: false,
    };
    const pushRequests: string[] = [];

    const srv = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot: tmpDir,
      relayHome,
      updaterUrl: 'http://127.0.0.1:4179',
      updaterPollMs: 25,
      spawnEngines: false,
      fetchImpl: (async (url: string | URL) => {
        const s = String(url);
        if (s.endsWith('/status')) {
          return new Response(JSON.stringify(updaterStatus), { status: 200 });
        }
        if (s.startsWith('https://push.example.com/')) {
          pushRequests.push(s);
          return new Response(null, { status: 201 });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch,
      log: () => undefined,
    });
    const ws = await connectWs(srv.port);

    try {
      const shellNotifies = () =>
        ws.messages.filter((m) => m.ch === 'shell' && m.type === 'notify') as {
          ch: string;
          type: string;
          title: string;
          body: string;
          url: string;
          tag: string;
          event: NotificationEvent;
        }[];

      // Initially updateAvailable: false -> 0 alerts
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(pushRequests.length, 0);
      assert.equal(shellNotifies().length, 0);

      // New digest becomes available -> 1 Web Push + 1 WS shell notify pointing to /settings/server
      updaterStatus = { ok: true, updateAvailable: true, latestDigest: 'sha256:222', latestTag: 'v2.5.0', busy: false };
      await waitFor(() => pushRequests.length === 1 && shellNotifies().length === 1);
      assert.deepStrictEqual(
        {
          title: shellNotifies()[0].title,
          url: shellNotifies()[0].url,
          event: shellNotifies()[0].event,
          tag: shellNotifies()[0].tag,
        },
        {
          title: 'Relay · Update available',
          url: '/settings/server',
          event: 'updateAvailable',
          tag: 'relay:update:sha256:222',
        },
      );
      assert.match(shellNotifies()[0].body, /v2\.5\.0/);

      // Repeated polls with the same latestDigest must not re-notify
      await new Promise((r) => setTimeout(r, 70));
      await new Promise<void>((resolve, reject) => {
        http.get(`http://127.0.0.1:${srv.port}/api/server/status`, (res) => {
          res.resume();
          res.on('end', resolve);
        }).on('error', reject);
      });
      assert.equal(pushRequests.length, 1);
      assert.equal(shellNotifies().length, 1);

      // Disabling updateAvailable suppresses a newer digest across both Web Push & WS
      fs.writeFileSync(
        path.join(relayHome, 'settings.json'),
        JSON.stringify({ notify: true, notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS, updateAvailable: false } }),
      );
      updaterStatus = { ok: true, updateAvailable: true, latestDigest: 'sha256:333', latestTag: 'v2.5.1', busy: false };
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(pushRequests.length, 1);
      assert.equal(shellNotifies().length, 1);

      // Master switch off suppresses even when updateAvailable is true
      fs.writeFileSync(
        path.join(relayHome, 'settings.json'),
        JSON.stringify({ notify: false, notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS, updateAvailable: true } }),
      );
      updaterStatus = { ok: true, updateAvailable: true, latestDigest: 'sha256:444', latestTag: 'v2.5.2', busy: false };
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(pushRequests.length, 1);
      assert.equal(shellNotifies().length, 1);

      // Re-enabling master + updateAvailable allows the next new digest through
      fs.writeFileSync(
        path.join(relayHome, 'settings.json'),
        JSON.stringify({ notify: true, notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS, updateAvailable: true } }),
      );
      updaterStatus = { ok: true, updateAvailable: true, latestDigest: 'sha256:555', latestTag: 'v2.5.3', busy: false };
      await waitFor(() => pushRequests.length === 2 && shellNotifies().length === 2);
      assert.equal(shellNotifies()[1].url, '/settings/server');
      assert.match(shellNotifies()[1].body, /v2\.5\.3/);
    } finally {
      ws.close();
      await srv.close();
    }

    // Restarting the server with the same relayHome and same pending digest sha256:555 must not re-notify
    const srvRestarted = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot: tmpDir,
      relayHome,
      updaterUrl: 'http://127.0.0.1:4179',
      updaterPollMs: 25,
      spawnEngines: false,
      fetchImpl: (async (url: string | URL) => {
        const s = String(url);
        if (s.endsWith('/status')) {
          return new Response(JSON.stringify(updaterStatus), { status: 200 });
        }
        if (s.startsWith('https://push.example.com/')) {
          pushRequests.push(s);
          return new Response(null, { status: 201 });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch,
      log: () => undefined,
    });
    const wsRestarted = await connectWs(srvRestarted.port);
    try {
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(pushRequests.length, 2, 'persisted digest must suppress duplicate alert across restart');
      assert.equal(
        wsRestarted.messages.filter((m) => m.ch === 'shell' && m.type === 'notify').length,
        0,
      );

      // A newer digest after restart notifies once
      updaterStatus = { ok: true, updateAvailable: true, latestDigest: 'sha256:666', latestTag: 'v2.5.4', busy: false };
      await waitFor(() => pushRequests.length === 3 && wsRestarted.messages.some((m) => m.ch === 'shell' && m.type === 'notify'));
    } finally {
      wsRestarted.close();
      await srvRestarted.close();
    }
  });

  test('master switch and single-category toggles filter engine notifications identically across Web Push and WS clients', async () => {
    const relayHome = path.join(tmpDir, 'home');
    const projRoot = path.join(tmpDir, 'demo-proj');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.mkdirSync(projRoot, { recursive: true });
    fs.writeFileSync(
      path.join(relayHome, 'settings.json'),
      JSON.stringify({
        notify: true,
        notifyEvents: {
          ...DEFAULT_NOTIFICATION_PREFS,
          questions: true,
          failures: false,
          sliceCompleted: true,
        },
      }),
    );
    subscribeDevice(relayHome);

    // Fake engine emits notifications covering enabled, disabled, and master-muted states
    const fakeEnginePath = path.join(tmpDir, 'fake-engine.cjs');
    fs.writeFileSync(
      fakeEnginePath,
      `
      process.send({ type: 'engine', state: 'ready' });
      const emit = (msg) => process.send({ type: 'notify', ...msg });
      setTimeout(() => {
        emit({ title: 'Relay · demo', body: 'Question 1', event: 'questions', key: 'q1', open: { kind: 'chat', sessionId: 's-1' } });
        emit({ title: 'Relay · demo', body: 'Failure suppressed', event: 'failures', key: 'f1', open: { kind: 'slice', specPath: '.relay/m1/01.md' } });
        emit({ title: 'Relay · demo', body: 'Slice done 1', event: 'sliceCompleted', key: 'd1', open: { kind: 'slice', specPath: '.relay/m1/02.md' } });
      }, 40);
      process.on('message', (m) => {
        if (m && m.type === 'quit') process.exit(0);
      });
      `,
    );

    const pushCalls: string[] = [];
    const srv: RelayServer = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot: tmpDir,
      engineEntry: fakeEnginePath,
      relayHome,
      spawnEngines: true,
      fetchImpl: (async (url: string | URL) => {
        pushCalls.push(String(url));
        return new Response(null, { status: 201 });
      }) as typeof fetch,
      log: () => undefined,
    });
    const added = srv.addProjectFolder(projRoot);
    assert.equal(added.ok, true);
    const projectId = added.ok ? added.entry.id : '';
    const ws = await connectWs(srv.port);

    try {
      const shellNotifies = () =>
        ws.messages.filter((m) => m.ch === 'shell' && m.type === 'notify') as {
          event: NotificationEvent;
          url: string;
          body: string;
        }[];

      await waitFor(() => shellNotifies().length === 2 && pushCalls.length === 2);
      // Give any stray disallowed notification a moment to fail if not filtered
      await new Promise((r) => setTimeout(r, 50));

      assert.equal(pushCalls.length, 2);
      assert.deepStrictEqual(
        shellNotifies().map((n) => ({ event: n.event, url: n.url, body: n.body })),
        [
          { event: 'questions', url: `/p/${encodeURIComponent(projectId)}/chats/s-1`, body: 'Question 1' },
          {
            event: 'sliceCompleted',
            url: `/p/${encodeURIComponent(projectId)}/roadmap?slice=.relay%2Fm1%2F02.md&tab=overview`,
            body: 'Slice done 1',
          },
        ],
      );
    } finally {
      ws.close();
      await srv.close();
    }

    // Master switch off (notify: false) suppresses ALL engine notifications even when individual categories are enabled
    fs.writeFileSync(
      path.join(relayHome, 'settings.json'),
      JSON.stringify({
        notify: false,
        notifyEvents: {
          ...DEFAULT_NOTIFICATION_PREFS,
          questions: true,
          failures: true,
          sliceCompleted: true,
        },
      }),
    );
    const pushMuted: string[] = [];
    const srvMuted: RelayServer = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      installRoot: tmpDir,
      engineEntry: fakeEnginePath,
      relayHome,
      spawnEngines: true,
      fetchImpl: (async (url: string | URL) => {
        pushMuted.push(String(url));
        return new Response(null, { status: 201 });
      }) as typeof fetch,
      log: () => undefined,
    });
    const wsMuted = await connectWs(srvMuted.port);
    try {
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(pushMuted.length, 0);
      assert.equal(
        wsMuted.messages.filter((m) => m.ch === 'shell' && m.type === 'notify').length,
        0,
      );
    } finally {
      wsMuted.close();
      await srvMuted.close();
    }
  });
});
