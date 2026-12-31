// Work started from a backlog item and work started directly are the same to delivery: a work link adds a badge and
// nothing else, so releases, Efficiency and the Inbox read identically with and without it, under every delivery mode.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExternalLinksStore, insertWorkLink, linkForOwner, linkForRequest, moveLinkToPlan, openProjectDatabase, RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { expect, onTestFinished, test } from 'vitest';
import { efficiencyReport } from '../efficiency/report';
import { resolveBranchContext } from '../git/branch-name';
import { ReleaseStore, type ReleaseRow } from '../release/store';
import { inboxSource } from '../views/inbox';

/** Per mode, the columns that make a finished slice ready to ship, and those that keep one back (unmerged PR, unlanded branch). */
const MODES = {
  direct: { ready: '', waiting: null },
  pull_request: { ready: "pr_state = 'merged'", waiting: "pr_state = 'open'" },
  milestone_branch: { ready: "landed_branch = 'main', on_own_branch = 0", waiting: "landed_branch = 'feature', on_own_branch = 1" },
} as const;
type Mode = keyof typeof MODES;

const PAIRED = 'pairing-chat';

function database() {
  const dir = mkdtempSync(join(tmpdir(), 'work-continuity-'));
  const conn = openProjectDatabase(join(dir, 'project.db'));
  onTestFinished(() => {
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return conn;
}

/**
 * A finished plan (milestone `plan`, slice `p1`), a standalone quick task, a milestone holding a held slice and (where the
 * mode can keep one back) a finished slice not yet ready, and a pairing chat with an unread reply. Every slice has a run
 * and a finished step. `linked` links the plan, the quick task, the held slice and the pairing chat to backlog items.
 */
function project(mode: Mode, linked: boolean): SqlConnection {
  const conn = database();
  const { ready, waiting } = MODES[mode];
  const slices = ['p1', 'quick', 'held', 'waiting'];
  conn.db.exec(`
    UPDATE project_settings SET target_branch = 'main', delivery_mode = '${mode}' WHERE id = 1;
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('plan', 'Plan', 1, 1, 1), ('m', 'M', 2, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES
      ('p1', 'plan', 'Planned', 1, 'completed', 1, 5), ('quick', NULL, 'Quick', 1, 'completed', 1, 5),
      ('held', 'm', 'Held', 1, 'active', 1, 6), ('waiting', 'm', 'Waiting', 2, 'completed', 1, 5);
    ${ready ? `UPDATE slices SET ${ready} WHERE id IN ('p1', 'quick');` : ''}
    ${waiting ? `UPDATE slices SET ${waiting} WHERE id = 'waiting';` : ''}
    UPDATE slices SET hold_code = 'needs_decision', hold_message = 'Pick one', hold_since = 8 WHERE id = 'held';
    INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at, last_notify_ordinal, last_urgent_ordinal, last_reply_preview)
      VALUES ('${PAIRED}', 'Pair', 'claude', 'Fix the sidebar', 'idle', 1, 50, 3, 3, 'Which colour?');
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('${PAIRED}', 1);
    INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('ship', 'Release', '[]', 'active', 1, 1);`);
  slices.forEach((sliceId, n) => {
    conn.prepare("INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, ?, 'Build', '[]', 'completed', 1, 1)").run(`r-${sliceId}`, sliceId);
    conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, slice_kind, runner_kind, model_id, outcome, required_repair, telemetry_quality, cost_usd, active_ms, wait_ms, held_ms, state, created_at, updated_at, ended_at)
      VALUES (?, ?, 'build', 'agent', 1, 'feature', 'delivery', 'feature', 'claude', 'opus', 'succeeded', 0, 'full', ?, 1000, 10, 0, 'done', 10, 10, 20)`).run(`d-${sliceId}`, `r-${sliceId}`, n + 1);
  });
  if (linked) {
    const owners = [['plan', { milestoneId: 'plan' }], ['quick', { sliceId: 'quick' }], ['quick', { sliceId: 'held' }], ['pair', { sessionId: PAIRED }]] as const;
    conn.transaction(() => owners.forEach(([kind, owner], n) => insertWorkLink(conn, { id: `l${n}`, kind, source: 'relay-local', namespace: '', remoteId: `item-${n}`, requestId: `q${n}`, requestDigest: '', owner }, 1)));
  }
  return conn;
}

/** Cuts a train, reads the Inbox, ships the train, then reads every slice's state and the Efficiency report over it all. */
function outcomes(conn: SqlConnection) {
  const store = new ReleaseStore(conn);
  const releaseId = conn.transaction(() => store.cutTrain('main', 'Train', 30));
  if (releaseId === null) throw new Error('nothing was ready to release');
  const members = conn.prepare('SELECT id FROM slices WHERE release_id = ? ORDER BY id').all(releaseId);
  const inbox = inboxSource(conn, () => 1000).load();
  const finished = conn.transaction(() => store.release(store.load(releaseId) as ReleaseRow, 'ship', 40));
  const states = conn.prepare('SELECT id, state FROM slices ORDER BY id').all();
  const efficiency = efficiencyReport(conn, () => 1000, { since: 0, until: 1000 });
  // The release id is random per cut; everything else must match exactly.
  return JSON.parse(JSON.stringify({ members, inbox, finished, states, efficiency }).replaceAll(releaseId, 'RELEASE')) as unknown;
}

test.each(Object.keys(MODES) as Mode[])('%s delivery: releases, Efficiency and the Inbox are identical with and without work links', (mode) => {
  const unlinked = outcomes(project(mode, false));
  // ready slices ship, the unready one (where the mode can hold one back) waits, and only the plan's milestone is finished
  expect(unlinked).toMatchObject({
    members: [{ id: 'p1' }, { id: 'quick' }, ...(MODES[mode].waiting ? [] : [{ id: 'waiting' }])],
    finished: ['plan'],
    efficiency: { releases: [{ releaseId: 'RELEASE', state: 'released' }] },
  });
  const { inbox, efficiency } = unlinked as { inbox: { items: { entityId: string }[] }; efficiency: { spend: unknown } };
  expect(inbox.items.map((item) => item.entityId)).toEqual(expect.arrayContaining(['held', PAIRED]));
  expect(efficiency.spend).toBeTruthy();
  expect(outcomes(project(mode, true))).toEqual(unlinked);
});

test('promotion moves only live execution to the plan and keeps the snapshot and ticket key on the task', () => {
  const conn = database();
  const now = () => 5;
  const links = new ExternalLinksStore(conn, now);
  const roadmap = new RoadmapStore(conn, now);
  conn.db.exec("INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES ('q', 'Fix', 1, 'planned', 1, 1)");
  const owner = { sliceId: 'q' };
  const key = { source: 'github', namespace: 'cli/cli', remoteId: 'node-id' };
  conn.transaction(() => {
    for (const id of ['old', 'live']) {
      insertWorkLink(conn, { ...key, id, owner, kind: 'quick', requestId: id, requestDigest: id }, 1);
    }
    conn.prepare("UPDATE work_links SET ended_at = 2 WHERE id = 'old'").run();
  });
  links.insert({
    id: 'snapshot', ...owner, provider: 'github', scopeId: key.namespace, kind: 'issue', remoteId: key.remoteId,
    externalKey: '#42', url: 'https://github.com/cli/cli/issues/42', titleCache: 'Fix', recordPath: 'reports/external_issue.md',
  });
  roadmap.promoteQuickTask('q', 1, { id: 'plan', title: 'Plan', ...roadmap.nextMilestone() }, () => moveLinkToPlan(conn, 'q', 'plan'));
  expect(linkForRequest(conn, 'old')).toMatchObject({ sliceId: 'q', endedAt: 2 });
  expect(linkForOwner(conn, owner)).toBeUndefined();
  expect(linkForOwner(conn, { milestoneId: 'plan' })).toMatchObject({ ...key, requestId: 'live', kind: 'plan' });
  expect(links.byRecordPath('reports/external_issue.md')).toMatchObject({ sliceId: 'q', milestoneId: null });
  expect(resolveBranchContext(conn, owner)).toMatchObject({ ticketKey: 'gh-42', epicKey: 'gh-42' });
});
