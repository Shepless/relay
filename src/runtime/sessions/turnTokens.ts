import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type { TurnTokens } from '../../shared/contracts/journal';
import type { TurnEnd } from '../runners/RunnerAdapter';
import type { Live, SessionHost } from './sessionTypes';

const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined);

/**
 * A reply's token counts from what an AI tool sent: an ACP `usage` object (`inputTokens`, `outputTokens`,
 * `cachedReadTokens`, `cachedWriteTokens`), the same in snake case, or an update carrying one under `usage`. Nothing without input or output.
 */
export function tokensFromUsage(value: unknown): TurnTokens | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const usage = value as Record<string, unknown>;
  if (typeof usage.usage === 'object' && usage.usage !== null) {
    return tokensFromUsage(usage.usage);
  }
  const input = count(usage.inputTokens ?? usage.input_tokens);
  const output = count(usage.outputTokens ?? usage.output_tokens);
  if (input === undefined && output === undefined) {
    return undefined;
  }
  const cacheRead = count(usage.cachedReadTokens ?? usage.cacheReadTokens ?? usage.cache_read_tokens ?? usage.cache_read_input_tokens) ?? 0;
  // Measured 2026-12-05: writes arrive apart from `inputTokens` (Claude Code's own records: `cache_creation_input_tokens`); Antigravity's have none: absent, not 0.
  const cacheWrite = count(usage.cachedWriteTokens ?? usage.cacheWriteTokens ?? usage.cache_write_tokens ?? usage.cache_creation_input_tokens);
  return { input: input ?? 0, cacheRead, ...(cacheWrite === undefined ? {} : { cacheWrite }), output: output ?? 0 };
}

/**
 * The tokens an Antigravity reply cost, from its conversation's `transcript.jsonl`: the sum over its model steps after
 * `after` (the last step already counted for the conversation). Not known (the first reply Relay sees of it), the
 * reply's steps are those after the conversation's last message from the owner. `last`: the newest step read.
 *
 * That fallback is approximate: a message steered into the running reply is a `USER_INPUT` step of its own, so on the
 * first reply Relay sees of a conversation (after Relay or its runner restarted) the steps before it are not counted.
 * Shape measured on agy 1.5.24's `transcript.jsonl` (2026-12-04): one JSON object per line with `step_index` and `type`
 * (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`), and on each model step top-level `input_tokens`, `cache_read_tokens`
 * and `output_tokens` (`cache_read_tokens` not part of `input_tokens`).
 */
export function antigravityTurnTokens(text: string, after: number | undefined): { tokens: TurnTokens | undefined; last: number | undefined } {
  const steps: { index: number; asked: boolean; tokens: TurnTokens | undefined }[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    let step: Record<string, unknown>;
    try {
      step = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // (a line still being written)
    }
    const index = count(step.step_index);
    if (index === undefined) {
      continue;
    }
    steps.push({ index, asked: step.type === 'USER_INPUT', tokens: tokensFromUsage(step) });
  }
  const last = steps.reduce<number | undefined>((max, step) => (max === undefined || step.index > max ? step.index : max), undefined);
  const from = after ?? [...steps].reverse().find((step) => step.asked)?.index ?? -1;
  let tokens: TurnTokens | undefined;
  for (const step of steps) {
    if (step.index > from && step.tokens) {
      tokens = { input: (tokens?.input ?? 0) + step.tokens.input, cacheRead: (tokens?.cacheRead ?? 0) + step.tokens.cacheRead, ...(tokens?.cacheWrite === undefined && step.tokens.cacheWrite === undefined ? {} : { cacheWrite: (tokens?.cacheWrite ?? 0) + (step.tokens.cacheWrite ?? 0) }), output: (tokens?.output ?? 0) + step.tokens.output };
    }
  }
  return { tokens, last: last ?? after };
}

/**
 * Records what a reply cost in tokens, once, as it settles: what its runner reported during it or with its end, else
 * (Antigravity, which reports none) one read of its conversation's transcript. Nothing is polled, and a reply
 * nothing can be learned of keeps none (its columns stay null).
 */
export async function recordTokens(host: SessionHost, sessionId: string, live: Live, turnId: string, end: TurnEnd): Promise<void> {
  try {
    const tokens = tokensFromUsage(end.usage) ?? live.tokens ?? (await antigravityTokens(host, sessionId, live));
    if (tokens) {
      host.deps.journal.setTurnTokens(turnId, tokens);
    }
  } catch (error) {
    host.deps.log.warn('turn.tokens_unread', { sessionId, turnId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Read from `<antigravity-cli>/brain/<conversation>/…/transcript.jsonl`, or the same under `relay-read-only` (the
 * read-only chats' `--cli_dir_name`). An Antigravity started with another `--cli_dir_name` keeps its transcripts
 * elsewhere: its replies record no tokens.
 */
export async function antigravityTokens(host: SessionHost, sessionId: string, live: Live): Promise<TurnTokens | undefined> {
  const session = host.deps.journal.getSession(sessionId);
  const conversation = session?.runnerSessionId;
  if (session?.runnerKind !== 'antigravity' || !conversation || !/^[\w-]+$/.test(conversation)) {
    return undefined;
  }
  const root = host.deps.antigravityDir ?? path.join(os.homedir(), '.gemini', 'antigravity-cli');
  const where = path.join('brain', conversation, '.system_generated', 'logs', 'transcript.jsonl');
  let text: string | undefined;
  for (const file of [path.join(root, where), path.join(root, 'relay-read-only', where)]) {
    text = await fs.promises.readFile(file, 'utf8').catch(() => undefined);
    if (text !== undefined) {
      break;
    }
  }
  if (text === undefined) {
    return undefined;
  }
  const read = antigravityTurnTokens(text, live.antigravityStep);
  if (read.last !== undefined) {
    live.antigravityStep = read.last;
  }
  return read.tokens;
}
