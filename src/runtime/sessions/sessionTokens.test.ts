import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Turn } from '../../shared/contracts/journal';
import type { RunnerAdapter, SessionSink, TurnEnd } from '../runners/RunnerAdapter';
import type { Runtime } from '../Runtime';
import { antigravityTurnTokens, SessionManager, tokensFromUsage } from './SessionManager';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

suite('Token spend recorded as each reply settles', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  setup(() => {
    world = new TestWorld();
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  /** A manager on a stub runner: each turn runs `reply` with the sink, and ends with what it returns. */
  const managerWith = (reply: (sink: SessionSink, turn: number) => Partial<TurnEnd> | void, extra: { antigravityDir?: string; runnerSessionId?: string } = {}) => {
    let turns = 0;
    return new SessionManager({
      journal: runtime.journal,
      registry: runtime.processes,
      clock: world.clock,
      log: world.log,
      antigravityDir: extra.antigravityDir,
      adapterFor: (_session, sink): RunnerAdapter => ({
        open: async () => ({ runnerSessionId: extra.runnerSessionId ?? 'stub-1', resumed: false, capabilities: { resume: true, load: false, close: true, images: false }, options: [] }),
        sendTurn: async () => ({ state: 'ended', stopReason: 'end_turn', ...(reply(sink as SessionSink, ++turns) ?? {}) }) as TurnEnd,
        stopTurn: async () => undefined,
        answerQuestion: () => false,
        setOption: async () => [],
        close: async () => undefined,
        exited: new Promise<void>(() => undefined),
      }),
    });
  };
  const tokensOf = (turn: Turn) => {
    const now = runtime.journal.getTurn(turn.id) as Turn;
    return [now.inputTokens, now.cacheReadTokens, now.outputTokens];
  };

  test('the turns table carries nullable token columns from its own migration; a turn starts with none', () => {
    const columns = runtime['core'].all<{ name: string; type: string; notnull: number }>('PRAGMA table_info(turns)').filter((column) => column.name.endsWith('_tokens'));
    assert.deepEqual(columns.map((column) => [column.name, column.type, column.notnull]), [['input_tokens', 'INTEGER', 0], ['cache_read_tokens', 'INTEGER', 0], ['output_tokens', 'INTEGER', 0], ['cache_write_tokens', 'INTEGER', 0]]);
    const session = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'generic' });
    const turn = value(runtime.journal.createTurn({ sessionId: session.id, source: 'user' }));
    assert.deepEqual(tokensOf(turn), [null, null, null]);
  });

  test('ACP token counts reported during a reply, or with its end, are recorded once it settles; none reported leaves none', async () => {
    const manager = managerWith((sink, n) => {
      if (n === 1) {
        // (the newest report during a turn is the turn's so far)
        sink.tokens?.({ sessionUpdate: 'usage_update', used: 10, size: 100, usage: { inputTokens: 5, outputTokens: 1 } });
        sink.tokens?.({ sessionUpdate: 'usage_update', used: 20, size: 100, usage: { inputTokens: 120, cachedReadTokens: 4000, outputTokens: 30 } });
        return undefined;
      }
      if (n === 2) {
        // (reported both during the turn and with its end: the end's is the turn's own figure)
        sink.tokens?.({ sessionUpdate: 'usage_update', used: 30, size: 100, usage: { inputTokens: 999, outputTokens: 999 } });
        return { usage: { input_tokens: 7, cache_read_input_tokens: 70, output_tokens: 2 } };
      }
      return undefined;
    });
    try {
      const session = value(await manager.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir }));
      const first = value(manager.send(session.id, { source: 'user', text: 'one' }));
      await manager.settled(session.id);
      const second = value(manager.send(session.id, { source: 'user', text: 'two' }));
      await manager.settled(session.id);
      const third = value(manager.send(session.id, { source: 'user', text: 'three' }));
      await manager.settled(session.id);
      assert.deepEqual(tokensOf(first), [120, 4000, 30]);
      assert.deepEqual(tokensOf(second), [7, 70, 2]);
      assert.deepEqual(tokensOf(third), [null, null, null]);
    } finally {
      await manager.closeAll();
    }
  });

  test('an Antigravity reply is read from its conversation\'s transcript once: each turn counts only its own steps', async () => {
    const root = path.join(world.dir, 'antigravity-cli');
    const logs = path.join(root, 'brain', 'conv-1', '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const file = path.join(logs, 'transcript.jsonl');
    // (lines copied from a real agy 1.5.24 transcript.jsonl, 2026-12-04, with only `content` cut short; the second
    // reply's are the same shape, renumbered)
    const real = (index: number, type: 'USER_INPUT' | 'PLANNER_RESPONSE' | 'GENERIC', tokens?: [number, number, number]) =>
      JSON.stringify(
        type === 'USER_INPUT'
          ? { step_index: index, source: 'USER_EXPLICIT', type, status: 'DONE', created_at: '2026-12-04T17:36:50Z', content: '…', truncated_fields: [] }
          : type === 'GENERIC'
            ? { step_index: index, source: 'MODEL', type, status: 'DONE', created_at: '2026-12-04T17:36:56Z', content: '…', truncated_fields: [] }
            : { step_index: index, source: 'MODEL', type, status: 'DONE', created_at: '2026-12-04T17:36:51Z', model: 'gemini-4-carbon-low', input_tokens: tokens?.[0], cache_read_tokens: tokens?.[1], output_tokens: tokens?.[2], tool_calls: [] },
      ) + '\n';
    const manager = managerWith(
      (_sink, n) => {
        if (n === 1) {
          fs.writeFileSync(file, real(0, 'USER_INPUT') + real(1, 'PLANNER_RESPONSE', [21876, 0, 124]) + real(2, 'GENERIC') + real(3, 'GENERIC') + real(4, 'PLANNER_RESPONSE', [3639, 19827, 151]) + real(5, 'GENERIC'));
        } else if (n === 2) {
          fs.appendFileSync(file, real(6, 'USER_INPUT') + real(7, 'PLANNER_RESPONSE', [31440, 23420, 200]) + '{"step_index":8,"source":"MODEL","type":"PLANN');
        }
      },
      { antigravityDir: root, runnerSessionId: 'conv-1' },
    );
    try {
      const session = value(await manager.open({ agentName: 'Coder', runnerKind: 'antigravity', cwd: world.dir }));
      const first = value(manager.send(session.id, { source: 'user', text: 'one' }));
      await manager.settled(session.id);
      const second = value(manager.send(session.id, { source: 'user', text: 'two' }));
      await manager.settled(session.id);
      // (nothing new in the transcript: nothing recorded, and nothing counted twice)
      const third = value(manager.send(session.id, { source: 'user', text: 'three' }));
      await manager.settled(session.id);
      assert.deepEqual(tokensOf(first), [25515, 19827, 275]);
      assert.deepEqual(tokensOf(second), [31440, 23420, 200]);
      assert.deepEqual(tokensOf(third), [null, null, null]);
    } finally {
      await manager.closeAll();
    }
  });

  test('an Antigravity conversation with no transcript, or another AI tool, records nothing and says nothing', async () => {
    const manager = managerWith(() => undefined, { antigravityDir: path.join(world.dir, 'none'), runnerSessionId: 'conv-missing' });
    try {
      const session = value(await manager.open({ agentName: 'Coder', runnerKind: 'antigravity', cwd: world.dir }));
      const turn = value(manager.send(session.id, { source: 'user', text: 'one' }));
      await manager.settled(session.id);
      assert.deepEqual(tokensOf(turn), [null, null, null]);
      assert.equal(world.warnings('turn.tokens_unread').length, 0);
    } finally {
      await manager.closeAll();
    }
  });

  test('token counts are read from ACP usage shapes and an Antigravity transcript without double counting', () => {
    assert.deepEqual(tokensFromUsage({ inputTokens: 3, outputTokens: 2, cachedReadTokens: 1 }), { input: 3, cacheRead: 1, output: 2 });
    assert.deepEqual(tokensFromUsage({ usage: { input_tokens: 3, cache_read_tokens: 4 } }), { input: 3, cacheRead: 4, output: 0 });
    // cache writes arrive as their own figure; where none is sent the field is absent, not 0
    assert.deepEqual(tokensFromUsage({ inputTokens: 3, outputTokens: 2, cachedWriteTokens: 7 }), { input: 3, cacheRead: 0, cacheWrite: 7, output: 2 });
    assert.deepEqual(tokensFromUsage({ usage: { input_tokens: 3, cache_creation_input_tokens: 5 } }), { input: 3, cacheRead: 0, cacheWrite: 5, output: 0 });
    assert.equal('cacheWrite' in (tokensFromUsage({ inputTokens: 3 }) ?? {}), false);
    assert.equal(tokensFromUsage({ used: 1, size: 2 }), undefined);
    assert.equal(tokensFromUsage(null), undefined);
    const text = [
      { step_index: 0, type: 'USER_INPUT' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 10, cache_read_tokens: 0, output_tokens: 1 },
      { step_index: 2, type: 'USER_INPUT' },
      { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 5, cache_read_tokens: 50, output_tokens: 2 },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');
    // (first seen: only the steps after the owner's last message)
    assert.deepEqual(antigravityTurnTokens(text, undefined), { tokens: { input: 5, cacheRead: 50, output: 2 }, last: 3 });
    assert.deepEqual(antigravityTurnTokens(text, 0), { tokens: { input: 15, cacheRead: 50, output: 3 }, last: 3 });
    assert.deepEqual(antigravityTurnTokens(text, 3), { tokens: undefined, last: 3 });
  });
});
