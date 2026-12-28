import type { WorkerCapabilities } from '@relay-v3/contract';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { PairedWorker } from './credential';
import { availableMemoryOf, createTelemetrySampler, redeemPairingCode, runLink, type WorkerSession } from './link';

const pairing = { server: 'https://relay.example', workerId: '11111111-1111-4111-8111-111111111111', credential: 'secret-credential' } as PairedWorker;
const capabilities: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 4, memoryMb: 8000, tools: [], browser: { ready: true }, webgl: { ready: true } };
const telemetry = { cpuPercent: 7, memUsedMb: 1024, memTotalMb: 8000, load1m: 0.5 };
const cancel = { type: 'job.cancel', jobId: '22222222-2222-4222-8222-222222222222' };

class FakeSocket extends EventTarget {
  readonly sent: { type: string }[] = [];
  bufferedAmount = 0;
  closed = false;
  constructor(readonly url: string) { super(); }
  send(data: string): void { this.sent.push(JSON.parse(data) as { type: string }); }
  close(): void { this.closed = true; }
  emit(type: string, data?: unknown): void {
    this.dispatchEvent(Object.assign(new Event(type), { data: JSON.stringify(data), code: 1006 }));
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('authenticates first, beats while connected, drops the old session and backs off to a bound', async () => {
  const sockets: FakeSocket[] = [];
  const sessions: WorkerSession[] = [];
  const stop = new AbortController();
  const samplers: { disposed: boolean }[] = [];
  const running = runLink({
    pairing, capabilities: async () => capabilities, signal: stop.signal, log: () => undefined, openTelemetry: () => {
      const opened = { disposed: false };
      samplers.push(opened);
      return { sample: () => telemetry, dispose: () => void (opened.disposed = true) };
    },
    onFrame: (_frame, session) => void sessions.push(session),
    open: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  const first = sockets[0]!;
  expect(first.url).toBe('wss://relay.example/api/worker/link?accepts=sandbox');
  first.emit('open');
  expect(first.sent).toEqual([{ type: 'auth', protocol: 1, workerId: pairing.workerId, credential: pairing.credential, capabilities }]);
  first.emit('message', { type: 'auth.ok' });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.sent.at(-1)).toEqual({ type: 'heartbeat', telemetry });
  first.emit('message', cancel);
  expect(sessions[0]!.signal.aborted).toBe(false);
  first.emit('close');
  expect(sessions[0]!.signal.aborted).toBe(true);
  expect(samplers[0]!.disposed).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(sockets).toHaveLength(2);
  // what the dropped session still says reaches neither connection
  sessions[0]!.send({ type: 'heartbeat' });
  expect(sockets[1]!.sent).toEqual([]);
  expect(first.sent.filter((frame) => frame.type === 'heartbeat')).toHaveLength(1);

  // never answered: each attempt times out, and the wait doubles up to 30 s
  for (const wait of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    const before = sockets.length;
    await vi.advanceTimersByTimeAsync(10_000 + wait - 1);
    expect(sockets).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(before + 1);
  }
  stop.abort();
  await running;
  expect(sockets.at(-1)!.closed).toBe(true);
  expect(samplers.map((opened) => opened.disposed)).toEqual(sockets.map(() => true));
  expect(vi.getTimerCount()).toBe(0);
});

test('the safety box goes only to a server whose sign-in answer accepts it, so an older server never closes on it', async () => {
  const boxed: WorkerCapabilities = { ...capabilities, sandbox: { level: 'available', mechanism: 'landlock' } };
  const stop = new AbortController();
  const sockets: FakeSocket[] = [];
  const sessions: WorkerSession[] = [];
  const running = runLink({
    pairing, capabilities: async () => boxed, signal: stop.signal, log: () => undefined,
    openTelemetry: () => ({ sample: () => telemetry, dispose: () => undefined }),
    onFrame: (_frame, session) => void sessions.push(session),
    open: (url) => { const socket = new FakeSocket(url); sockets.push(socket); return socket as unknown as WebSocket; },
  });
  const signIn = async (answer: object) => {
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets.at(-1)!;
    socket.emit('open');
    socket.emit('message', answer);
    socket.emit('message', cancel);
    sessions.at(-1)!.send({ type: 'reprobed', requestId: 'r1', capabilities: boxed });
    socket.emit('close');
    await vi.advanceTimersByTimeAsync(1_000);
    return socket.sent;
  };
  const legacy = { type: 'auth', protocol: 1, workerId: pairing.workerId, credential: pairing.credential, capabilities };
  // an older server: neither the sign-in nor any later scan carries the field
  expect(await signIn({ type: 'auth.ok' })).toEqual([legacy, { type: 'reprobed', requestId: 'r1', capabilities }]);
  // a newer one: the sign-in stays legacy, then the full scan follows at once, and later scans carry it
  const newer = await signIn({ type: 'auth.ok', accepts: ['sandbox'] });
  expect(newer[0]).toEqual(legacy);
  expect(newer.slice(1)).toEqual([
    { type: 'reprobed', requestId: expect.any(String), capabilities: boxed },
    { type: 'reprobed', requestId: 'r1', capabilities: boxed },
  ]);
  stop.abort();
  await running;
});

test('samples CPU as the busy share across every time bucket since the last beat, with memory and load', () => {
  const core = (user: number, nice: number, sys: number, idle: number, irq: number) => ({ model: 'x', speed: 1, times: { user, nice, sys, idle, irq } });
  const snapshots = [
    [core(100, 0, 50, 850, 0), core(100, 0, 50, 850, 0)],
    // busy (user + nice + sys + irq) grows by 60 + 40 = 100 of 400 elapsed, so dropping nice or irq would change the answer
    [core(130, 10, 70, 1000, 0), core(110, 10, 50, 1000, 20)],
    [core(130, 10, 70, 1000, 0), core(110, 10, 50, 1000, 20)],
  ];
  let read = 0;
  const { sample } = createTelemetrySampler({
    cpus: () => snapshots[read++]!,
    totalmem: () => 16 * 1024 ** 3,
    availableMemory: { read: () => 4.5 * 1024 ** 3, dispose: () => undefined },
    loadavg: () => [1.23456, 0, 0],
  });
  expect(sample()).toEqual({ cpuPercent: 25, memUsedMb: 11_776, memTotalMb: 16_384, load1m: 1.23 });
  // no time elapsed between reads: reported idle rather than dividing by zero
  expect(sample().cpuPercent).toBe(0);
  // Linux's free memory is already MemAvailable and never makes the macOS sampler; macOS reads through it
  const sampler = { read: () => 400, dispose: () => undefined };
  const mac = vi.fn(() => sampler);
  expect(availableMemoryOf('linux', { freemem: () => 7, mac }).read()).toBe(7);
  expect(mac).not.toHaveBeenCalled();
  expect(availableMemoryOf('darwin', { freemem: () => 7, mac })).toBe(sampler);
});

test('plain HTTP is used only to private addresses, and pairing never follows a redirect', async () => {
  const calls: [string, RequestInit][] = [];
  const answer = (async (url: URL, init: RequestInit) => {
    calls.push([url.href, init]);
    return Response.json({ workerId: pairing.workerId, credential: pairing.credential });
  }) as unknown as typeof fetch;
  const resolves = (...addresses: string[]) => async () => addresses;
  for (const server of ['http://100.101.2.3:4170', 'http://192.168.1.5', 'http://[::1]:4170']) await redeemPairingCode(server, 'code', answer);
  await redeemPairingCode('http://box.tail.ts.net', 'code', answer, resolves('100.64.0.9'));
  expect(calls.at(-1)).toMatchObject(['http://box.tail.ts.net/api/worker/pair', { method: 'POST', redirect: 'error', body: '{"code":"code"}' }]);
  for (const [server, lookup] of [['http://8.8.8.8', resolves()], ['http://relay.example', resolves('10.0.0.1', '93.184.216.34')], ['ftp://10.0.0.1', resolves()]] as const) {
    await expect(redeemPairingCode(server, 'code', answer, lookup)).rejects.toThrow();
  }
  expect(calls).toHaveLength(4);
});
