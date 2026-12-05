import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EngineSupervisor, type ManagedEngine } from '../server/engineSupervisor';

suite('Phase 1 — Headless relay-server, Node IPC transport, WebSocket, Cloudflare Access & Preview Proxy', function () {
  this.timeout(20000);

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
});
