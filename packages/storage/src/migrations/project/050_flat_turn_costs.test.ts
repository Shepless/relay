import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

test('upgrading reprices saved dollars from saved tokens, leaving tokens and unlisted models alone', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 49));
  seedProject(db);
  // d1 takes its model for a turn without one; d2 also holds an unlisted turn; d3 has only an unlisted one. Session 'lead'
  // names the model of a turn that has neither. Each token kind is a different power of ten, so no rate can swap.
  db.exec(`UPDATE step_dispatches SET model_id = 'gpt-6.3-astra', cost_usd = 9, cost_source = 'reported', ended_at = 2 WHERE id = 'd1';
    UPDATE sessions SET model_id = 'claude-provider/Claude-Opus-5-5-20261101[1m]' WHERE id = 'lead';
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, model_id, state, cost_usd, cost_source, created_at, updated_at, ended_at)
      VALUES ('d2', 'r1', 'review', 'agent', 'sonnet', 'done', 7, 'reported', 1, 1, 2),
        ('d3', 'r1', 'plan', 'agent', 'mystery', 'done', 3, 'reported', 1, 1, 2);
    UPDATE turns SET input_tokens = 1000000, output_tokens = 100000, cache_read_tokens = 10000000, cache_write_tokens = 2000000,
      thought_tokens = 50000 WHERE id = 1;
    INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, model_id, input_tokens, cost_usd, cost_source, created_at) VALUES
      (2, 'w', 'd2', 2, 'agent', 'done', 'opus', 1000000, 100, 'reported', 1),
      (3, 'w', 'd2', 3, 'agent', 'done', 'mystery', 1000000, 5, 'reported', 1),
      (4, 'w', 'd3', 4, 'agent', 'done', NULL, 1000000, 3, 'reported', 1),
      (5, 'lead', NULL, 1, 'agent', 'done', NULL, 1000000, 100, 'reported', 1);`);
  const tokens = 'SELECT id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thought_tokens FROM turns ORDER BY id';
  const before = db.prepare(tokens).all();

  migrate(plainConnection(db), PROJECT_MIGRATIONS);

  const costs = (table: string) => db.prepare(`SELECT id, round(cost_usd, 9) AS usd, cost_source AS source FROM ${table} ORDER BY id`).all();
  expect(costs('turns')).toEqual([
    { id: 1, usd: 36, source: 'estimated' }, // 8 input + 4 output + 4 cached read + 20 cache write
    { id: 2, usd: 4, source: 'estimated' },
    { id: 3, usd: 5, source: 'reported' },
    { id: 4, usd: 3, source: 'reported' },
    { id: 5, usd: 4, source: 'estimated' },
  ]);
  expect(costs('step_dispatches')).toEqual([
    { id: 'd1', usd: 36, source: 'estimated' },
    { id: 'd2', usd: 9, source: 'mixed' },
    { id: 'd3', usd: 3, source: 'reported' },
  ]);
  expect(db.prepare(tokens).all()).toEqual(before);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  db.close();
});
