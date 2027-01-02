import { ADAPTER_CAPABILITIES, DEFAULT_WORKFLOW_TEMPLATES, type EngineToServer, type RpcOutput, type ServerLifecycle, type ServerToEngine, type SessionId, type ViewPatch, viewPatch } from '@relay-v3/contract';
import { openGlobalStore, snoozeTimer } from '@relay-v3/storage';
import { createServer, IncomingMessage, request, type Server } from 'node:http';
import { connect, Socket, type AddressInfo } from 'node:net';
import { Duplex } from 'node:stream';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { localProvider, type AuthProvider } from '../../src/auth/provider';
import { guardedUpgrade } from '../../src/index';
import { type PolledView } from '../../src/ws/server-view';
import { readLiveJobs, readOverruled } from '../../src/ws/fleet-work';
import { PreviewManager } from '../../src/previews/manager';
import { previewServices } from '../../src/previews/served';
import { Multiplexer } from '../../src/ws/multiplexer';
import { type ProjectServices, pullSummaryProject, pullSummaryView } from '../../src/ws/project-served';
import { PolledViewService } from '../../src/ws/server-view';
import { acceptWebSocket } from '../../src/ws/socket';
import { systemViews } from '../../src/ws/system-views';
import { workflowServices } from '../../src/ws/workflows-served';
import { setImmediate as nextTurn } from 'node:timers/promises';

const SESSION = '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9' as SessionId;

/** A host whose engines are always awake: what the server sends them lands in `sent`; `held` counts live holds. */
function host(project: ProjectServices = { rpcs: {}, views: {}, streams: {} }, server?: PolledViewService<'server'>) {
  const clock = { now: 1_000 };
  const sent: [string, ServerToEngine][] = [];
  const holds = { held: 0 };
  const workflows = { value: [] as unknown[] };
  const projects = { value: [] as unknown[] };
  const link = { up: true };
  const mux = new Multiplexer({
    global: { 'global.workflows.list': async () => ({ workflows: [] }) },
    engines: {
      hold: async () => {
        holds.held++;
        return () => void holds.held--;
      },
      send: (projectId, message) => {
        sent.push([projectId, message]);
        return link.up;
      },
    },
    readView: (name) => (name === 'projects' ? { name, value: { projects: projects.value } } : { name, value: { workflows: workflows.value } }) as ViewPatch['view'],
    project,
    ...(server ? { polled: { server } } : {}),
    now: () => clock.now,
  });
  /** One browser tab: what it receives lands in `got`. */
  const tab = () => {
    const got: Record<string, unknown>[] = [];
    const socket = mux.connect({ isLocal: true, send: (text) => void got.push(JSON.parse(text) as Record<string, unknown>), close: () => undefined });
    return { got, say: (message: object) => socket.message(JSON.stringify(message)), close: socket.closed };
  };
  const engine = (projectId: string, message: EngineToServer) => mux.fromEngine(projectId, message);
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { mux, clock, sent, link, holds, workflows, projects, tab, engine, settle };
}

const chatDelta = (subId: string, seq: number): EngineToServer => ({
  type: 'stream.delta',
  subId,
  seq,
  stream: { name: 'chat', chunk: { items: [], more: false } },
});

test('a stream delta reaches only its subscriber until unsubscribed or closed, and a ping is answered on its own socket', async () => {
  const { sent, holds, tab, engine, settle } = host();
  const a = tab();
  const b = tab();
  a.say({ type: 'stream.sub', subId: 'chat', stream: { name: 'chat', projectId: 'p-a', sessionId: SESSION } });
  b.say({ type: 'view.sub', subId: 'plan', view: { name: 'plan', projectId: 'p-b' } });
  await settle();

  const [toEngine] = sent.filter(([, message]) => message.type === 'stream.sub');
  const engineSubId = (toEngine?.[1] as { subId: string }).subId;
  engine('p-a', chatDelta(engineSubId, 1));
  // the same id from another project's engine is not this subscription
  engine('p-b', chatDelta(engineSubId, 2));

  expect(a.got).toEqual([{ ...chatDelta('chat', 1) }]);
  expect(b.got).toEqual([]);

  a.say({ type: 'stream.unsub', subId: 'chat' });
  engine('p-a', chatDelta(engineSubId, 3));
  expect(a.got).toHaveLength(1);
  expect(sent.at(-1)).toEqual(['p-a', { type: 'stream.unsub', subId: engineSubId }]);

  // closing a tab ends its subscriptions too, and the engines are no longer held for it
  b.close();
  expect(sent.at(-1)).toEqual(['p-b', { type: 'view.unsub', subId: expect.any(String) }]);
  expect(holds.held).toBe(0);

  {
    const { sent, holds, tab, engine, settle } = host();
    const a = tab();
    const b = tab();
    a.say({ type: 'stream.sub', subId: 'chat', stream: { name: 'chat', projectId: 'p-a', sessionId: SESSION } });
    await settle();

    a.say({ type: 'client.ping' });
    expect(a.got).toEqual([{ type: 'server.pong' }]);
    expect(b.got).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(holds.held).toBe(1);
    engine('p-a', chatDelta((sent[0]?.[1] as { subId: string }).subId, 1));
    expect(a.got.at(-1)).toEqual(chatDelta('chat', 1));
  }
});

test('a project call is relayed under a server call id and answered to the calling tab with its own id', async () => {
  const { sent, holds, tab, engine, settle } = host();
  const a = tab();
  const b = tab();
  a.say({ type: 'rpc.call', callId: 7, projectId: 'p-a', call: { name: 'roadmap.get', input: {} } });
  b.say({ type: 'rpc.call', callId: 7, call: { name: 'global.workflows.list', input: {} } });
  await settle();

  const relayed = sent[0]?.[1] as Extract<ServerToEngine, { type: 'rpc.call' }>;
  expect(holds.held).toBe(1);
  engine('p-a', { type: 'rpc.error', callId: relayed.callId, error: { code: 'notFound', message: 'gone' } });

  expect(a.got).toEqual([{ type: 'rpc.error', callId: 7, error: { code: 'notFound', message: 'gone' } }]);
  expect(b.got).toEqual([{ type: 'rpc.answer', callId: 7, answer: { name: 'global.workflows.list', output: { workflows: [] } } }]);
  expect(holds.held).toBe(0);
});

test('a server-made call holds the engine until it answers, and rejects on refusal, engine stop, send failure or timeout', async () => {
  const { mux, sent, holds, engine, settle } = host();
  const result = { sessionId: SESSION, screenshotPath: null, messageSent: true };
  const input = { kind: 'console', fromLine: 1, toLine: 1, lines: ['x'], tag: 'note', note: '' } as const;
  const call = (): Extract<ServerToEngine, { type: 'rpc.call' }> => sent.at(-1)?.[1] as Extract<ServerToEngine, { type: 'rpc.call' }>;

  const answered = mux.callEngine('p-a', 'preview.annotate', input);
  await settle();
  expect(call()).toMatchObject({ call: { name: 'preview.annotate', input } });
  expect(holds.held).toBe(1);
  engine('p-a', { type: 'rpc.answer', callId: call().callId, answer: { name: 'preview.annotate', output: result } });
  await expect(answered).resolves.toEqual(result);
  expect(holds.held).toBe(0);

  const refused = mux.callEngine('p-a', 'preview.annotate', input);
  await settle();
  engine('p-a', { type: 'rpc.error', callId: call().callId, error: { code: 'invalid', message: 'No pins' } });
  await expect(refused).rejects.toMatchObject({ code: 'invalid', message: 'No pins' });

  const reasoned = mux.callEngine('p-a', 'preview.annotate', input);
  await settle();
  engine('p-a', { type: 'rpc.error', callId: call().callId, error: { code: 'failed', message: 'x', reason: 'step_needs_model', params: { step: 'Build' }, detail: 'raw' } });
  await expect(reasoned).rejects.toMatchObject({ code: 'failed', problem: { reason: 'step_needs_model', params: { step: 'Build' }, detail: 'raw' } });

  const stopped = mux.callEngine('p-a', 'preview.annotate', input);
  await settle();
  mux.engineStopped('p-a');
  await expect(stopped).rejects.toMatchObject({ code: 'failed', message: 'The project engine stopped' });
  expect(holds.held).toBe(0);

  {
    const input = { kind: 'console', fromLine: 1, toLine: 1, lines: ['x'], tag: 'note', note: '' } as const;
    const { mux, holds, link } = host();

    link.up = false;
    await expect(mux.callEngine('p-a', 'preview.annotate', input)).rejects.toMatchObject({ code: 'failed', message: 'preview.annotate could not be sent to the project engine' });
    expect(holds.held).toBe(0);

    link.up = true;
    vi.useFakeTimers();
    try {
      const unanswered = expect(mux.callEngine('p-a', 'preview.annotate', input)).rejects.toMatchObject({ code: 'failed', message: 'The project engine did not answer preview.annotate in time', problem: { reason: 'project_slow' } });
      await vi.advanceTimersByTimeAsync(60_000);
      await unanswered;
      expect(holds.held).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }
});

test('a call or subscription that cannot reach the engine is answered with an error and leaves nothing behind', async () => {
  const { holds, link, sent, tab, engine, settle } = host();
  const a = tab();
  link.up = false;
  a.say({ type: 'rpc.call', callId: 7, projectId: 'p-a', call: { name: 'roadmap.get', input: {} } });
  await settle();

  const error = { code: 'failed', message: 'roadmap.get could not be sent to the project engine', reason: 'project_restarting' };
  expect(a.got).toEqual([{ type: 'rpc.error', callId: 7, error }]);
  expect(holds.held).toBe(0);
  // nothing is left pending: a late answer under the server's call id reaches nobody
  const relayed = sent[0]?.[1] as Extract<ServerToEngine, { type: 'rpc.call' }>;
  engine('p-a', { type: 'rpc.error', callId: relayed.callId, error: { code: 'notFound', message: 'late' } });
  expect(a.got).toHaveLength(1);

  {
    const { mux, holds, link, sent, tab, engine, settle } = host();
    const a = tab();
    link.up = false;
    a.say({ type: 'stream.sub', subId: 'chat', stream: { name: 'chat', projectId: 'p-a', sessionId: SESSION } });
    await settle();

    const error = { code: 'failed', message: 'stream.sub could not be sent to the project engine', reason: 'project_restarting' };
    expect(a.got).toEqual([{ type: 'sub.error', subId: 'chat', error }]);
    expect(holds.held).toBe(0);
    engine('p-a', chatDelta((sent[0]?.[1] as { subId: string }).subId, 1));
    mux.engineStopped('p-a');
    a.close();
    expect(a.got).toHaveLength(1);
    expect(sent).toHaveLength(1);
  }
});

test('when an engine stops, its pending call is answered, its subscription ended, its holds released, and /all re-read', async () => {
  const { mux, sent, holds, projects, tab, engine, settle } = host();
  const a = tab();
  a.say({ type: 'view.sub', subId: 'all', view: { name: 'projects' } });
  a.say({ type: 'rpc.call', callId: 1, projectId: 'p-a', call: { name: 'roadmap.get', input: {} } });
  a.say({ type: 'stream.sub', subId: 'chat', stream: { name: 'chat', projectId: 'p-a', sessionId: SESSION } });
  await settle();
  expect(holds.held).toBe(2);

  projects.value = [{ projectId: 'p-a', engine: 'cold' }];
  mux.engineStopped('p-a');
  await settle();

  const error = { code: 'failed', message: 'The project engine stopped', reason: 'project_restarting' };
  expect(a.got.slice(1)).toEqual([
    { type: 'rpc.error', callId: 1, error },
    { type: 'sub.error', subId: 'chat', error },
    { type: 'view.patch', subId: 'all', rev: 1, view: { name: 'projects', value: { projects: projects.value } } },
  ]);
  expect(holds.held).toBe(0);
  // what the dead engine still had in flight reaches nobody
  const [, chatSub] = sent.find(([, message]) => message.type === 'stream.sub') ?? [];
  engine('p-a', chatDelta((chatSub as { subId: string }).subId, 1));
  expect(a.got).toHaveLength(4);
});

/**
 * A real `PreviewManager` on an in-memory `global.db` (projects `p-a`, `p-b`) with a fake in-process adapter, behind
 * the multiplexer as main wires it: `previews` row changes re-read the `preview` view. Log polls tick only when told;
 * an adapter start finishes only when released, as a real launch takes time.
 */
function previewHost() {
  const { conn, store } = openGlobalStore(':memory:', () => 1_000);
  store.projects.add({ id: 'p-a', name: 'A', path: '/projects/a', position: 0 });
  store.projects.add({ id: 'p-b', name: 'B', path: '/projects/b', position: 1 });
  const states = new Map<string, 'stopped' | 'running'>();
  const logs: string[] = [];
  const launches: (() => void)[] = [];
  const release = () => launches.splice(0).forEach((launched) => launched());
  const shown = async (projectId: string) => ({ state: states.get(projectId) ?? ('stopped' as const), services: [] });
  const adapter = {
    kind: 'web-process' as const,
    ...ADAPTER_CAPABILITIES['web-process'],
    start: async (projectId: string) => {
      await new Promise<void>((launched) => launches.push(launched));
      states.set(projectId, 'running');
      return shown(projectId);
    },
    stop: async (projectId: string) => (states.set(projectId, 'stopped'), shown(projectId)),
    status: shown,
    refresh: shown,
    logs: async (key: string) => ({ lines: key === 'p-a' ? [...logs] : ['workspace'] }),
    snapshot: async () => ({ url: '/', snapshot: '' }),
    exec: async () => ({ exitCode: 0, output: '' }),
    upstream: async () => null,
  };
  const feature = { branch: 'feature', path: '/projects/a-feature' };
  const manager = new PreviewManager({
    store,
    adapters: [adapter],
    targets: async (folder) => [{ branch: 'main', path: folder }, feature],
    headCommit: async () => null,
    domain: null,
    idleMs: 60_000,
    now: () => 1_000,
    onConfigChanged: (id): void => served.mux.previewConfigChanged(id),
    onSourceChanged: (key): void => served.mux.projectChanged('preview', key),
  });
  const ticks = new Set<() => void>();
  const served = host(previewServices(manager, (_ms, run) => (ticks.add(run), () => void ticks.delete(run))));
  conn.onChange(({ table, entityId }) => {
    if (table === 'previews') served.mux.projectChanged('preview', String(entityId));
  });
  const tick = () => ticks.forEach((run) => run());
  return { ...served, logs, feature, ticks, tick, release };
}

const DEV = { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev' }] };
const answerOf = (got: Record<string, unknown>[], callId: number) => got.find((message) => message['callId'] === callId);

test('preview views, calls and logs are served with every engine cold, and a workspace stays separate from main', async () => {
  const { sent, holds, tab, feature, settle, release } = previewHost();
  const a = tab();
  a.say({ type: 'view.sub', subId: 'pv', view: { name: 'preview', projectId: 'p-a' } });
  await settle();
  expect(a.got).toEqual([{ type: 'view.patch', subId: 'pv', rev: 0, view: { name: 'preview', value: expect.objectContaining({ state: 'stopped', pinned: false, target: null }) } }]);

  a.say({ type: 'rpc.call', callId: 1, projectId: 'p-a', call: { name: 'preview.configure', input: { config: DEV, startNew: false } } });
  a.say({ type: 'rpc.call', callId: 2, projectId: 'p-a', call: { name: 'preview.control', input: { action: 'pin', pinned: true } } });
  await settle();
  a.say({ type: 'rpc.call', callId: 3, projectId: 'p-a', call: { name: 'preview.control', input: { action: 'start', target: feature } } });
  await settle();
  await settle();
  const patches = () => a.got.filter((message) => message['type'] === 'view.patch') as ViewPatch[];
  const states = () => patches().map((patch) => (patch.view.value as { state: string }).state);
  // the adapter has not answered yet: the preview stays starting however often it is read
  expect(states().at(-1)).toBe('starting');

  release();
  await settle();
  await settle();
  expect(patches().map((patch) => patch.rev)).toEqual(patches().map((_, index) => index));
  expect(states()).toEqual(['stopped', 'stopped', 'starting', 'running']);
  expect(patches().at(-1)?.view).toEqual({ name: 'preview', value: expect.objectContaining({ state: 'running', pinned: true, target: feature, url: '/preview/p-a/' }) });
  expect(answerOf(a.got, 3)).toEqual({ type: 'rpc.answer', callId: 3, answer: { name: 'preview.control', output: { ok: true } } });
  // nothing woke or reached an engine
  expect(sent).toEqual([]);
  expect(holds.held).toBe(0);

  // unsubscribed: a later change reaches nobody
  a.say({ type: 'view.unsub', subId: 'pv' });
  a.say({ type: 'rpc.call', callId: 4, projectId: 'p-a', call: { name: 'preview.control', input: { action: 'stop' } } });
  await settle();
  expect(patches()).toHaveLength(4);

  {
    const { sent, holds, tab, logs, ticks, tick, settle } = previewHost();
    const a = tab();
    logs.push('one', 'two');
    a.say({ type: 'rpc.call', callId: 1, projectId: 'p-a', call: { name: 'preview.logs', input: {} } });
    a.say({ type: 'rpc.call', callId: 2, projectId: 'p-a', call: { name: 'preview.status', input: {} } });
    a.say({ type: 'rpc.call', callId: 4, projectId: 'nope', call: { name: 'preview.status', input: {} } });
    a.say({ type: 'rpc.call', callId: 5, projectId: 'p-a', call: { name: 'preview.configure', input: { config: DEV, startNew: false } } });
    a.say({ type: 'stream.sub', subId: 'log', stream: { name: 'previewLog', projectId: 'p-a' } });
    await settle();

    expect(answerOf(a.got, 1)).toEqual({ type: 'rpc.answer', callId: 1, answer: { name: 'preview.logs', output: { lines: ['one', 'two'] } } });
    expect(answerOf(a.got, 2)).toMatchObject({ type: 'rpc.answer', answer: { name: 'preview.status', output: { state: 'stopped' } } });
    expect(answerOf(a.got, 4)).toMatchObject({ type: 'rpc.error', error: { code: 'notFound' } });
    expect(answerOf(a.got, 5)).toEqual({ type: 'rpc.answer', callId: 5, answer: { name: 'preview.configure', output: { ok: true } } });
    expect(sent).toEqual([]);
    expect(holds.held).toBe(0);

    const deltas = () => a.got.filter((message) => message['type'] === 'stream.delta');
    const delta = (seq: number, lines: string[]) => ({ type: 'stream.delta', subId: 'log', seq, stream: { name: 'previewLog', chunk: { lines } } });
    expect(deltas()).toEqual([delta(1, ['one', 'two'])]);

    tick();
    await settle();
    expect(deltas()).toHaveLength(1); // nothing new: nothing sent

    logs.push('three', 'four');
    logs.shift(); // the tail window moved on
    tick();
    await settle();
    expect(deltas()).toEqual([delta(1, ['one', 'two']), delta(2, ['three', 'four'])]);

    a.say({ type: 'stream.unsub', subId: 'log' });
    expect(ticks.size).toBe(0);
  }

  {
    const { tab, settle } = previewHost();
    const a = tab();
    const slot = { projectId: 'p-a', sessionId: SESSION };
    a.say({ type: 'view.sub', subId: 'main', view: { name: 'preview', projectId: 'p-a' } });
    a.say({ type: 'view.sub', subId: 'work', view: { name: 'preview', ...slot } });
    await settle();
    a.got.length = 0;
    a.say({ type: 'rpc.call', callId: 1, projectId: 'p-a', call: { name: 'preview.control', input: { action: 'pin', pinned: true, sessionId: SESSION } } });
    await settle();
    a.say({ type: 'rpc.call', callId: 2, projectId: 'p-a', call: { name: 'preview.status', input: { sessionId: SESSION } } });
    a.say({ type: 'stream.sub', subId: 'log', stream: { name: 'previewLog', ...slot } });
    await settle();
    expect(a.got.filter((item) => item['type'] === 'view.patch')).toMatchObject([{ subId: 'work', rev: 1, view: { value: { pinned: true } } }]);
    expect(answerOf(a.got, 2)).toMatchObject({ answer: { output: { pinned: true } } });
    expect(a.got.find((item) => item['subId'] === 'log')).toMatchObject({ stream: { chunk: { lines: ['workspace'] } } });
  }
});

test('projectWorkflows is read from global.db with every engine cold, refuses an unknown project, and is re-sent only to followers whose list changed', async () => {
  const { conn, store } = openGlobalStore(':memory:', () => 1_000);
  store.projects.add({ id: 'p-a', name: 'A', path: '/projects/a', position: 0 });
  store.projects.add({ id: 'p-b', name: 'B', path: '/projects/b', position: 1 });
  store.workflows.seedDefaults();
  const { mux, sent, holds, tab, settle } = host({ rpcs: {}, streams: {}, ...workflowServices(store) });
  conn.onChange(({ table }) => {
    if (table === 'workflows') mux.projectChangedAll('projectWorkflows');
  });
  const a = tab();
  const b = tab();
  const unknown = tab();
  a.say({ type: 'view.sub', subId: 'w', view: { name: 'projectWorkflows', projectId: 'p-a' } });
  b.say({ type: 'view.sub', subId: 'w', view: { name: 'projectWorkflows', projectId: 'p-b' } });
  unknown.say({ type: 'view.sub', subId: 'w', view: { name: 'projectWorkflows', projectId: 'nope' } });
  await settle();

  expect(a.got).toEqual([{ type: 'view.patch', subId: 'w', rev: 0, view: { name: 'projectWorkflows', value: { workflows: store.workflows.list('p-a') } } }]);
  expect(unknown.got).toEqual([{ type: 'sub.error', subId: 'w', error: { code: 'notFound', message: 'No project nope' } }]);
  expect(sent).toEqual([]);
  expect(holds.held).toBe(0);

  // an override for p-a alone: p-b's list, serialised, is unchanged and so is not re-sent
  store.workflows.save({ ...DEFAULT_WORKFLOW_TEMPLATES.feature, title: 'Mine' }, 'p-a');
  await settle();

  expect(a.got.at(-1)).toMatchObject({ type: 'view.patch', rev: 1, view: { name: 'projectWorkflows' } });
  expect(a.got).toHaveLength(2);
  expect(b.got).toHaveLength(1);
  expect(sent).toEqual([]);
  expect(holds.held).toBe(0);
});

test('server.lifecycle reaches every open tab, is replayed to one that connects within 45 s, and not after, nor to a tab that left', () => {
  const h = host();
  const open = h.tab();
  const left = h.tab();
  left.close();
  const event: ServerLifecycle = { type: 'server.lifecycle', mode: 'updating', fromVersion: '3.3.0', toVersion: '3.4.0', startedAt: 1_000, fromBootId: 'boot-1' };

  h.mux.broadcastLifecycle(event);
  h.clock.now += 45_000;
  const joined = h.tab();
  h.clock.now += 1;
  const late = h.tab();

  expect(open.got).toEqual([event]);
  expect(left.got).toEqual([]);
  expect(joined.got).toEqual([event]);
  expect(late.got).toEqual([]);
});

test('rotating access or signing out closes only the remote sockets, or only that session\'s', () => {
  const { mux } = host();
  const closed: [string, number | undefined, string | undefined][] = [];
  const peer = (name: string, isLocal: boolean) => mux.connect({ isLocal, send: () => undefined, close: (code, reason) => void closed.push([name, code, reason]) });
  peer('here', true);
  peer('there', false);
  mux.disconnectRemote(4401, 'Access token rotated');
  expect(closed).toEqual([['there', 4401, 'Access token rotated']]);

  {
    const { mux } = host();
    const closed: string[] = [];
    const peer = (name: string, sessionId?: string) => mux.connect({ isLocal: false, send: () => undefined, close: () => void closed.push(name) }, sessionId);
    peer('out', 'a');
    peer('other', 'b');
    peer('bearer');
    mux.disconnectSession('a', 4401, 'Signed out');
    expect(closed).toEqual(['out']);
  }
});

function upgradeRequest() {
  const req = new IncomingMessage(new Socket());
  req.headers = { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };
  return req;
}

test('a terminal snapshot, fully escaped 2 MiB file and following message drain in order', () => {
  const snapshot = Buffer.alloc(1024 * 1024).toString('base64');
  const output = { files: [{ path: 'file', content: '\0'.repeat(2 * 1024 * 1024) }] } satisfies RpcOutput<'chat.files'>;
  const reply = JSON.stringify({ type: 'rpc.answer', callId: 1, answer: { name: 'chat.files', output } });
  const writes: Buffer[] = [];
  let drain: (() => void) | undefined;
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _, done) {
      writes.push(chunk);
      if (chunk.length === snapshot.length || chunk.length === reply.length) drain = done;
      else done();
    },
  });
  acceptWebSocket(upgradeRequest(), socket, Buffer.alloc(0), peer => {
    peer.send(snapshot);
    peer.send(reply);
    peer.send('next');
    return { message() {}, closed() {} };
  });
  try {
    expect(socket.destroyed).toBe(false);
    expect(writes.at(-1)?.toString()).toBe(snapshot);
    drain?.();
    expect(writes.at(-1)?.toString()).toBe(reply);
    drain?.();
    expect(writes.at(-1)?.toString()).toBe('next');
  } finally {
    socket.destroy();
  }
});

test('a stalled socket can queue a full terminal snapshot but is disconnected before output grows unbounded', async () => {
  const { mux, sent, holds, engine, settle } = host();
  // Withhold the write callback so no bytes ever drain.
  const socket = new Duplex({ read() {}, write() {} });
  acceptWebSocket(upgradeRequest(), socket, Buffer.alloc(0), peer => {
    const client = mux.connect(peer);
    client.message(JSON.stringify({ type: 'stream.sub', subId: 'shell', stream: { name: 'terminal', projectId: 'p' } }));
    return client;
  });
  await settle();
  const sub = sent[0]?.[1];
  if (sub?.type !== 'stream.sub') throw new Error('Missing terminal subscription');
  const send = (seq: number, base64: string) => engine('p', {
    type: 'stream.delta', subId: sub.subId, seq,
    stream: { name: 'terminal', chunk: { snapshot: seq === 1, running: true, base64 } },
  });
  send(1, Buffer.alloc(1024 * 1024).toString('base64'));
  expect(socket.destroyed).toBe(false);
  const chunk = Buffer.alloc(65_536).toString('base64');
  for (let seq = 2; seq <= 100 && !socket.destroyed; seq++) send(seq, chunk);
  expect(socket.destroyed).toBe(true);
  expect(holds.held).toBe(0);
  expect(sent.at(-1)).toEqual(['p', { type: 'stream.unsub', subId: sub.subId }]);
});

test('the global Inbox is served with every engine asleep, and one timer brings each snoozed item back when due', async () => {
  vi.useFakeTimers({ now: 1_000 });
  const { store } = openGlobalStore(':memory:');
  store.projects.add({ id: 'p-a', name: 'A', path: '/projects/a', position: 0 });
  const later = (entityId: string, snoozedUntil: number) => ({
    kind: 'slice', entityId, occurrence: 'o', title: entityId, subtitle: '', occurredAt: 1, readAt: null, snoozedUntil, metaJson: null, priority: 'high' as const,
    badge: 'Held build', canDismiss: false, canSnooze: true, actions: [{ verb: 'open' as const, label: 'Open build' }], alertKey: 'highHeldBuild' as const,
  });
  store.inboxHead.replace('p-a', [later('first', 2_000), later('second', 5_000)], { high: 0 }, 1_000);
  const hold = vi.fn();
  const mux = new Multiplexer({
    global: {}, engines: { hold, send: () => true }, project: { rpcs: {}, views: {}, streams: {} },
    readView: systemViews(store, () => 'cold'),
  });
  const timer = snoozeTimer(store.inboxHead, () => mux.changed('globalInbox'));
  timer.arm();
  const got: { view: { value: { projects: { counts: { high: number }; items: { entityId: string }[] }[] } } }[] = [];
  mux.connect({ isLocal: true, send: (text) => void got.push(JSON.parse(text) as (typeof got)[number]), close: () => undefined })
    .message(JSON.stringify({ type: 'view.sub', subId: 'i', view: { name: 'globalInbox' } }));
  const shown = () => got.at(-1)?.view.value.projects.map((head) => [head.counts.high, head.items.map((item) => item.entityId)]);

  expect(shown()).toEqual([[0, []]]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(shown()).toEqual([[1, ['first']]]);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(shown()).toEqual([[2, expect.arrayContaining(['first', 'second'])]]);
  expect(hold).not.toHaveBeenCalled();
  timer.close();
  // an engine's last report during shutdown must not bring the timer back
  store.inboxHead.replace('p-a', [later('third', 9_000)], { high: 0 }, 5_000);
  timer.arm();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('project-served', () => {
  test('host-pr-summary-view shares cold reads, skips unchanged polls and follows recovery until the last browser closes', async ({ onTestFinished }) => {
    let now = 1000;
    const { conn, store } = openGlobalStore(':memory:', () => now);
    onTestFinished(() => conn.db.close());
    const projectId = 'p';
    store.projects.add({ id: projectId, name: 'P', path: '/p', position: 0 });
    const pulls = store.githubPulls;
    const pullSummary = vi.fn(pullSummaryView(conn, store));
    const engines = { hold: vi.fn(), send: vi.fn() };
    const mux = new Multiplexer({
      global: {}, engines, readView: () => { throw new Error('Unexpected system view'); },
      project: { views: { pullSummary }, rpcs: {}, streams: {} },
    });
    const stop = conn.onChange(({ table, entityId }) => {
      const id = pullSummaryProject(table, entityId);
      if (id !== undefined) mux.projectChanged('pullSummary', id);
    });
    onTestFinished(stop);
    function follow() {
      const patches: ViewPatch[] = [];
      const socket = mux.connect({
        isLocal: true, close: () => undefined,
        send: text => { patches.push(viewPatch.parse(JSON.parse(text))); },
      });
      socket.message(JSON.stringify({ type: 'view.sub', subId: 'work', view: { name: 'pullSummary', projectId } }));
      return { patches, close: socket.closed };
    }
    const a = follow();
    const b = follow();
    await nextTurn();
    expect(pullSummary).toHaveBeenCalledTimes(1);
    expect(a.patches[0]?.view.value).toEqual({ repo: null, partial: false, pulls: [] });

    pulls.setProjectRepo(projectId, 'o/r');
    await nextTurn();
    expect(a.patches.at(-1)?.view.value).toEqual({ repo: 'o/r', partial: false, pulls: [] });
    pulls.syncProjectPulls(projectId, [{
      repo: 'o/r', prNumber: 7, prKind: 'milestone', localId: 'm', title: 'Change', branch: 'branch', url: 'https://github.com/o/r/pull/7',
    }]);
    await nextTurn();
    expect(a.patches.at(-1)?.view.value).toMatchObject({ pulls: [{ prNumber: 7, state: null }] });

    const observe = (state: string) => pulls.recordObservation(projectId, 7, {
      headSha: 'abc', ci: 'failure', conflict: null, review: null, summary: { state, detail: 'private' }, nextAt: now,
    });
    observe('OPEN');
    await nextTurn();
    const open = a.patches.at(-1)?.view.value;
    expect(open).toMatchObject({ pulls: [{ state: 'OPEN', stale: false, ciFailed: true }] });
    now++;
    observe('OPEN');
    mux.projectChanged('pullSummary', projectId);
    await nextTurn();
    expect(a.patches).toHaveLength(4);

    pulls.recordFailure(pulls.listDue(now, 1)[0]!, now);
    await nextTurn();
    expect(a.patches.at(-1)?.view.value).toMatchObject({ pulls: [{ state: 'OPEN', stale: true }] });
    observe('OPEN');
    await nextTurn();
    expect(a.patches.at(-1)).toMatchObject({ rev: 5, view: { value: open } });
    expect(b.patches).toEqual(a.patches);

    a.close();
    observe('MERGED');
    await nextTurn();
    expect(a.patches).toHaveLength(6);
    expect(b.patches.at(-1)?.view.value).toMatchObject({ pulls: [{ state: 'MERGED' }] });
    b.close();
    pullSummary.mockClear();
    pulls.setProjectRepo(projectId, null);
    await nextTurn();
    expect(pullSummary).not.toHaveBeenCalled();
    expect(engines.hold).not.toHaveBeenCalled();
    expect(engines.send).not.toHaveBeenCalled();
  });
});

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

  test('early frames are read up to a protocol violation, and long replies arrive whole in each length form', async () => {
    const { port, got, isClosed } = await host();
    const client = connect(port, '127.0.0.1');
    const handshake = `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    client.write(Buffer.concat([Buffer.from(handshake), frame('first'), frame('unmasked', false), frame('after')]));
    await new Promise<void>((resolve) => client.on('close', () => resolve()).resume());

    expect(got).toEqual(['first']);
    expect(isClosed()).toBe(true);

    {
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
    }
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

  test('followers share one read, get only changed values, and changes during a read collapse into one more', async () => {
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

    {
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
    }
  });

  test('a failed read keeps the shown value, and the last unfollow stops the timer and ignores a late read', async () => {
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

    {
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
    }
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
