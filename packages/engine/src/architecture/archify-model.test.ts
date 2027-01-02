import { afterEach, expect, test } from 'vitest';
import { mockRunner } from '../acp/fixture';
import type { SpawnRunner } from '../acp/session';
import { testEngine } from '../views/fixture';
import { createEngineExplainModel, type EngineExplainModelOptions } from './archify-model';

const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0)) await entry.remove();
});

type Update = Readonly<Record<string, unknown>>;
const said = (sessionUpdate: string, text: string): Update => ({ sessionUpdate, content: { type: 'text', text } });

/** An Architecture model over a runner in memory that answers its one prompt with `updates`. */
function model(updates: readonly Update[]) {
  const engine = testEngine();
  made.push(engine);
  const spawn: SpawnRunner = () => {
    const runner = mockRunner(7100, {
      notification: () => undefined,
      request: async (method) => {
        if (method === 'session/new') return { sessionId: 'arch-thread', configOptions: [{ id: 'model', category: 'model' }] };
        if (method !== 'session/prompt') return {};
        for (const update of updates) runner.peer.notify('session/update', { sessionId: 'arch-thread', update });
        return { stopReason: 'end_turn', usage: { inputTokens: 9, outputTokens: 4 } };
      },
    });
    return runner.child;
  };
  const snapshots = () => ({
    config: { settings: { architectureModel: { runner: 'claude', model: 'opus' } } }, workflows: null, quota: { subscriptions: null },
  }) as unknown as ReturnType<EngineExplainModelOptions['snapshots']>;
  const call = createEngineExplainModel({ conn: engine.conn, blobs: engine.blobs, projectDir: engine.dir, snapshots, spawn });
  return { call, conn: engine.conn };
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
