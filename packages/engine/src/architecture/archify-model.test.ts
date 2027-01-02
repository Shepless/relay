import { sweepOrphanBlobs } from '@relay-v3/storage';
import { afterEach, expect, test, vi } from 'vitest';
import { mockRunner } from '../acp/fixture';
import type { SpawnRunner } from '../acp/session';
import { BACKGROUND_OWNER, ChatReads } from '../views/chat-reads';
import { testEngine } from '../views/fixture';
import { createEngineExplainModel, type EngineExplainModelOptions } from './archify-model';

const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0)) await entry.remove();
});

type Update = Readonly<Record<string, unknown>>;
const said = (sessionUpdate: string, text: string): Update => ({ sessionUpdate, content: { type: 'text', text } });

/** An Architecture model over a runner in memory that answers its one prompt with `updates`, then ends it with `stopReason`. */
function model(updates: readonly Update[], stopReason = 'end_turn', onRequest: (method: string) => void = () => undefined) {
  const engine = testEngine();
  made.push(engine);
  const spawn: SpawnRunner = () => {
    const runner = mockRunner(7100, {
      notification: () => undefined,
      request: async (method) => {
        onRequest(method);
        if (method === 'session/new') return { sessionId: 'arch-thread', configOptions: [{ id: 'model', category: 'model' }] };
        if (method !== 'session/prompt') return {};
        for (const update of updates) runner.peer.notify('session/update', { sessionId: 'arch-thread', update });
        return { stopReason, usage: { inputTokens: 9, outputTokens: 4 } };
      },
    });
    return runner.child;
  };
  const snapshots = () => ({
    config: { settings: { architectureModel: { runner: 'claude', model: 'opus' } } }, workflows: null, quota: { subscriptions: null },
  }) as unknown as ReturnType<EngineExplainModelOptions['snapshots']>;
  const call = createEngineExplainModel({ conn: engine.conn, blobs: engine.blobs, projectDir: engine.dir, snapshots, spawn });
  return { call, conn: engine.conn, blobs: engine.blobs };
}

test.each([
  ['streamed chunks around a thought', [said('agent_message_chunk', '{"ok":'), said('agent_thought_chunk', 'hmm'), said('agent_message_chunk', 'true}')]],
  ['a complete message replacing its chunks', [said('agent_message_chunk', '{"ok"'), said('agent_message', '{"ok":true}')]],
  ['a complete assistant message', [said('assistant_message', '{"ok":true}')]],
])('arch-reads-acp-chunks: reads %s, then closes the temporary session', async (_name, updates) => {
  const { call, conn } = model(updates);
  await expect(call('Summarize')).resolves.toEqual({ ok: true, text: '{"ok":true}' });
  expect(conn.prepare("SELECT state, ended_at IS NOT NULL AS ended FROM sessions WHERE agent_name = 'Architecture'").all())
    .toEqual([{ state: 'closed', ended: 1 }]);
  expect(conn.prepare('SELECT count(*) AS n FROM items').get()).toEqual({ n: 0 });
  expect(conn.prepare('SELECT state, input_tokens AS input FROM turns').all()).toEqual([{ state: 'done', input: 9 }]);
});

const SESSIONS = "SELECT parent_session_id AS parent, state, ended_at IS NOT NULL AS ended FROM sessions WHERE agent_name = 'Architecture'";

test('arch-cleans-temp-sessions: a background turn is never listed as a chat, while it starts, runs or after', async () => {
  const during: unknown[] = [];
  const { call, conn, blobs } = model([said('agent_message_chunk', 'ok')], 'end_turn', (method) => {
    if (method === 'session/new' || method === 'session/prompt') during.push(conn.prepare(SESSIONS).all(), chats());
  });
  const chats = () => new ChatReads(conn, (hash) => blobs.read(hash)).list({ includeDone: true, archived: 'all' }).chats;
  await expect(call('Summarize')).resolves.toEqual({ ok: true, text: 'ok' });
  const hidden = [[{ parent: BACKGROUND_OWNER, state: 'open', ended: 0 }], []];
  expect(during).toEqual([...hidden, ...hidden]);
  expect(conn.prepare(SESSIONS).all()).toEqual([{ parent: BACKGROUND_OWNER, state: 'closed', ended: 1 }]);
  expect(chats()).toEqual([]);
});

test('arch-cleans-temp-sessions: a reply too long to keep inline is read whole and leaves no blob behind', async () => {
  const text = 'x'.repeat(10_000);
  const { call, conn, blobs } = model([said('agent_message_chunk', text)]);
  const stored = vi.spyOn(blobs, 'put');
  await expect(call('Summarize')).resolves.toEqual({ ok: true, text });
  expect(stored).toHaveBeenCalled();
  expect(blobs.list()).toEqual([]);
  expect(sweepOrphanBlobs(conn, blobs)).toBe(0);
});

test('arch-cleans-temp-sessions: a failed turn still closes its session and drops its transcript', async () => {
  const { call, conn } = model([said('agent_message_chunk', 'partial')], 'refusal');
  await expect(call('Summarize')).resolves.toMatchObject({ ok: false, reason: 'error' });
  expect(conn.prepare(SESSIONS).all()).toEqual([{ parent: BACKGROUND_OWNER, state: 'closed', ended: 1 }]);
  expect(conn.prepare('SELECT count(*) AS n FROM items').get()).toEqual({ n: 0 });
});
