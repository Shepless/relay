import type { EngineToServer } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { addSlice, testProject } from '../pipeline/fixture';
import { backfillTurnUsage, holdTurnActive, MIN_ACTIVE_TURN_SQL, minActiveTurnId } from './usage-sync';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 14, 12);

/** Sessions of every role, and `turn` to add finished turns to them. */
function project() {
  const conn = testProject();
  addSlice(conn, 's1', 'active');
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES
      ('r-slice', 's1', 'x', '[]', 'active', 'delivery', 1, 1), ('r-think', NULL, 'x', '[]', 'active', 'thinking', 1, 1), ('r-rel', NULL, 'x', '[]', 'active', 'release', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES
      ('d-slice', 'r-slice', 'build', 'agent', 'running', 1, 1), ('d-think', 'r-think', 'look', 'agent', 'running', 1, 1), ('d-rel', 'r-rel', 'notes', 'agent', 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, dispatch_id, state, created_at, updated_at) VALUES
      ('lead', 'Lead', 'claude', 'opus', 1, NULL, 'open', 1, 1), ('named', 'Lead history', 'codex', 'gpt', 0, NULL, 'open', 1, 1), ('helper', 'Helper', 'claude', 'opus', 0, NULL, 'open', 1, 1),
      ('slice', 'Coder', 'claude', 'opus', 0, 'd-slice', 'open', 1, 1), ('think', 'Coder', 'claude', 'opus', 0, 'd-think', 'open', 1, 1), ('rel', 'Coder', 'claude', 'opus', 0, 'd-rel', 'open', 1, 1);`);
  let ordinal = 0;
  const turn = (session: string, endedAt: number | null, state = 'done', quality = 'full', cacheRead = 10): number => {
    ordinal += 1;
    return Number((conn.prepare(`INSERT INTO turns (session_id, ordinal, source, state, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, telemetry_quality, created_at, ended_at)
      VALUES (?, ?, 'step', ?, 100, 20, ?, 5, 0.5, ?, 1, ?) RETURNING id`).get(session, ordinal, state, cacheRead, quality, endedAt) as { id: number }).id);
  };
  return { conn, turn };
}

function backfill(conn: ReturnType<typeof project>['conn'], lastTurnId: number, alreadyCountedTurnIds: number[] = []) {
  const sent: Extract<EngineToServer, { type: 'usage.backfill' }>[] = [];
  backfillTurnUsage(conn, { lastTurnId, alreadyCountedTurnIds }, NOW, (message) => sent.push(message as (typeof sent)[number]), (id) => `${id}-provider`);
  return sent;
}

test('a backfill buckets recent uncounted turns by day, subscription, model and exact role, skipping what the ledger counts', () => {
  const { conn, turn } = project();
  const old = turn('lead', NOW - 100 * DAY); // past the 90 days
  const counted = turn('lead', NOW - DAY);
  turn('lead', NOW - DAY);
  turn('named', NOW - DAY, 'failed', 'partial', 0);
  turn('helper', NOW - DAY);
  turn('slice', NOW - DAY);
  turn('think', NOW - DAY);
  turn('rel', NOW - DAY);
  const [chunk, ...rest] = backfill(conn, old, [counted]);
  expect(rest).toEqual([]);
  expect(chunk).toMatchObject({ type: 'usage.backfill', upToTurnId: 8, final: true });
  const by = Object.fromEntries(chunk!.buckets.map((b) => [`${b.subscriptionId}/${b.role}`, b]));
  expect(Object.keys(by).sort()).toEqual(['claude/delivery', 'claude/lead', 'claude/other', 'claude/playbook', 'codex/other']);
  // The helper chat and the release step both count as other.
  expect(by['claude/other']).toMatchObject({ turns: 2, inputTokens: 200, outputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 10, cacheDenomTokens: 230, costUsd: 1, partialTurns: 0 });
  expect(by['claude/lead']).toMatchObject({ turns: 1, runner: 'claude-provider', model: 'opus', dayUtc: '2026-12-13' });
  // A partial turn that read no cache stays out of the cache denominator.
  expect(by['codex/other']).toMatchObject({ turns: 1, cacheDenomTokens: 0, partialTurns: 1 });
});

test('a backfill past the watermark only, moves it even with nothing recent, and ends with an empty final chunk when no turn is new', () => {
  const { conn, turn } = project();
  const a = turn('lead', NOW - 200 * DAY);
  const b = turn('lead', NOW - 100 * DAY);
  expect(backfill(conn, a)).toEqual([{ type: 'usage.backfill', upToTurnId: b, buckets: [], final: true }]);
  expect(backfill(conn, b)).toEqual([{ type: 'usage.backfill', upToTurnId: b, buckets: [], final: true }]);
});

test('a backfill stops short of a running turn, which reports itself, and sends at most 500 buckets a chunk', () => {
  const { conn, turn } = project();
  const first = turn('lead', NOW - DAY);
  const running = turn('lead', null, 'running');
  turn('lead', NOW - DAY); // finished after the running one began: left for the next wake
  expect(backfill(conn, 0)).toMatchObject([{ upToTurnId: first, final: true }]);
  expect(minActiveTurnId(conn)).toBe(running);

  const many = project();
  // One bucket per day: 90 days of three subscriptions' models would pass 500 only by many models.
  const rows = Array.from({ length: 1001 }, (_, i) => `(${i + 1}, 'lead', ${i + 1}, 'step', 'done', 'm${i}', 1, ${NOW - DAY})`).join(',');
  many.conn.db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, model_id, created_at, ended_at) VALUES ${rows}`);
  const chunks = backfill(many.conn, 0);
  expect(chunks.map((c) => [c.buckets.length, c.final])).toEqual([[500, false], [500, false], [1, true]]);
  // each chunk is a range of turn ids ending where the host's watermark may move to, so a cut-short backfill resumes after it
  expect(chunks.map((c) => c.upToTurnId)).toEqual([500, 1000, 1001]);
});

test('queued and unwinding turns hold the ledger back like running ones, until released', () => {
  const { conn, turn } = project();
  const first = turn('lead', NOW - DAY);
  const queued = turn('lead', null, 'queued');
  const stopped = turn('lead', NOW - DAY, 'stopped'); // the owner stopped it; its runner has not answered yet
  turn('lead', NOW - DAY);
  expect(minActiveTurnId(conn)).toBe(queued);
  const release = holdTurnActive(conn, stopped);
  conn.prepare("UPDATE turns SET state = 'done' WHERE id = ?").run(queued);
  expect(minActiveTurnId(conn)).toBe(stopped);
  expect(backfill(conn, 0)).toMatchObject([{ upToTurnId: first, final: true }]);
  release();
  expect(minActiveTurnId(conn)).toBeNull();
});

test('the oldest running turn is read through the partial index turns_active', () => {
  const { conn } = project();
  const plan = conn.prepare(`EXPLAIN QUERY PLAN ${MIN_ACTIVE_TURN_SQL}`).all() as { detail: string }[];
  expect(plan.map((row) => row.detail).join(' ')).toContain('USING COVERING INDEX turns_active');
  expect(minActiveTurnId(conn)).toBeNull();
});
