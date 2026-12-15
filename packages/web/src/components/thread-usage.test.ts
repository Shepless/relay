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

test('adds only finished, unreplaced turns past the read, per provider and model, and marks partial ones approximate', () => {
  const turns = new Map([5, 6, 7, 8, 9].map((id): [number, TurnMeta] => [id, id === 6 ? turn(id) : id === 7 ? turn(id, { runner: 'codex', model: 'gpt', telemetryQuality: null }) : id === 8 ? turn(id, { state: 'running' }) : turn(id, { replacedKind: 'retried' })]));
  const merged = mergeThreadUsage(read, turns)!;
  expect(merged).toMatchObject({ asOfTurnId: 7, totalTurns: 3, totalInputTokens: 200, totalOutputTokens: 20, totalCacheReadTokens: 14, totalCostUsd: 2, hasPartialTelemetry: true });
  expect(merged.byModel.map((entry) => [entry.runner, entry.model, entry.turns, entry.partialTurns])).toEqual([['claude', 'opus', 2, 0], ['codex', 'gpt', 1, 1]]);
  expect(read.totalTurns).toBe(1);
});

test('says nothing until the chat has been read', () => {
  expect(mergeThreadUsage(undefined, new Map([[1, turn(1)]]))).toBeUndefined();
});
