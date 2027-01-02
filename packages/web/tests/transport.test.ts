import { encodeSurfaceDetails, problem, type RunId, type SessionId } from '@relay-v3/contract';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { describeFailure, describeSurface, messageOf } from '../src/transport/error';
import { animationFrames, FrameBatcher, type FrameScheduler } from '../src/transport/raf-batcher';
import { RpcFailure } from '../src/transport/rpc';
import { uploadFile } from '../src/transport/uploads';
import { browserWire, RelaySocket, type StreamChunk } from '../src/transport/ws';

describe('error', () => {
  test('a failure is worded by its reason, else its category, and raw text stays in the details', () => {
    const restarting = new RpcFailure('failed', 'ECONNRESET /home/x', { reason: 'project_restarting', detail: 'socket hang up' });
    expect(describeFailure(restarting)).toEqual({
      message: 'This project is restarting. Relay couldn’t reach the project just now.',
      nextStep: 'Try again in a moment.',
      details: 'socket hang up',
    });
    const byCategory = describeFailure(new RpcFailure('invalid', 'roadmap.get: $.x expected string'));
    expect(byCategory.message).toBe('This page is out of date. Relay couldn’t understand what this page sent.');
    expect(byCategory.details).toBe('roadmap.get: $.x expected string');
    expect(messageOf(new RpcFailure('conflict', 'SQLITE_BUSY'))).toBe('Relay couldn’t do that. Something went wrong on Relay’s side.');
    // a message a screen wrote itself is already plain; system errors and anything unknown get the safe fallback
    expect(messageOf(new Error('Choose a folder first'))).toBe('Choose a folder first');
    const crash = describeFailure(new TypeError('Cannot read properties of undefined'));
    expect([crash.message, crash.details]).toEqual(['Relay couldn’t do that. Something went wrong on Relay’s side.', 'Cannot read properties of undefined']);
    expect(messageOf(new TypeError('Failed to fetch'))).toBe('Relay couldn’t do that. Something went wrong on Relay’s side.');
    expect(messageOf(problem('file_exists', { file: 'notes.md' }))).toBe('That file is already here. notes.md is already in this project.');
    expect(describeFailure({ weird: true }).message).toBe('Relay couldn’t do that. Something went wrong on Relay’s side.');
  });

  test('describeSurface returns a RenderedSurface with extracted highlights and technical details kept out of body', () => {
    const encoded = encodeSurfaceDetails(
      'Project checks stopped',
      'Command exited 1\nFull stack here',
      ['FAIL src/a.test.ts', 'Expected 1 to equal 2'],
    );
    const surface = describeSurface(new RpcFailure('failed', 'EACCES', { reason: 'project_slow', detail: encoded }));
    expect(surface.code).toBe('problem.project_slow');
    expect(surface.title).toBe('This project took too long to answer');
    expect(surface.body).not.toContain('Command exited');
    expect(surface.highlights).toEqual(['FAIL src/a.test.ts', 'Expected 1 to equal 2']);
    expect(surface.details).toBe('Command exited 1\nFull stack here');

    const fallback = describeSurface(new TypeError('Failed to fetch'));
    expect(fallback.code).toBe('problem.something_went_wrong');
    expect(fallback.highlights).toEqual([]);
    expect(fallback.details).toBe('Failed to fetch');
  });
});

describe('raf-batcher', () => {
  interface StubRaf {
    callbacks: Map<number, () => void>;
    cancelled: number[];
    fireAll(): void;
  }

  function stubRaf(): StubRaf {
    let next = 1;
    const callbacks = new Map<number, () => void>();
    const cancelled: number[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      const id = next++;
      callbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelled.push(id);
      callbacks.delete(id);
    });
    return {
      callbacks,
      cancelled,
      fireAll() {
        const pending = [...callbacks.values()];
        callbacks.clear();
        for (const cb of pending) cb();
      },
    };
  }

  function onlyPendingRaf(raf: StubRaf): [number, () => void] {
    const entries = [...raf.callbacks.entries()];
    expect(entries).toHaveLength(1);
    return entries[0] as [number, () => void];
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('animationFrames fires via rAF and cancels the 100ms fallback timer', () => {
    const raf = stubRaf();
    const fired = vi.fn();

    animationFrames.request(fired);
    expect(raf.callbacks.size).toBe(1);

    raf.fireAll();
    expect(fired).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(150);
    expect(fired).toHaveBeenCalledTimes(1);
  });

  test('animationFrames falls back to the 100ms timer when rAF is throttled and cancels the pending rAF', () => {
    const raf = stubRaf();
    const fired = vi.fn();

    animationFrames.request(fired);
    const [rafId, staleRaf] = onlyPendingRaf(raf);

    vi.advanceTimersByTime(99);
    expect(fired).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(fired).toHaveBeenCalledTimes(1);
    expect(raf.cancelled).toEqual([rafId]);

    staleRaf();
    expect(fired).toHaveBeenCalledTimes(1);
  });

  test('animationFrames.cancel cancels both the pending rAF and fallback timer', () => {
    const raf = stubRaf();
    const fired = vi.fn();

    const handle = animationFrames.request(fired);
    const [rafId, staleRaf] = onlyPendingRaf(raf);

    animationFrames.cancel(handle);
    expect(raf.cancelled).toEqual([rafId]);
    expect(vi.getTimerCount()).toBe(0);

    staleRaf();
    vi.advanceTimersByTime(200);
    expect(fired).not.toHaveBeenCalled();
  });

  test('FrameBatcher coalesces pushes, drains on flushNow, and drops on cancel', () => {
    let booked: (() => void) | undefined;
    let cancelled = 0;
    const scheduler: FrameScheduler = {
      request: (cb) => ((booked = cb), 1),
      cancel: () => {
        cancelled += 1;
        booked = undefined;
      },
    };
    const flushed: (readonly string[])[] = [];
    const batcher = new FrameBatcher<string>((items) => void flushed.push(items), scheduler);

    batcher.push('a');
    batcher.push('b');
    booked?.();
    expect(flushed).toEqual([['a', 'b']]);

    batcher.push('c');
    batcher.flushNow();
    expect(flushed).toEqual([['a', 'b'], ['c']]);
    expect(cancelled).toBe(1);

    batcher.push('d');
    batcher.cancel();
    expect(cancelled).toBe(2);
    expect(booked).toBeUndefined();
    expect(flushed).toEqual([['a', 'b'], ['c']]);
  });
});

describe('uploads', () => {
  const file = new File(['hi'], 'notes.md');
  const failureOf = (http: (url: string, init: RequestInit) => Promise<Response>) => uploadFile('p-a', file, http).then(
      () => { throw new Error('the upload should have failed'); },
      describeFailure,
    );

  test('upload refusals and dropped connections are worded plainly, with the raw text only in the details', async () => {
    const refused = await failureOf(async () => new Response(JSON.stringify({ error: 'name taken', reason: 'file_exists', params: { file: 'notes.md' }, detail: 'EEXIST' }), { status: 409 }));
    expect(refused).toEqual({ message: 'That file is already here. notes.md is already in this project.', nextStep: 'Rename it or replace the existing file.', details: 'EEXIST' });
    const plain = await failureOf(async () => new Response(JSON.stringify({ error: 'bytes exceeds the limit' }), { status: 400 }));
    expect([plain.message, plain.details]).toEqual(['This page is out of date. Relay couldn’t understand what this page sent.', 'bytes exceeds the limit']);
    const dropped = await failureOf(() => Promise.reject(new TypeError('Failed to fetch')));
    expect([dropped.message, dropped.details]).toEqual(['Relay can’t be reached. This page lost its connection to Relay.', 'TypeError: Failed to fetch']);
    const garbled = await failureOf(async () => new Response('<html>', { status: 200 }));
    expect(garbled.message).toBe('Relay couldn’t do that. Something went wrong on Relay’s side.');
  });
});

describe('ws', () => {
  const LINGER_MS = 5 * 60_000;
  const CONNECT_TIMEOUT_MS = 8_000;
  /** The liveness waits: the reply to a wake's ping, a quiet spell, the reply to its ping. */
  const LIVENESS_MS = new Set([2_500, 35_000, 5_000]);

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /**
   * A socket on a fake wire: what it sends lands in `sent`; `say` delivers a server message on the latest connection;
   * `tick` runs one frame; `lose` drops the connection and `wait` runs the reconnect the socket booked (its delay in `waits`);
   * the 5 min timers of lingering views are kept apart (`lingers`), and `expire` runs them; so are the liveness timers
   * (`alive`, by their delay), and `elapse` runs the one booked; `stall` runs out the handshake timeout. `clock` is the socket's wall clock.
   */
  function connect() {
    const sent: Record<string, unknown>[] = [];
    const problems: string[] = [];
    const booked = new Map<number, () => void>();
    let nextFrame = 1;
    const frames: FrameScheduler = { request: (callback) => (booked.set(nextFrame, callback), nextFrame++), cancel: (handle) => void booked.delete(handle) };
    let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
    let opens = 0;
    const waits: number[] = [];
    let retry: (() => void) | undefined;
    const lingers = new Set<() => void>();
    const alive = new Map<() => void, number>();
    let handshake: (() => void) | undefined;
    const clock = { now: 0 };
    const socket = new RelaySocket(
      (handlers) => ((events = handlers), opens++, { send: (text) => void sent.push(JSON.parse(text) as Record<string, unknown>), close: () => undefined }),
      {
        frames,
        timer: (callback, ms) => {
          if (ms === CONNECT_TIMEOUT_MS) return (handshake = callback), () => void (handshake === callback && (handshake = undefined));
          if (LIVENESS_MS.has(ms)) return alive.set(callback, ms), () => void alive.delete(callback);
          return ms === LINGER_MS ? (lingers.add(callback), () => void lingers.delete(callback)) : (waits.push(ms), (retry = callback), () => (retry = undefined));
        },
        now: () => clock.now,
        onProtocolError: (problem) => void problems.push(problem),
      },
    );
    const say = (message: object) => events?.message(JSON.stringify(message));
    const tick = () => {
      const due = [...booked.values()];
      booked.clear();
      for (const callback of due) callback();
    };
    const wait = () => {
      const due = retry;
      retry = undefined;
      due?.();
    };
    const stall = () => {
      const due = handshake;
      handshake = undefined;
      due?.();
    };
    const expire = () => [...lingers].forEach((callback) => (lingers.delete(callback), callback()));
    const elapse = () => [...alive.keys()].forEach((callback) => (alive.delete(callback), callback()));
    return { socket, sent, problems, clock, alive: () => [...alive.values()], elapse, say, tick, lose: () => events?.closed(), open: () => events?.opened(), wait, waits, opens: () => opens, lingers, expire, stall };
  }

  const CHECK_LOG = { name: 'checkLog', projectId: 'p-a', runId: '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9' as RunId } as const;
  const CHAT = { name: 'chat', projectId: 'p-a', sessionId: '11111111-2222-4333-8444-555555555555' as SessionId } as const;
  const reply = (id: number, ordinal: number, streaming: boolean) => ({ kind: 'assistant_message', id, ordinal, turnId: 1, at: 2, streaming, text: 'hi' });
  const line = (subId: unknown, seq: number, text: string) => ({ type: 'stream.delta', subId, seq, stream: { name: 'checkLog', chunk: { lines: [text] } } });

  const project = (title: string) => ({ projectId: 'p-a', engine: 'cold', summary: { title, active: 0, queued: 0, releaseReady: 0, updatedAt: 0 } });

  test('typed RPC checks input before sending and answers against the contract; views share one subscription per ref and keep its newest valid patch', async () => {
    const { socket, sent, problems, say, lose, expire } = connect();

    await expect(socket.call('global.settings.set', { changes: { theme: 'neon' as 'pitch' } })).rejects.toMatchObject({ code: 'invalid' });
    expect(sent).toEqual([]);

    const saved = socket.call('global.settings.set', { changes: { theme: 'pitch' } });
    const broken = socket.call('global.settings.get', {});
    const refused = socket.call('global.workflows.list', {}, 'p-a');
    const lost = socket.call('global.server.status', {});
    expect(sent.map((message) => message['callId'])).toEqual([1, 2, 3, 4]);
    expect(sent[2]).toMatchObject({ type: 'rpc.call', projectId: 'p-a', call: { name: 'global.workflows.list' } });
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
    say({ type: 'view.patch', subId, rev: 4, view: { name: 'workflows', value: { workflows: [] } } });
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
    expire();
    expect(sent.at(-1)).toEqual({ type: 'view.unsub', subId });
    expect(socket.views.get()).toEqual({});

    const kept = socket.subscribeView({ name: 'projects' });
    lose();
    await expect(lost).rejects.toMatchObject({ code: 'failed' });
    expect(socket.views.get()[kept]).toEqual({ status: 'loading' });
  });

  const patched = (subId: string, rev: number, title: string) => ({ type: 'view.patch', subId, rev, view: { name: 'projects', value: { projects: [project(title)] } } });
  const unsubs = (sent: readonly Record<string, unknown>[]) => sent.filter((message) => message['type'] === 'view.unsub');

  test('a live view outlives its last reader for 5 min: returning sends nothing and shows what arrived meanwhile; expiry ends it and ignores late patches', () => {
    const { socket, sent, say, lingers, expire } = connect();
    const subId = socket.subscribeView({ name: 'projects' });
    say(patched(subId, 1, 'one'));
    socket.unsubscribeView(subId);
    expect(lingers.size).toBe(1);
    const before = sent.length;
    say(patched(subId, 2, 'two'));

    expect(socket.subscribeView({ name: 'projects' })).toBe(subId);
    expect(sent).toHaveLength(before);
    expect(lingers.size).toBe(0);
    expect(socket.views.get()[subId]).toEqual({ status: 'ready', rev: 2, value: { projects: [project('two')] } });

    socket.unsubscribeView(subId);
    expire();
    expect(sent.at(-1)).toEqual({ type: 'view.unsub', subId });
    expect(socket.views.get()).toEqual({});
    say(patched(subId, 3, 'late'));
    expect(socket.views.get()).toEqual({});
  });

  test('at most 64 views linger: the 65th to lose its last reader releases the oldest at once', () => {
    const { socket, sent, lingers } = connect();
    const ids = Array.from({ length: 65 }, (_, at) => socket.subscribeView({ name: 'projectWorkflows', projectId: `p${at}` }));
    ids.forEach((subId, at) => {
      socket.unsubscribeView(subId);
      expect(unsubs(sent)).toHaveLength(Math.max(0, at - 63));
    });
    expect(unsubs(sent)).toEqual([{ type: 'view.unsub', subId: ids[0] }]);
    expect(lingers.size).toBe(64);
    expect(Object.keys(socket.views.get())).toEqual(ids.slice(1));
  });

  test('only a live view lingers: an ended one, an errored one, a source view and the server view are released, so a returning reader subscribes afresh', () => {
    const { socket, sent, say } = connect();
    const subs = () => sent.filter((message) => message['type'] === 'view.sub');

    const lingering = socket.subscribeView({ name: 'projects' });
    say(patched(lingering, 1, 'one'));
    socket.unsubscribeView(lingering);
    say({ type: 'sub.error', subId: lingering, error: { code: 'failed', message: 'the engine stopped' } }); // ended while no reader held it
    expect(socket.views.get()).toEqual({});
    const fresh = socket.subscribeView({ name: 'projects' });
    expect(fresh).not.toBe(lingering);
    expect(subs().at(-1)).toMatchObject({ subId: fresh });

    say({ type: 'sub.error', subId: fresh, error: { code: 'failed', message: 'the engine stopped' } });
    socket.unsubscribeView(fresh); // its last reader leaves an errored view
    expect(sent.at(-1)).toEqual({ type: 'view.unsub', subId: fresh });
    expect(socket.views.get()).toEqual({});

    for (const view of [{ name: 'source', projectId: 'p-a' }, { name: 'server' }] as const) {
      const subId = socket.subscribeView(view);
      socket.subscribeView(view);
      socket.unsubscribeView(subId); // one reader remains
      expect(sent.at(-1)).toMatchObject({ type: 'view.sub', subId });
      socket.unsubscribeView(subId);
      expect(sent.at(-1)).toEqual({ type: 'view.unsub', subId });
    }
  });

  test('a lost connection forgets lingering views without resubscribing them, and keeps a read view with a reader as it was; close() cancels every linger timer', () => {
    const { socket, sent, say, lose, wait, lingers, waits } = connect();
    const lingering = socket.subscribeView({ name: 'projects' });
    say(patched(lingering, 1, 'one'));
    const held = socket.subscribeView({ name: 'projectWorkflows', projectId: 'p-a' });
    say({ type: 'view.patch', subId: held, rev: 1, view: { name: 'projectWorkflows', value: { workflows: [] } } });
    const read = socket.views.get()[held];
    socket.unsubscribeView(lingering);
    expect(lingers.size).toBe(1);

    lose();
    expect(lingers.size).toBe(0);
    expect(socket.views.get()).toEqual({ [held]: read });
    const before = sent.length;
    wait();
    expect(sent.slice(before)).toEqual([{ type: 'view.sub', subId: held, view: { name: 'projectWorkflows', projectId: 'p-a' } }]);

    socket.unsubscribeView(held);
    expect(lingers.size).toBe(1);
    socket.close();
    expect(lingers.size).toBe(0);
    expect(socket.views.get()).toEqual({});
    expect(unsubs(sent)).toEqual([]); // nothing is said on a connection that is gone

    // A `views` listener that closes the socket while a lingering view is forgotten leaves it closed, with no reconnect booked.
    const closing = connect();
    const other = closing.socket.subscribeView({ name: 'projects' });
    closing.socket.unsubscribeView(other);
    closing.socket.views.subscribe(() => closing.socket.close());
    closing.lose();
    closing.wait();
    expect(closing.socket.connection.get()).toBe('closed');
    expect(closing.opens()).toBe(1);
    expect(closing.waits).toEqual([]);
    expect(waits).toEqual([100]);
  });

  test('once closed on purpose, nothing reconnects: a call fails, a view or stream ends at once, and nothing is sent', async () => {
    const { socket, sent, lose, wait, waits, opens } = connect();
    socket.close();
    lose();
    wait();
    expect(waits).toEqual([]);
    expect(opens()).toBe(1);
    expect(socket.connection.get()).toBe('closed');
    const before = sent.length;
    await expect(socket.call('global.server.status', {})).rejects.toMatchObject({ code: 'failed' });
    const subId = socket.subscribeView({ name: 'projects' });
    expect(socket.views.get()[subId]).toMatchObject({ status: 'error' });
    const ended: string[] = [];
    socket.subscribeStream(CHECK_LOG, { onChunks: () => undefined, onEnd: (message) => void ended.push(message) });
    expect(ended).toHaveLength(1);
    socket.unsubscribeView(subId);
    expect(sent).toHaveLength(before);
  });

  test('closing from a listener while the connection drops or reopens books no reconnect and leaves no wire open', () => {
    // A stream's subscriber closes the socket when the connection drops: nothing is booked.
    const dropped = connect();
    dropped.socket.subscribeStream(CHECK_LOG, { onChunks: () => undefined, onEnd: () => dropped.socket.close() });
    dropped.lose();
    dropped.wait();
    expect(dropped.waits).toEqual([]);
    expect(dropped.opens()).toBe(1);
    expect(dropped.socket.connection.get()).toBe('closed');

    // A view's reader closes the socket as it is resubscribed on the reopened wire: nothing is sent and no retry is booked.
    const reopened = connect();
    const subId = reopened.socket.subscribeView({ name: 'projects' });
    reopened.lose();
    const before = reopened.sent.length;
    reopened.socket.views.subscribe(() => {
      if (reopened.socket.views.get()[subId]?.status === 'loading') reopened.socket.close();
    });
    reopened.wait();
    expect(reopened.sent).toHaveLength(before);
    reopened.lose();
    expect(reopened.waits).toEqual([100]);
    expect(reopened.socket.connection.get()).toBe('closed');
  });

  test('a lost connection reopens with bounded backoff and resubscribes every followed view afresh and each resumable stream past what it showed', async () => {
    const { socket, sent, say, tick, lose, open, wait, waits, opens } = connect();
    open();
    const subId = socket.subscribeView({ name: 'projects' });
    say({ type: 'view.patch', subId, rev: 5, view: { name: 'projects', value: { projects: [project('before')] } } });
    const chat: string[] = [];
    socket.subscribeStream(CHAT, { onChunks: (chunks) => void chat.push(...chunks.map(({ seq }) => `delta ${seq}`)), onEnd: (message) => void chat.push(`end: ${message}`) });
    const chatId = sent.at(-1)?.['subId'];
    say({ type: 'stream.delta', subId: chatId, seq: 1, stream: { name: 'chat', chunk: { items: [reply(7, 40, false), reply(8, 42, true), reply(9, 43, true)], more: false } } });
    say({ type: 'stream.delta', subId: chatId, seq: 2, stream: { name: 'chat', chunk: { items: [], appends: [{ id: 8, from: 2, append: ' there', at: 3, streaming: false }], more: false } } });
    const logEnds: string[] = [];
    socket.subscribeStream(CHECK_LOG, { onChunks: () => undefined, onEnd: (message) => void logEnds.push(message) });
    const call = socket.call('global.server.status', {});

    lose();
    await expect(call).rejects.toMatchObject({ code: 'failed' });
    expect(socket.connection.get()).toBe('waiting');
    expect(socket.views.get()[subId]).toMatchObject({ status: 'ready', rev: 5 });
    expect(logEnds).toHaveLength(1); // a log cannot resume, so its subscriber is told
    tick();
    expect(chat).toEqual(['delta 1', 'delta 2']); // a resumable stream stays followed

    const before = sent.length;
    wait();
    expect(opens()).toBe(2);
    expect(sent.slice(before)).toEqual([
      { type: 'view.sub', subId, view: { name: 'projects' } },
      { type: 'stream.sub', subId: chatId, stream: { ...CHAT, after: 42 } }, // past the reply its last append finished, just before the one still being written
    ]);
    // The new subscription's revisions start again: its first patch is taken, not refused as older than rev 5.
    expect(socket.views.get()[subId]).toMatchObject({ status: 'ready', rev: 5 });
    say({ type: 'view.patch', subId, rev: 0, view: { name: 'projects', value: { projects: [project('after')] } } });
    expect(socket.views.get()[subId]).toEqual({ status: 'ready', rev: 0, value: { projects: [project('after')] } });

    // Attempts that never open wait longer each time, up to a bound; one that opens starts the backoff again.
    for (let attempt = 0; attempt < 8; attempt++) {
      lose();
      wait();
    }
    open();
    expect(socket.connection.get()).toBe('open');
    lose();
    expect(waits).toEqual([100, 400, 1600, 6400, 10_000, 10_000, 10_000, 10_000, 10_000, 100]);

    // Closing while waiting cancels the booked attempt.
    socket.close();
    wait();
    expect(opens()).toBe(10);
    expect(chat.at(-1)).toMatch(/^end: /);
  });

  test('a view never read keeps loading through a brief drop and shows why only after repeated failed reconnects or close()', () => {
    const { socket, lose, wait } = connect();
    const lost = { status: 'error', message: 'The connection to Relay was lost', failure: expect.objectContaining({ problem: { reason: 'relay_unreachable', detail: 'The connection to Relay was lost' } }) };
    const first = socket.subscribeView({ name: 'projects' });

    lose();
    const during = socket.subscribeView({ name: 'projectWorkflows', projectId: 'p-a' });
    expect(socket.views.get()).toEqual({ [first]: { status: 'loading' }, [during]: { status: 'loading' } });
    wait();
    lose();
    expect(socket.views.get()[first]).toEqual({ status: 'loading' });
    wait();
    lose();
    expect(socket.views.get()).toEqual({ [first]: lost, [during]: lost });
    const later = socket.subscribeView({ name: 'projectWorkflows', projectId: 'p-b' });
    expect(socket.views.get()[later]).toEqual(lost);

    const closing = connect();
    const subId = closing.socket.subscribeView({ name: 'projects' });
    closing.socket.close();
    expect(closing.socket.views.get()[subId]).toEqual(lost);
  });

  test('a handshake that never opens is given up after 8 s and tried again; one that opened is not', () => {
    const { open, stall, opens } = connect();
    stall();
    expect(opens()).toBe(2);
    open();
    stall();
    expect(opens()).toBe(2);
  });

  test('a wake starts the backoff again, whether it reconnects a waiting socket or its ping of an open one goes unanswered', () => {
    const { socket, open, lose, wait, elapse, waits } = connect();
    for (let attempt = 0; attempt < 4; attempt++) {
      lose();
      wait();
    }
    lose();
    socket.wake();
    lose();
    expect(waits.at(-1)).toBe(100);

    wait();
    open();
    socket.wake();
    elapse();
    expect(waits.at(-1)).toBe(100);
  });

  test('wake() reconnects at once when waiting and is a no-op when just connecting or closed', () => {
    const { socket, sent, open, lose, wait, waits, opens } = connect();
    const subId = socket.subscribeView({ name: 'projects' });

    // While connecting: no-op.
    const beforeConnecting = sent.length;
    socket.wake();
    expect(opens()).toBe(1);
    expect(sent).toHaveLength(beforeConnecting);

    open();

    // While waiting: cancels the retry timer and opens one connection immediately, resubscribing followed views.
    lose();
    expect(socket.connection.get()).toBe('waiting');
    expect(waits).toEqual([100]);
    const beforeWake = sent.length;
    socket.wake();
    expect(socket.connection.get()).toBe('connecting');
    expect(opens()).toBe(2);
    expect(sent.slice(beforeWake)).toEqual([{ type: 'view.sub', subId, view: { name: 'projects' } }]);

    // A second wake while connecting and the cancelled timer never open another connection.
    socket.wake();
    wait();
    expect(opens()).toBe(2);

    // While closed: no-op.
    socket.close();
    const beforeClosed = sent.length;
    socket.wake();
    expect(socket.connection.get()).toBe('closed');
    expect(opens()).toBe(2);
    expect(sent).toHaveLength(beforeClosed);
  });

  test('a wake pings an open connection: an answer keeps it, silence for 2.5 s drops it and reconnects at once, resubscribing', async () => {
    const { socket, sent, say, open, alive, elapse, opens } = connect();
    const subId = socket.subscribeView({ name: 'projects' });
    open();

    socket.wake();
    expect(sent.at(-1)).toEqual({ type: 'client.ping' });
    expect(alive()).toEqual([2_500]);
    say({ type: 'server.pong' });
    expect(alive()).toEqual([35_000]);
    expect(opens()).toBe(1);

    const call = socket.call('global.server.status', {});
    socket.wake();
    const before = sent.length;
    elapse();
    await expect(call).rejects.toMatchObject({ code: 'failed' });
    expect(opens()).toBe(2);
    expect(socket.connection.get()).toBe('connecting');
    expect(sent.slice(before)).toEqual([{ type: 'view.sub', subId, view: { name: 'projects' } }]);
  });

  test('a wake retries a handshake stalled for over 3 s; a quiet visible tab probes, a hidden one does not', () => {
    const { socket, sent, open, clock, alive, elapse, opens } = connect();

    clock.now = 3_000;
    socket.wake();
    expect(opens()).toBe(1);
    clock.now = 3_001;
    socket.wake();
    expect(opens()).toBe(2);

    open();
    socket.setVisible(false);
    expect(alive()).toEqual([]);
    socket.setVisible(true); // wakes: pings at once
    expect(alive()).toEqual([2_500]);
    socket.setVisible(false);
    expect(alive()).toEqual([]);
    socket.setVisible(true);
    open(); // any proof of life starts the quiet spell
    expect(alive()).toEqual([35_000]);

    elapse();
    expect(sent.at(-1)).toEqual({ type: 'client.ping' });
    expect(alive()).toEqual([5_000]);
    elapse();
    expect(opens()).toBe(3);

    open();
    socket.close();
    expect(alive()).toEqual([]);
  });

  test('the browser wire reports a closing socket closed when a send finds it so and no close event follows, once', () => {
    vi.useFakeTimers();
    const listeners = new Map<string, (event: object) => void>();
    class ClosingSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      readonly readyState = 2;
      addEventListener = (type: string, listener: (event: object) => void) => void listeners.set(type, listener);
    }
    vi.stubGlobal('WebSocket', ClosingSocket);
    const closed = vi.fn();
    const wire = browserWire('ws://relay.test/ws')({ opened: vi.fn(), message: vi.fn(), closed });

    wire.send('one');
    wire.send('two');
    vi.advanceTimersByTime(1_000);
    listeners.get('close')?.({ code: 1006 });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  /** Where a chat stream resumes (`after`) once its connection is lost having received `deltas` of items. */
  function resumedAt(deltas: readonly (readonly object[])[]) {
    const { socket, sent, say, lose, open, wait } = connect();
    open();
    socket.subscribeStream(CHAT, { onChunks: () => undefined, onEnd: () => undefined });
    const subId = sent.at(-1)?.['subId'];
    deltas.forEach((items, index) => say({ type: 'stream.delta', subId, seq: index + 1, stream: { name: 'chat', chunk: { items, more: false } } }));
    lose();
    wait();
    return sent.at(-1)?.['stream'];
  }
  const notice = (noticeKind: string, state: string, text = '{}') => ({ kind: 'notice', id: 5, ordinal: 5, turnId: 1, at: 2, streaming: false, noticeKind, text, state });
  const asked = (ordinal: number) => ({ kind: 'user_message', id: ordinal, ordinal, turnId: 2, at: 2, streaming: false, text: 'Go', source: 'owner', attachments: [] });

  test('a chat resumes before any item still open, until it settles, and before its latest owner message; one asked first resumes on its tail', () => {
    const proposal = (state: string) => notice('turn_artifact', state);

    expect(resumedAt([[proposal('pending'), asked(10), reply(11, 11, false)]])).toEqual({ ...CHAT, after: 4 }); // a settlement while away is resent
    expect(resumedAt([[proposal('pending'), asked(10), reply(11, 11, false)], [proposal('accepted')]])).toEqual({ ...CHAT, after: 9 }); // so is a retry or edit
    expect(resumedAt([[asked(0), reply(1, 1, false)]])).toEqual(CHAT); // never a negative `after`
  });

  test('a playbook run or A/B test card in flight is resent on reconnect until it settles', () => {
    const playbook = (state: string) => notice('playbook_run', state);
    const abTest = (state: string, decision: object | null) => notice('abtest_run', state, JSON.stringify({ state, decision }));
    const tail = [asked(10), reply(11, 11, false)];
    const settled = { ...CHAT, after: 9 }; // only the owner's message holds `after` back

    for (const state of ['running', 'awaiting_gate']) expect(resumedAt([[playbook(state), ...tail]])).toEqual({ ...CHAT, after: 4 });
    for (const state of ['completed', 'failed', 'stopped']) expect(resumedAt([[playbook('running'), ...tail], [playbook(state)]])).toEqual(settled);

    expect(resumedAt([[abTest('running', null), ...tail]])).toEqual({ ...CHAT, after: 4 });
    expect(resumedAt([[abTest('completed', null), ...tail]])).toEqual({ ...CHAT, after: 4 }); // finished, its winner not yet applied
    expect(resumedAt([[abTest('completed', null), ...tail], [abTest('completed', { target: 'keep', at: 3 })]])).toEqual(settled);
    expect(resumedAt([[abTest('running', null), ...tail], [abTest('failed', null)]])).toEqual(settled);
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
    say({ type: 'sub.error', subId, error: { code: 'failed', message: 'the engine stopped', reason: 'project_restarting' } });
    expect(heard).toEqual(['delta 1', 'delta 2', 'end: This project is restarting. Relay couldn’t reach the project just now.']);
  });

  test('a view the server ended keeps its readers, refuses a malformed sub.error, and a retry subscribes it afresh without stale revisions', () => {
    const { socket, sent, problems, say } = connect();
    const subId = socket.subscribeView({ name: 'projects' });
    say({ type: 'view.patch', subId, rev: 3, view: { name: 'projects', value: { projects: [project('old')] } } });
    socket.retryView(subId); // a view that has not ended is not subscribed twice
    expect(sent.filter((message) => message['type'] === 'view.sub')).toHaveLength(1);

    say({ type: 'sub.error', subId, error: { code: 'failed' } });
    expect(problems).toEqual([expect.stringMatching(/^\$\.error\.message /)]);
    expect(socket.views.get()[subId]).toMatchObject({ status: 'ready', rev: 3 });

    say({ type: 'sub.error', subId, error: { code: 'failed', message: 'The project engine stopped', reason: 'project_restarting' } });
    expect(socket.views.get()[subId]).toMatchObject({
      status: 'error', message: 'This project is restarting. Relay couldn’t reach the project just now.',
      failure: { message: 'The project engine stopped', problem: { reason: 'project_restarting' } },
    });
    say({ type: 'view.patch', subId, rev: 4, view: { name: 'projects', value: { projects: [project('late')] } } });
    expect(socket.views.get()[subId]).toMatchObject({ status: 'error' });

    socket.retryView(subId);
    expect(sent.at(-1)).toEqual({ type: 'view.sub', subId, view: { name: 'projects' } });
    expect(socket.views.get()[subId]).toEqual({ status: 'loading' });
    say({ type: 'view.patch', subId, rev: 0, view: { name: 'projects', value: { projects: [project('new')] } } });
    expect(socket.views.get()[subId]).toEqual({ status: 'ready', rev: 0, value: { projects: [project('new')] } });
  });

  test('server.lifecycle is kept in the lifecycle store, and a dropped wire does not clear it', () => {
    const { socket, say, lose, problems } = connect();
    const event = { type: 'server.lifecycle', mode: 'restarting', fromVersion: '3.3.0', toVersion: '3.3.0', startedAt: 5, fromBootId: 'boot-1' } as const;
    expect(socket.lifecycle.get()).toBeNull();

    say({ ...event, mode: 'rebooting' });
    expect(socket.lifecycle.get()).toBeNull();
    expect(problems).toHaveLength(1);

    say(event);
    lose();

    expect(socket.lifecycle.get()).toEqual(event);
  });

  test('server.toast and local toasts are deduplicated by id, bounded to 4 newest, dismissible, and validate contract', () => {
    const { socket, say, problems } = connect();
    const base = { type: 'server.toast', event: 'highSignIn', tone: 'warning', title: 'High load', body: 'CPU 95%', url: '/#/?settings=server.resources', at: 100 } as const;
    say({ ...base, id: 't1', tone: 'bad' });
    expect(socket.toasts.get()).toEqual([]);
    expect(problems).toHaveLength(1);

    say({ ...base, id: 't1' });
    say({ ...base, id: 't1' });
    expect(socket.toasts.get().map((toast) => toast.id)).toEqual(['t1']);

    socket.pushToast({ tone: 'info', title: 'L2', body: 'b2' });
    socket.pushToast({ tone: 'success', title: 'L3', body: 'b3' });
    const t4 = socket.pushToast({ tone: 'error', title: 'L4', body: 'b4' });
    say({ ...base, id: 't5' });
    expect(socket.toasts.get().map((toast) => toast.id)).toEqual(['local-1', 'local-2', t4, 't5']);

    socket.dismissToast(t4);
    expect(socket.toasts.get().map((toast) => toast.id)).toEqual(['local-1', 'local-2', 't5']);
    socket.dismissToast('missing');
    expect(socket.toasts.get()).toHaveLength(3);

    const undo = socket.pushToast({ tone: 'success', title: 'Done', body: '', action: { label: 'Undo', run: () => undefined } });
    for (const id of ['t6', 't7', 't8', 't9']) say({ ...base, id });
    expect(socket.toasts.get().map((toast) => toast.id)).toEqual([undo, 't7', 't8', 't9']);
  });
});
