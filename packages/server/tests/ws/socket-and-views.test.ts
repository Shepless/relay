import { createServer, IncomingMessage, request, type Server } from 'node:http';
import { connect, Socket, type AddressInfo } from 'node:net';
import { Duplex } from 'node:stream';
import { afterEach, expect, test, vi, describe } from 'vitest';
import type { RpcOutput } from '@relay-v3/contract';
import { localProvider, type AuthProvider } from '../../src/auth/provider';
import { guardedUpgrade } from '../../src/index';
import { Multiplexer } from '../../src/ws/multiplexer';
import { acceptWebSocket } from '../../src/ws/socket';
import { hostInfoReader, serverHandlers } from '../../src/control/rpcs';
import { PolledViewService, type PolledView } from '../../src/ws/server-view';
import { readLiveJobs, readOverruled } from '../../src/ws/fleet-work';

describe('socket', () => {
  const servers: Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  /** A server whose `/ws` upgrades go through the guard to a socket; what each socket receives lands in `got`. */
  async function host(auth: AuthProvider = localProvider()) {
    const got: string[] = [];
    let closed = false;
    const server = createServer();
    const upgrade = guardedUpgrade(auth, (req, socket, head) =>
      acceptWebSocket(req, socket, head, () => ({ message: (text) => void got.push(text), closed: () => void (closed = true) })),
    );
    server.on('upgrade', (req, socket, head) => void upgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    return { port, got, isClosed: () => closed };
  }

  /** The status an upgrade request is answered with. */
  function upgradeStatus(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = request({ port, host: '127.0.0.1', path, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode ?? 0);
      });
      req.on('response', (res) => resolve(res.statusCode ?? 0));
      req.on('error', reject);
      req.end();
    });
  }

  /** A client text frame: masked, as RFC 6455 requires; `masked: false` makes the protocol violation a server must refuse. */
  function frame(text: string, masked = true): Buffer {
    const payload = Buffer.from(text);
    const mask = Buffer.from([1, 2, 3, 4]);
    const body = masked ? payload.map((byte, i) => byte ^ (mask[i & 3] as number)) : payload;
    return Buffer.concat([Buffer.from([0x81, (masked ? 0x80 : 0) | payload.length]), masked ? mask : Buffer.alloc(0), body]);
  }

  test('an upgrade is refused off /ws, from another site, or without sign-in; this server’s own page is let in', async () => {
    const { port } = await host();
    const own = { origin: `http://127.0.0.1:${port}` };
    expect(await upgradeStatus(port, '/other', own)).toBe(404);
    expect(await upgradeStatus(port, '/ws', { origin: 'https://evil.example' })).toBe(403);
    expect(await upgradeStatus(port, '/ws', own)).toBe(101);
    const denied = await host({ authenticate: async () => null });
    expect(await upgradeStatus(denied.port, '/ws', { origin: `http://127.0.0.1:${denied.port}` })).toBe(401);
  });

  test('frames sent with the upgrade request are read, and nothing after a protocol violation is', async () => {
    const { port, got, isClosed } = await host();
    const client = connect(port, '127.0.0.1');
    const handshake = `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    client.write(Buffer.concat([Buffer.from(handshake), frame('first'), frame('unmasked', false), frame('after')]));
    await new Promise<void>((resolve) => client.on('close', () => resolve()).resume());

    expect(got).toEqual(['first']);
    expect(isClosed()).toBe(true);
  });

  test('text sent to the browser is framed with its length in bytes, in each length form, and arrives whole', async () => {
    const texts = ['é'.repeat(100), 'é'.repeat(40_000)]; // 200 and 80,000 bytes: the 2-byte and 8-byte length forms
    const server = createServer();
    server.on('upgrade', (req, socket, head) =>
      acceptWebSocket(req, socket, head, (peer) => {
        for (const text of texts) peer.send(text);
        return { message: () => undefined, closed: () => undefined };
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const expected = 2 + 2 + 200 + 2 + 8 + 80_000;
    const client = connect(port, '127.0.0.1');
    client.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    const chunks: Buffer[] = [];
    const raw = await new Promise<Buffer>((resolve) =>
      client.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        const all = Buffer.concat(chunks);
        const start = all.indexOf('\r\n\r\n') + 4;
        if (start >= 4 && all.length - start >= expected) resolve(all.subarray(start));
      }),
    );
    client.destroy();

    expect([raw[0], raw[1], raw.readUInt16BE(2)]).toEqual([0x81, 126, 200]);
    expect(raw.subarray(4, 204).toString()).toBe(texts[0]);
    expect([raw[204], raw[205], raw.readBigUInt64BE(206)]).toEqual([0x81, 127, 80_000n]);
    expect(raw.subarray(214, 214 + 80_000).toString()).toBe(texts[1]);
  });

  test('an RPC answer too large for one message is refused for that call, and the socket stays open', async () => {
    const req = new IncomingMessage(new Socket());
    req.headers = { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };
    const writes: Buffer[] = [];
    const socket = new Duplex({ read() {}, write(chunk: Buffer, _, done) { writes.push(chunk); done(); } });
    const mux = new Multiplexer({
      global: { 'global.settings.get': async () => ({ huge: 'x'.repeat(16 * 1024 * 1024) }) as never },
      engines: { hold: async () => () => undefined, send: () => true },
      readView: () => { throw new Error('no view is read'); },
      project: { rpcs: {}, views: {}, streams: {} },
    });
    let receive: ((text: string) => void) | undefined;
    acceptWebSocket(req, socket, Buffer.alloc(0), (peer) => {
      const client = mux.connect(peer);
      receive = client.message;
      return client;
    });
    try {
      receive?.(JSON.stringify({ type: 'rpc.call', callId: 7, call: { name: 'global.settings.get', input: {} } }));
      await new Promise((resolve) => setImmediate(resolve));
      receive?.(JSON.stringify({ type: 'client.ping' }));
      expect(socket.destroyed).toBe(false);
      const said = writes.map((chunk) => chunk.toString()).filter((text) => text.startsWith('{'));
      expect(said.map((text) => JSON.parse(text) as unknown)).toEqual([
        { type: 'rpc.error', callId: 7, error: { code: 'failed', message: expect.stringContaining('too large') as string } },
        { type: 'server.pong' },
      ]);
    } finally {
      socket.destroy();
    }
  });
});

describe('server-view', () => {
  type Status = RpcOutput<'global.server.status'>;
  type ServerView = PolledView<'server'>;

  /** A status told apart by its uptime alone: the service never looks inside it. */
  const status = (uptimeMs: number): Status => ({ version: '3.0.0', uptimeMs }) as Status;

  /** A `read` whose answers the test settles one by one, and a timer the test ticks by hand. */
  function harness() {
    const reads: { resolve(value: Status): void; reject(error: unknown): void }[] = [];
    const timers: { ms: number; run: () => void; stopped: boolean }[] = [];
    const reported: unknown[] = [];
    const service = new PolledViewService({
      name: 'server',
      read: () => new Promise<Status>((resolve, reject) => reads.push({ resolve, reject })),
      intervalMs: 5_000,
      repeat: (ms, run) => {
        const timer = { ms, run, stopped: false };
        timers.push(timer);
        return () => (timer.stopped = true);
      },
      report: (error) => reported.push(error),
    });
    return { service, reads, timers, reported };
  }

  function follower() {
    const sent: { rev: number; value: ServerView }[] = [];
    const failed: unknown[] = [];
    return { sent, failed, send: (rev: number, value: ServerView) => sent.push({ rev, value }), fail: (error: unknown) => failed.push(error) };
  }

  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  test('with no followers nothing is timed or read', () => {
    const { service, reads, timers } = harness();
    service.changed();
    expect(reads).toHaveLength(0);
    expect(timers).toHaveLength(0);
  });

  test('followers share one read and are sent a value only when it changed', async () => {
    const { service, reads, timers } = harness();
    const [a, b] = [follower(), follower()];
    service.follow(a);
    service.follow(b);
    expect(timers).toEqual([expect.objectContaining({ ms: 5_000, stopped: false })]);
    expect(reads).toHaveLength(1);
    reads[0]!.resolve(status(1));
    await settle();
    expect(a.sent).toEqual([{ rev: 0, value: { name: 'server', value: status(1) } }]);
    expect(b.sent).toEqual(a.sent);

    // a late follower is sent the value known, without a read
    const c = follower();
    service.follow(c);
    expect(c.sent).toEqual(a.sent);
    expect(reads).toHaveLength(1);

    timers[0]!.run();
    reads[1]!.resolve(status(1));
    await settle();
    expect(a.sent).toHaveLength(1);

    timers[0]!.run();
    reads[2]!.resolve(status(2));
    await settle();
    for (const f of [a, b, c]) expect(f.sent.at(-1)).toEqual({ rev: 1, value: { name: 'server', value: status(2) } });
  });

  test('changes while a read runs collapse into one more read', async () => {
    const { service, reads } = harness();
    const a = follower();
    service.follow(a);
    service.changed();
    service.changed();
    service.changed();
    expect(reads).toHaveLength(1);
    reads[0]!.resolve(status(1));
    await settle();
    expect(reads).toHaveLength(2);
    reads[1]!.resolve(status(2));
    await settle();
    expect(reads).toHaveLength(2);
    expect(a.sent.map(({ rev }) => rev)).toEqual([0, 1]);
  });

  test('a failed read keeps followers on the value shown, but ends them when nothing was shown yet', async () => {
    const { service, reads, timers, reported } = harness();
    const a = follower();
    service.follow(a);
    reads[0]!.resolve(status(1));
    await settle();
    timers[0]!.run();
    reads[1]!.reject(new Error('sidecar hiccup'));
    await settle();
    expect(a.failed).toEqual([]);
    expect(reported).toEqual([new Error('sidecar hiccup')]);
    timers[0]!.run();
    reads[2]!.resolve(status(2));
    await settle();
    expect(a.sent.at(-1)?.rev).toBe(1);

    const fresh = harness();
    const b = follower();
    fresh.service.follow(b);
    fresh.reads[0]!.reject(new Error('down'));
    await settle();
    expect(b.failed).toEqual([new Error('down')]);
    expect(fresh.timers[0]!.stopped).toBe(true);
  });

  test('the last unfollow stops the timer and drops the value; a read in flight then lands nowhere', async () => {
    const { service, reads, timers } = harness();
    const [a, b] = [follower(), follower()];
    const stopA = service.follow(a);
    const stopB = service.follow(b);
    reads[0]!.resolve(status(1));
    await settle();
    timers[0]!.run();
    stopA();
    expect(timers[0]!.stopped).toBe(false);
    stopB();
    expect(timers[0]!.stopped).toBe(true);
    reads[1]!.resolve(status(2));
    await settle();
    expect(b.sent).toHaveLength(1);
    service.changed();
    expect(reads).toHaveLength(2);

    // following again starts afresh: a new timer, a new read, revisions from 0
    const c = follower();
    service.follow(c);
    expect(c.sent).toEqual([]);
    expect(timers).toHaveLength(2);
    reads[2]!.resolve(status(3));
    await settle();
    expect(c.sent).toEqual([{ rev: 0, value: { name: 'server', value: status(3) } }]);
  });

  type HostView = PolledView<'host'>;
  type UpdaterAnswer = { image: string; latestDigest: null; latestVersion: string; updateAvailable: boolean; busy: boolean };
  const offer = (latestVersion: string): UpdaterAnswer => ({ image: 'relay:latest', latestDigest: null, latestVersion, updateAvailable: true, busy: false });

  /** A `host` view over an updater whose answers the test settles by hand; the reader signals the view when a lookup lands. */
  function hostHarness() {
    const lookups: { resolve(answer: UpdaterAnswer): void }[] = [];
    const updater = { status: vi.fn(() => new Promise<UpdaterAnswer>((resolve) => lookups.push({ resolve }))) };
    const timers: { ms: number; run: () => void }[] = [];
    const read = hostInfoReader({ updater: updater as never, updateAuth: () => undefined, version: '3.0.0', localRegistry: 'localhost:5000' }, () => service.changed());
    const service = new PolledViewService({
      name: 'host',
      read,
      intervalMs: 300_000,
      repeat: (ms, run) => (timers.push({ ms, run }), () => undefined),
      retainWhenIdle: true,
    });
    const follow = () => {
      const sent: { rev: number; value: HostView }[] = [];
      const stop = service.follow({ send: (rev, value) => sent.push({ rev, value }), fail: () => undefined });
      return { sent, stop };
    };
    return { service, updater, lookups, timers, follow };
  }

  const hostValue = (updateAvailable: string | null): HostView => ({ name: 'host', value: { version: '3.0.0', updateAvailable, localRegistry: 'localhost:5000' } });

  test('a slow update check never holds back the first host view, which is re-sent once the check answers', async () => {
    const { updater, lookups, timers, follow } = hostHarness();
    const tab = follow();
    await settle();
    // the registry has not answered: the shell still gets the local facts at once
    expect(tab.sent).toEqual([{ rev: 0, value: hostValue(null) }]);
    expect(timers.map(({ ms }) => ms)).toEqual([300_000]);

    lookups[0]!.resolve(offer('3.1.0'));
    await settle();
    expect(tab.sent).toEqual([{ rev: 0, value: hostValue(null) }, { rev: 1, value: hostValue('3.1.0') }]);

    // the re-read it caused joined that lookup; a later tick asks again, learns nothing new and sends nothing
    expect(updater.status).toHaveBeenCalledTimes(1);
    timers[0]!.run();
    await settle();
    lookups[1]!.resolve(offer('3.1.0'));
    await settle();
    expect(tab.sent).toHaveLength(2);
    expect(updater.status).toHaveBeenCalledTimes(2);
  });

  test('reads share one update lookup while it is pending', async () => {
    const { updater, service, follow } = hostHarness();
    follow();
    service.changed();
    service.changed();
    await settle();
    expect(updater.status).toHaveBeenCalledTimes(1);
  });

  test('a retained host view is sent at once to a new follower, until a change while idle drops it', async () => {
    const { service, lookups, follow } = hostHarness();
    const first = follow();
    await settle();
    lookups[0]!.resolve(offer('3.1.0'));
    await settle();
    first.stop();

    // idle, then followed again: the last value is there before any read finishes
    const second = follow();
    expect(second.sent).toEqual([{ rev: 1, value: hostValue('3.1.0') }]);
    second.stop();

    // what it showed is stale: the next follower waits for a fresh read
    service.changed();
    const third = follow();
    expect(third.sent).toEqual([]);
    await settle();
    expect(third.sent).toEqual([{ rev: 0, value: hostValue('3.1.0') }]);
  });

  test('host and server views sharing one hostInfoReader resolve immediately while pending and share updateAvailable and checkedAt', async () => {
    const lookups: { resolve(answer: UpdaterAnswer): void }[] = [];
    const updater = { status: vi.fn(() => new Promise<UpdaterAnswer>((resolve) => lookups.push({ resolve }))) };
    const hostFacts = async () => ({
      installMode: 'native-direct' as const,
      service: { mode: 'native-direct' as const, installed: false, enabled: false, running: true, unitName: null },
      onboarding: { required: false, dismissedAt: 1, initialPath: null },
      capabilities: {
        gh: { installed: true, state: 'ready' as const, version: '2.0.0', detail: null },
        docker: { installed: true, state: 'ready' as const, version: '27.0.0', daemonRunning: true, composeAvailable: true, viaSidecar: false, detail: null },
      },
    });
    const sharedReader = hostInfoReader({ updater: updater as never, updateAuth: () => undefined, version: '3.0.0', hostFacts }, () => {
      hostService.changed();
      serverService.changed();
    });
    const handlers = serverHandlers({
      store: { projects: { count: () => 0, get: () => undefined } } as never,
      engines: { active: () => [], restart: async () => undefined, whileStopped: async (_id, work) => work() },
      updater: updater as never,
      hostInfo: sharedReader,
      updateAuth: () => undefined,
      backups: {} as never,
      home: '/tmp',
      version: '3.0.0',
      hostFacts,
      bootId: 'boot-1',
      now: () => 0,
      announce: () => undefined,
      uptimeMs: () => 10,
      cpu: () => ({ idleMs: 0, totalMs: 10, cores: 2, load1m: 0 }),
      memory: () => ({ totalBytes: 100, freeBytes: 50, rssBytes: 10 }),
      disk: () => ({ freeBytes: 50, totalBytes: 100 }),
      mediaTools: async () => ({ ffmpeg: false, ffprobe: false, transcriber: null }),
      restart: async () => undefined,
    });
    const noopRepeat = () => () => undefined;
    const hostService = new PolledViewService({ name: 'host', read: sharedReader, intervalMs: 300_000, repeat: noopRepeat, retainWhenIdle: true });
    const serverService = new PolledViewService({ name: 'server', read: () => handlers['global.server.status']({}), intervalMs: 5_000, repeat: noopRepeat });

    const hostSent: HostView[] = [];
    const serverSent: ServerView[] = [];
    hostService.follow({ send: (_rev, value) => hostSent.push(value), fail: () => undefined });
    serverService.follow({ send: (_rev, value) => serverSent.push(value), fail: () => undefined });
    await settle();

    expect(updater.status).toHaveBeenCalledTimes(1);
    expect(hostSent.at(-1)?.value).toMatchObject({ updateAvailable: null, updateInfo: { checkedAt: null } });
    expect(serverSent.at(-1)?.value).toMatchObject({ updateAvailable: null, updateInfo: { checkedAt: null } });

    lookups[0]!.resolve(offer('3.1.0'));
    await settle();

    const latestHost = hostSent.at(-1)!.value;
    const latestServer = serverSent.at(-1)!.value;
    expect(latestHost.updateAvailable).toBe('3.1.0');
    expect(latestServer.updateAvailable).toBe('3.1.0');
    expect(latestHost.updateInfo?.checkedAt).toBeTypeOf('number');
    expect(latestServer.updateInfo?.checkedAt).toBe(latestHost.updateInfo?.checkedAt);
    // Both refreshed views joined the lookup that was just settling instead of starting new status calls.
    expect(updater.status).toHaveBeenCalledTimes(1);
  });

  describe('fleet-work', () => {
    type Run = RpcOutput<'pipeline.runs'>['runs'][number];
    const REMOTE = '11111111-1111-4111-8111-111111111111';
    const run = (fields: Partial<Run>): Run => ({ runId: 'r' as never, sliceId: null, sessionId: null, step: null, status: 'running', startedAt: 100, endedAt: null, ...fields });
    const step = (name: string, status: string, fields: object = {}) => ({ name, type: 'agent', status, ...fields });

    const RUNS: Record<string, Run[]> = {
      alpha: [
        // dual review: each running lane is its own job, on its own machine; the finished build is not
        run({ sliceId: 's1' as never, steps: [step('build', 'succeeded', { startedAt: 110 }), step('review', 'running', { startedAt: 200, workerId: REMOTE }), step('review', 'running', { startedAt: 210, workerId: null })] }),
        // open but idle (held, waiting out a retry or an owner ruling, a playbook parked at its gate): not a job
        run({ sliceId: 's2' as never, step: 'build', steps: [step('build', 'failed', { startedAt: 120 })] }),
        run({ steps: [step('draft', 'running', { startedAt: 300 })] }),
      ],
      beta: [run({ sessionId: 'c1' as never, startedAt: 500, steps: [step('chat', 'running')] })],
    };

    const call = (async (projectId: string, name: string, input: { scope?: string }) => {
      if (projectId === 'broken') throw new Error('engine gone');
      if (name === 'roadmap.item') return { title: 'Fix login' };
      if (name === 'efficiency.report') return { checkHealth: { machines: [{ workerId: REMOTE, slices: projectId === 'alpha' ? 2 : 1, lastSeenAt: projectId === 'alpha' ? 900 : 700 }] } };
      expect(input).toEqual({ scope: 'running' }); // never a window of the newest runs, which a long job falls out of
      return { runs: RUNS[projectId] ?? [], more: false };
    }) as never;

    test('only running step dispatches are jobs, one per lane on its machine, and an engine that fails is left out', async () => {
      expect(await readLiveJobs(call, ['alpha', 'beta', 'broken'])).toEqual([
        { projectId: 'alpha', title: 'Fix login', step: 'review', startedAt: 200, workerId: REMOTE },
        { projectId: 'alpha', title: 'Fix login', step: 'review', startedAt: 210, workerId: null },
        { projectId: 'alpha', title: 'Workflow run', step: 'draft', startedAt: 300, workerId: null },
        { projectId: 'beta', title: 'Lead chat', step: 'chat', startedAt: 500, workerId: null },
      ]);
      expect(await readOverruled(call, ['alpha', 'beta', 'broken'])).toEqual(new Map([[REMOTE, { slices: 3, lastSeenAt: 900 }]]));
    });
  });
});
