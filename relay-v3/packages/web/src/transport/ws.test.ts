import type { RunId } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import type { FrameScheduler } from './raf-batcher';
import { RelaySocket, type StreamChunk } from './ws';

/** A socket on a fake wire: what it sends lands in `sent`; `say` delivers a server message; `tick` runs one frame. */
function connect() {
  const sent: Record<string, unknown>[] = [];
  const problems: string[] = [];
  const booked = new Map<number, () => void>();
  let nextFrame = 1;
  const frames: FrameScheduler = { request: (callback) => (booked.set(nextFrame, callback), nextFrame++), cancel: (handle) => void booked.delete(handle) };
  let events: { message(text: string): void; closed(): void } | undefined;
  const socket = new RelaySocket(
    (handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Record<string, unknown>) }),
    { frames, onProtocolError: (problem) => void problems.push(problem) },
  );
  const say = (message: object) => events?.message(JSON.stringify(message));
  const tick = () => {
    const due = [...booked.values()];
    booked.clear();
    for (const callback of due) callback();
  };
  return { socket, sent, problems, say, tick, lose: () => events?.closed() };
}

const CHECK_LOG = { name: 'checkLog', projectId: 'p-a', runId: '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9' as RunId } as const;
const line = (subId: unknown, seq: number, text: string) => ({ type: 'stream.delta', subId, seq, stream: { name: 'checkLog', chunk: { lines: [text] } } });

const project = (title: string) => ({ projectId: 'p-a', engine: 'cold', summary: { title, active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 0 } });

test('typed RPC checks input before sending and answers against the contract; views share one subscription per ref and keep its newest valid patch', async () => {
  const { socket, sent, problems, say, lose } = connect();

  await expect(socket.call('global.settings.set', { changes: { theme: 'neon' as 'carbon' } })).rejects.toMatchObject({ code: 'invalid' });
  expect(sent).toEqual([]);

  const saved = socket.call('global.settings.set', { changes: { theme: 'carbon' } });
  const broken = socket.call('global.settings.get', {});
  const refused = socket.call('global.agents.list', {}, 'p-a');
  const lost = socket.call('health.get', {});
  expect(sent.map((message) => message['callId'])).toEqual([1, 2, 3, 4]);
  expect(sent[2]).toMatchObject({ type: 'rpc.call', projectId: 'p-a', call: { name: 'global.agents.list' } });
  say({ type: 'rpc.answer', callId: 1, answer: { name: 'global.settings.set', output: { ok: true } } });
  say({ type: 'rpc.answer', callId: 2, answer: { name: 'global.settings.get', output: { settings: { theme: 'neon' } } } });
  say({ type: 'rpc.error', callId: 3, error: { code: 'notFound', message: 'gone' } });
  await expect(saved).resolves.toEqual({ ok: true });
  await expect(broken).rejects.toMatchObject({ code: 'invalid' });
  await expect(refused).rejects.toMatchObject({ code: 'notFound', message: 'gone' });

  const subId = socket.subscribeView({ name: 'projects' });
  expect(sent.at(-1)).toEqual({ type: 'view.sub', subId, view: { name: 'projects' } });
  expect(socket.views.get()[subId]).toEqual({ status: 'loading' });
  say({ type: 'view.patch', subId, rev: 2, view: { name: 'projects', value: { projects: [project('new')] } } });
  say({ type: 'view.patch', subId, rev: 1, view: { name: 'projects', value: { projects: [project('old')] } } });
  say({ type: 'view.patch', subId, rev: 3, view: { name: 'projects', value: { projects: 'not a list' } } });
  say({ type: 'view.patch', subId, rev: 4, view: { name: 'agents', value: { agents: [] } } });
  expect(socket.views.get()[subId]).toEqual({ status: 'ready', rev: 2, value: { projects: [project('new')] } });
  expect(problems).toHaveLength(3); // the answer that broke the contract, the malformed patch, and the patch for another view

  // A second reader of the same ref joins the one subscription and sees its current value; it ends with the last reader.
  const subsSent = sent.length;
  expect(socket.subscribeView({ name: 'projects' })).toBe(subId);
  expect(sent).toHaveLength(subsSent);
  socket.unsubscribeView(subId);
  expect(sent).toHaveLength(subsSent);
  expect(socket.views.get()[subId]).toMatchObject({ status: 'ready', rev: 2 });
  socket.unsubscribeView(subId);
  expect(sent.at(-1)).toEqual({ type: 'view.unsub', subId });
  expect(socket.views.get()).toEqual({});

  const kept = socket.subscribeView({ name: 'projects' });
  lose();
  await expect(lost).rejects.toMatchObject({ code: 'failed' });
  expect(socket.views.get()[kept]).toMatchObject({ status: 'error' });
});

test('once the connection is lost, a call fails and a view or stream ends at once, and nothing is sent on the dead wire', async () => {
  const { socket, sent, lose } = connect();
  lose();
  const before = sent.length;
  await expect(socket.call('health.get', {})).rejects.toMatchObject({ code: 'failed' });
  const subId = socket.subscribeView({ name: 'projects' });
  expect(socket.views.get()[subId]).toMatchObject({ status: 'error' });
  const ended: string[] = [];
  socket.subscribeStream(CHECK_LOG, { onChunks: () => undefined, onEnd: (message) => void ended.push(message) });
  expect(ended).toHaveLength(1);
  socket.unsubscribeView(subId);
  expect(sent).toHaveLength(before);
});

test('a 1,000-chunk-per-second stream reaches its subscriber once a frame, every delta in order, and stops on unsubscribe', () => {
  const { socket, sent, say, tick } = connect();
  const flushes: (readonly StreamChunk[])[] = [];
  const unsubscribe = socket.subscribeStream(CHECK_LOG, { onChunks: (chunks) => void flushes.push(chunks), onEnd: () => undefined });
  const subId = sent.at(-1)?.['subId'];

  // One delta a millisecond for a second, with a frame every 1000/60 ms.
  let frameDue = 1000 / 60;
  for (let ms = 1; ms <= 1000; ms++) {
    say(line(subId, ms, String(ms)));
    if (ms >= frameDue) {
      tick();
      frameDue += 1000 / 60;
    }
  }
  tick();

  expect(flushes.length).toBeGreaterThanOrEqual(59);
  expect(flushes.length).toBeLessThanOrEqual(61);
  const lines = flushes.flat().flatMap(({ stream }) => (stream.name === 'checkLog' ? stream.chunk.lines : []));
  expect(lines).toEqual(Array.from({ length: 1000 }, (_, index) => String(index + 1)));
  expect(flushes.flat().map((chunk) => chunk.seq)).toEqual(Array.from({ length: 1000 }, (_, index) => index + 1));

  unsubscribe();
  say(line(subId, 1001, 'late'));
  tick();
  expect(sent.at(-1)).toEqual({ type: 'stream.unsub', subId });
  expect(flushes.flat()).toHaveLength(1000);
});

test('a stream the server ends delivers the deltas already received in that frame, then tells its subscriber why', () => {
  const { socket, sent, say } = connect();
  const heard: string[] = [];
  socket.subscribeStream(CHECK_LOG, {
    onChunks: (chunks) => void heard.push(...chunks.map(({ seq }) => `delta ${seq}`)),
    onEnd: (message) => void heard.push(`end: ${message}`),
  });
  const subId = sent.at(-1)?.['subId'];
  say(line(subId, 1, 'compiling'));
  say(line(subId, 2, 'engine crashed: out of memory'));
  say({ type: 'sub.error', subId, error: { message: 'the engine stopped' } });
  expect(heard).toEqual(['delta 1', 'delta 2', 'end: the engine stopped']);
});
