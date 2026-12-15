import type { TurnMeta } from './chat-exchanges';
import type { ThreadUsage } from './ContextMeter';

type ModelUsage = ThreadUsage['byModel'][number];

/** The states `chat.item`'s totals count (every state but queued and running), so totals never jump on reload. */
const ENDED: ReadonlySet<TurnMeta['state']> = new Set<TurnMeta['state']>(['done', 'failed', 'stopped']);

const isPartial = (turn: TurnMeta): boolean => turn.telemetryQuality !== 'full';

const withTurn = (entry: ModelUsage, turn: TurnMeta): ModelUsage => ({
  ...entry,
  turns: entry.turns + 1,
  inputTokens: entry.inputTokens + turn.inputTokens,
  outputTokens: entry.outputTokens + turn.outputTokens,
  cacheReadTokens: entry.cacheReadTokens + turn.cacheReadTokens,
  cacheWriteTokens: entry.cacheWriteTokens + turn.cacheWriteTokens,
  partialTurns: entry.partialTurns + (isPartial(turn) ? 1 : 0),
});

/**
 * `read` (the chat's totals as of its latest finished turn when `chat.item` answered) plus every turn the stream has
 * finished since, so the totals keep growing while the chat runs without re-reading. Nothing is read yet → nothing to say.
 * Ended means done, failed or stopped (a replaced turn too): what `chat.item` counts, so totals never jump on reload. A turn that reports less than full telemetry counts as partial, never as exact. Cost is not on the stream,
 * so live turns add tokens only.
 */
export function mergeThreadUsage(read: ThreadUsage | undefined, turns: ReadonlyMap<number, TurnMeta>): ThreadUsage | undefined {
  if (read === undefined) return undefined;
  const since = read.asOfTurnId ?? -1;
  const byModel = new Map<string, ModelUsage>(read.byModel.map((entry) => [`${entry.runner}/${entry.model ?? ''}`, { ...entry }]));
  const total = { ...read };
  let newest = read.asOfTurnId;
  for (const turn of turns.values()) {
    if (!ENDED.has(turn.state) || turn.runner === null || turn.turnId <= since) continue;
    const key = `${turn.runner}/${turn.model ?? ''}`;
    byModel.set(key, withTurn(byModel.get(key) ?? { runner: turn.runner, model: turn.model, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, partialTurns: 0 }, turn));
    const partial = isPartial(turn);
    total.totalTurns += 1;
    total.totalInputTokens += turn.inputTokens;
    total.totalOutputTokens += turn.outputTokens;
    total.totalCacheReadTokens += turn.cacheReadTokens;
    total.totalCacheWriteTokens += turn.cacheWriteTokens;
    total.hasPartialTelemetry ||= partial;
    newest = Math.max(newest ?? -1, turn.turnId);
  }
  return { ...total, asOfTurnId: newest, byModel: [...byModel.values()] };
}
