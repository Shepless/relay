import type { EngineToServer, ServerToEngine, SessionId, ViewPatch } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { Multiplexer } from './multiplexer';

const SESSION = '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9' as SessionId;

/** A host whose engines are always awake: what the server sends them lands in `sent`; `held` counts live holds. */
function host() {
  const sent: [string, ServerToEngine][] = [];
  const holds = { held: 0 };
  const workflows = { value: [] as unknown[] };
  const projects = { value: [] as unknown[] };
  const mux = new Multiplexer({
    global: { 'global.agents.list': async () => ({ agents: [] }) },
    engines: {
      hold: async () => {
        holds.held++;
        return () => void holds.held--;
      },
      send: (projectId, message) => void sent.push([projectId, message]),
    },
    readView: (name) => (name === 'projects' ? { name, value: { projects: projects.value } } : { name, value: { workflows: workflows.value } }) as ViewPatch['view'],
  });
  /** One browser tab: what it receives lands in `got`. */
  const tab = () => {
    const got: Record<string, unknown>[] = [];
    const socket = mux.connect({ send: (text) => void got.push(JSON.parse(text) as Record<string, unknown>), close: () => undefined });
    return { got, say: (message: object) => socket.message(JSON.stringify(message)), close: socket.closed };
  };
  const engine = (projectId: string, message: EngineToServer) => mux.fromEngine(projectId, message);
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { mux, sent, holds, workflows, projects, tab, engine, settle };
}

const chatDelta = (subId: string, seq: number): EngineToServer => ({
  type: 'stream.delta',
  subId,
  seq,
  stream: { name: 'chat', chunk: { turns: [], more: false } },
});

test('a stream delta reaches only the tab that subscribed, and unsubscribing stops every later delivery', async () => {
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
});

test('the workflows view is served from global.db and re-sent only to its followers when it changes', async () => {
  const { mux, workflows, tab } = host();
  const a = tab();
  const b = tab();
  a.say({ type: 'view.sub', subId: 'w', view: { name: 'workflows' } });
  expect(a.got).toEqual([{ type: 'view.patch', subId: 'w', rev: 0, view: { name: 'workflows', value: { workflows: [] } } }]);

  mux.changed('workflows');
  await Promise.resolve();
  expect(a.got).toHaveLength(1); // unchanged: nothing sent

  workflows.value = [{ slug: 'x' }];
  mux.changed('workflows');
  await Promise.resolve();
  expect(a.got.at(-1)).toMatchObject({ subId: 'w', rev: 1 });
  expect(b.got).toEqual([]);

  a.say({ type: 'view.unsub', subId: 'w' });
  workflows.value = [];
  mux.changed('workflows');
  await Promise.resolve();
  expect(a.got).toHaveLength(2);
});

test('a project call is relayed under a server call id and answered to the calling tab with its own id', async () => {
  const { sent, holds, tab, engine, settle } = host();
  const a = tab();
  const b = tab();
  a.say({ type: 'rpc.call', callId: 7, projectId: 'p-a', call: { name: 'roadmap.get', input: {} } });
  b.say({ type: 'rpc.call', callId: 7, call: { name: 'global.agents.list', input: {} } });
  await settle();

  const relayed = sent[0]?.[1] as Extract<ServerToEngine, { type: 'rpc.call' }>;
  expect(holds.held).toBe(1);
  engine('p-a', { type: 'rpc.error', callId: relayed.callId, error: { code: 'notFound', message: 'gone' } });

  expect(a.got).toEqual([{ type: 'rpc.error', callId: 7, error: { code: 'notFound', message: 'gone' } }]);
  expect(b.got).toEqual([{ type: 'rpc.answer', callId: 7, answer: { name: 'global.agents.list', output: { agents: [] } } }]);
  expect(holds.held).toBe(0);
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

  const error = { code: 'failed', message: 'The project engine stopped' };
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
