// Work started from a backlog item and work started directly are the same to delivery: a work link adds a badge and
// nothing else, so releases, Efficiency and the Inbox read identically with and without it.
import { insertWorkLink, migrate, openConnection, PROJECT_MIGRATIONS, type SqlConnection } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { readEfficiency } from '../efficiency/rollups';
import { ReleaseStore } from '../release/store';
import { inboxSource } from '../views/inbox';

const MODES = {
  direct: '',
  pull_request: ", pr_state = 'merged'",
  milestone_branch: ", landed_branch = 'main', on_own_branch = 0",
} as const;

/** One finished slice per delivery mode and a held one, each with a finished step; `linked` links all of them to an item. */
function project(mode: keyof typeof MODES, linked: boolean): SqlConnection {
  const conn = openConnection(':memory:');
  migrate(conn, PROJECT_MIGRATIONS);
  conn.db.exec(`
    UPDATE project_settings SET target_branch = 'main' WHERE id = 1;
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m', 'M', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('done', 'm', 'Done', 1, 'completed', 1, 5), ('held', 'm', 'Held', 2, 'active', 1, 6);
    UPDATE slices SET updated_at = 5 ${MODES[mode]} WHERE id = 'done';
    UPDATE slices SET hold_code = 'needs_decision', hold_message = 'Pick one', hold_since = 8 WHERE id = 'held';
    INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, slice_kind, runner_kind, model_id, outcome, required_repair, telemetry_quality, cost_usd, active_ms, wait_ms, held_ms, state, created_at, updated_at, ended_at)
      VALUES ('d', 'r', 'build', 'agent', 1, 'feature', 'delivery', 'feature', 'claude', 'opus', 'succeeded', 0, 'full', 2, 1000, 10, 0, 'done', 10, 10, 20);`);
  if (linked) {
    conn.transaction(() => {
      ['done', 'held'].forEach((sliceId, n) => insertWorkLink(conn, { id: `l${n}`, kind: 'quick', source: 'relay-local', namespace: '', remoteId: `item-${n}`, requestId: `q${n}`, requestDigest: '', owner: { sliceId } }, 1));
    });
  }
  return conn;
}

function outcomes(conn: SqlConnection) {
  const releaseId = conn.transaction(() => new ReleaseStore(conn).cutTrain('main', 'Train', 30));
  const members = releaseId === null ? [] : (conn.prepare('SELECT id FROM slices WHERE release_id = ? ORDER BY id').all(releaseId) as unknown[]);
  return { released: releaseId !== null, members, efficiency: readEfficiency(conn, { since: 0, until: 100 }), inbox: inboxSource(conn, () => 1000).load() };
}

test.each(Object.keys(MODES) as (keyof typeof MODES)[])('%s delivery: releases, Efficiency and the Inbox are identical with and without a work link', (mode) => {
  const unlinked = outcomes(project(mode, false));
  expect(unlinked.inbox.items.length).toBeGreaterThan(0);
  expect(unlinked.efficiency.steps).toHaveLength(1);
  expect(outcomes(project(mode, true))).toEqual(unlinked);
});
