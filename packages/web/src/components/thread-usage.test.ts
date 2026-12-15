import { expect, test } from 'vitest';
import type { TurnMeta } from './chat-exchanges';
import type { ThreadUsage } from './ContextMeter';
import { mergeThreadUsage } from './thread-usage';

const read: ThreadUsage = {
  asOfTurnId: 5, totalTurns: 1, totalInputTokens: 100, totalOutputTokens: 10, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCostUsd: 2, hasPartialTelemetry: false,
  byModel: [{ runner: 'claude', model: 'opus', turns: 1, inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 2, partialTurns: 0 }],
};
const turn = (turnId: number, over: Partial<TurnMeta> = {}): TurnMeta => ({
  turnId, runner: 'claude', model: 'opus', effort: null, state: 'done', startedAt: null, endedAt: null, activeMs: 0, waitMs: 0, inputTokens: 50, outputTokens: 5,
  cacheReadTokens: 7, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: null, contextSize: null, telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null, ...over,
});

test('adds every ended turn past the read (done, failed, stopped, replaced), per provider and model, and marks partial ones approximate', () => {
  const over: Record<number, Partial<TurnMeta>> = {
    5: {}, 6: {}, 7: { runner: 'codex', model: 'gpt', telemetryQuality: null }, 8: { state: 'running' }, 9: { state: 'queued' },
    10: { state: 'failed' }, 11: { state: 'stopped' }, 12: { replacedKind: 'retried' },
  };
  const turns = new Map(Object.entries(over).map(([id, change]): [number, TurnMeta] => [Number(id), turn(Number(id), change)]));
  const merged = mergeThreadUsage(read, turns)!;
  expect(merged).toMatchObject({ asOfTurnId: 12, totalTurns: 6, totalInputTokens: 350, totalOutputTokens: 35, totalCacheReadTokens: 35, totalCostUsd: 2, hasPartialTelemetry: true });
  expect(merged.byModel.map((entry) => [entry.runner, entry.model, entry.turns, entry.partialTurns])).toEqual([['claude', 'opus', 5, 0], ['codex', 'gpt', 1, 1]]);
  expect(read.totalTurns).toBe(1);
});

test('says nothing until the chat has been read', () => {
  expect(mergeThreadUsage(undefined, new Map([[1, turn(1)]]))).toBeUndefined();
});
