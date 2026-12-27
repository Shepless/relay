import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('045 reprices the daily ledger from saved tokens, leaving tokens and unlisted models alone', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 44));
  // Each token kind is a different power of ten, so no rate can swap.
  db.exec(`INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES ('p', 'P', '/tmp/p', 0, 1, 'P', 1);
    INSERT INTO token_usage_daily (day_utc, project_id, subscription_id, runner, model, role, turns, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, cost_usd) VALUES
      ('2026-10-01', 'p', 's', 'codex', 'gpt-6.3-astra', 'delivery', 1, 1000000, 100000, 10000000, 2000000, 900),
      ('2026-10-01', 'p', 's', 'claude', 'claude-provider/Claude-Opus-5-5-20261101[1m]', 'lead', 1, 1000000, 0, 0, 0, 900),
      ('2026-10-01', 'p', 's', 'claude', 'sonnet', 'other', 1, 1000000, 0, 0, 0, 900),
      ('2026-10-01', 'p', 's', 'claude', 'mystery', 'delivery', 1, 1000000, 0, 0, 0, 5),
      ('2026-10-01', 'p', 's', 'claude', 'opus', 'playbook', 1, 0, 0, 0, 0, 3)`);
  const tokens = 'SELECT model, turns, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM token_usage_daily ORDER BY model';
  const before = db.prepare(tokens).all();

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(db.prepare('SELECT model, round(cost_usd, 9) AS usd FROM token_usage_daily ORDER BY model').all()).toEqual([
    { model: 'claude-provider/Claude-Opus-5-5-20261101[1m]', usd: 4 },
    { model: 'gpt-6.3-astra', usd: 36 }, // 8 input + 4 output + 4 cached read + 20 cache write
    { model: 'mystery', usd: 5 },
    { model: 'opus', usd: 3 },
    { model: 'sonnet', usd: 2 },
  ]);
  expect(db.prepare(tokens).all()).toEqual(before);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  db.close();
});
