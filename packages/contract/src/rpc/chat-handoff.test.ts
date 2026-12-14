import { expect, test } from 'vitest';
import { RPC_CATALOG } from '../index';

const ITEM = { id: 1, ordinal: 1, turnId: 2, at: 3, streaming: false, kind: 'model_switch', fromRunner: 'claude', fromModel: 'a', toRunner: 'codex', toModel: 'b', reason: 'you_chose', status: 'switched' };
const HANDOFF = { beforeTokens: 900, carriedTokens: null, droppedTurns: 2, droppedToolCalls: 5, attachedDocs: ['Global rules', 'docs/a.md'], strategy: 'fresh_handoff' };
const transcript = (item: object) => RPC_CATALOG['chat.transcript'].output.parse({ items: [item], more: false });

test('a model switch parses with or without a handoff, so a row from before handoffs still reads', () => {
  expect(transcript(ITEM).items?.[0]).not.toHaveProperty('handoff');
  expect(transcript({ ...ITEM, handoff: { ...HANDOFF, handoffBlobHash: 'a'.repeat(64), carriedSummary: 'preview' } }).items?.[0]).toMatchObject({ handoff: { strategy: 'fresh_handoff', droppedTurns: 2 } });
  expect(() => transcript({ ...ITEM, handoff: { ...HANDOFF, strategy: 'other' } })).toThrow();
});

test('chat.item threadUsage is optional and holds per-model totals', () => {
  const base = { chat: { sessionId: '11111111-2222-4333-8444-555555555555', title: '', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 1 }, options: {} };
  const model = { runner: 'claude', model: null, turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5, partialTurns: 0 };
  const usage = { asOfTurnId: 4, totalTurns: 1, totalInputTokens: 1, totalOutputTokens: 1, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCostUsd: 0.5, hasPartialTelemetry: false, byModel: [model] };
  expect(RPC_CATALOG['chat.item'].output.parse(base)).not.toHaveProperty('threadUsage');
  expect(RPC_CATALOG['chat.item'].output.parse({ ...base, threadUsage: usage }).threadUsage?.byModel).toHaveLength(1);
});
