import type { EngineToServer, RpcOutput, SliceId } from '@relay-v3/contract';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoadmapStore } from '@relay-v3/storage';
import { afterEach, expect, test, vi } from 'vitest';
import { loadPacks } from '../knowledge/packs';
import { KnowledgeProposals } from '../knowledge/proposals';
import { sh, tempRepo } from '../git/fixture';
import { rpc, testEngine } from './fixture';
import { withinBudget } from '@relay-v3/storage/testing';
import type { Changes } from './hub';
import { RELEASES, RUNS, releasesSource, sliceSource } from './project-handlers';
import { leasedBy, type LeaseClient } from './session';
import { settingsHandlers } from './settings-handlers';

const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

const SLICE = '00000000-0000-4000-8000-0000000000a1' as SliceId;
const SPARE = '00000000-0000-4000-8000-0000000000a2' as SliceId;
const RUN = '00000000-0000-4000-8000-0000000000b1';
const RELEASE_RUN = '00000000-0000-4000-8000-0000000000b2';
const HELD_RUN = '00000000-0000-4000-8000-0000000000b3';

function engineOf(): ReturnType<typeof testEngine> {
  const engine = testEngine();
  made.push(engine);
  return engine;
}

/** The values pushed to subscription `subId`. */
const patches = (sent: EngineToServer[], subId: string) =>
  sent.flatMap((message) => (message.type === 'view.patch' && message.subId === subId ? [message.view.value] : []));
const settle = (): Promise<void> => new Promise(setImmediate);

/**
 * A slice with two checks, one run whose build ran the tests that met the first check and whose review, passed once
 * and now run again, approved it.
 */
const SEED = `INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'Views', 1, 1, 1);
  INSERT INTO slices (id, milestone_id, title, position, state, spec_markdown, created_at, updated_at)
    VALUES ('${SLICE}', 'm1', 'Chats', 1, 'active', '# Chats', 1, 1),
      ('${SPARE}', 'm1', 'Spare', 2, 'planned', '', 1, 1);
  UPDATE slices SET hold_code = 'check_did_not_run', hold_message = 'The tests did not run', hold_since = 7,
    hold_detail_json = '{"code":"check_did_not_run","stepName":"tests","lastError":"npm missing"}' WHERE id = '${SLICE}';
  INSERT INTO pipeline_runtime (slice_id, next_retry_at, updated_at) VALUES ('${SLICE}', 40, 1);
  INSERT INTO slice_checklist (slice_id, position, text) VALUES ('${SLICE}', 1, 'Read'), ('${SLICE}', 2, 'Write');
  INSERT INTO acceptance_checks (id, slice_id, check_key, position, text) VALUES (1, '${SLICE}', 'c1', 1, 'Reads'), (2, '${SLICE}', 'c2', 2, 'Writes');
  INSERT INTO pipeline_events (slice_id, kind, to_state, at) VALUES ('${SLICE}', 'move', 'queued', 5), ('${SLICE}', 'move', 'active', 6);
  INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${RUN}', '${SLICE}', 'Chats', '{}', 'running', 1, 1);
  INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, model_id, workflow_slug, workflow_kind, outcome,
      cost_usd, active_ms, state, verdict, created_at, updated_at, ended_at)
    VALUES ('d1', '${RUN}', 'build', 'agent', 1, 'claude', 'opus', 'feature', 'delivery', 'succeeded', 0.5, 1000, 'done', NULL, 10, 20, 20),
      ('d0', '${RUN}', 'review', 'review', 1, NULL, NULL, 'feature', 'delivery', 'succeeded', 0, 0, 'done', NULL, 22, 24, 24),
      ('d2', '${RUN}', 'review', 'review', 2, NULL, NULL, 'feature', 'delivery', NULL, 0, 0, 'running', 'approve', 25, 25, NULL);
  INSERT INTO check_runs (id, slice_id, dispatch_id, acceptance_check_id, command, outcome, passed, failed, created_at)
    VALUES (1, '${SLICE}', 'd1', 1, 'npm test', 'passed', 3, 0, 15);
  UPDATE step_dispatches SET head_commit = 'b1d0c0de' WHERE id = 'd1';`;

/** A later check run of the slice that failed with exit code 1, its counts read and its output kept as a blob. */
function seedFailedCheck({ conn, blobs }: ReturnType<typeof testEngine>): void {
  const { hash } = blobs.put(`${'noise\n'.repeat(1_000)}FAIL views/chats.test.ts\n`);
  conn.prepare(`INSERT INTO check_runs (id, slice_id, dispatch_id, command, outcome, exit_code, counts_known, passed, failed, output_hash, created_at)
    VALUES (2, ?, 'd1', 'npm test', 'failed', 1, 1, 2, 1, ?, 16)`).run(SLICE, hash);
}

test('roadmap, pipeline.slice, pipeline.runs and efficiency procedures answer from project.db', async () => {
  const engine = engineOf();
  engine.conn.db.exec(SEED);
  seedFailedCheck(engine);

  expect(await rpc(engine, 'roadmap.item', { target: 'slice', sliceId: SLICE })).toEqual({ title: 'Chats', plan: '# Chats' });
  await rpc(engine, 'roadmap.tick', { sliceId: SLICE, task: 2, done: true });
  expect(await rpc(engine, 'pipeline.slice', { sliceId: SLICE, limit: 1 })).toEqual({
    sliceId: SLICE, state: 'active', hold: { code: 'check_did_not_run', reason: 'The tests did not run', since: 7 },
    holdDetail: { code: 'check_did_not_run', stepName: 'tests', lastError: 'npm missing' }, nextRetryAt: 40,
    workflowSlug: 'feature', currentStep: null,
    steps: [{ name: 'build', type: 'agent', status: 'succeeded', durationMs: 10, dispatchId: 'd1' }, { name: 'review', type: 'review', status: 'running', durationMs: null, dispatchId: 'd2' }],
    checks: [
      { checkId: 'c1', n: 1, status: 'met', reason: null, evidence: ['npm test'], ruledBy: 'build', ruledAt: 15 },
      { checkId: 'c2', n: 2, status: 'unknown', reason: null, evidence: [], ruledBy: 'tests', ruledAt: 0 },
    ],
    // Reviews and check runs, newest first, with odd and even ids that never collide. A check run says how it truly ended: counts
    // never read are unknown, never 0/0, and a failure shows the end of its kept output.
    evidence: [
      { id: 7, checkId: null, kind: 'review', result: 'passed', text: 'review: approved', files: [], by: 'review', at: 25, current: true },
      { id: 5, checkId: null, kind: 'review', result: 'unknown', text: 'review: succeeded', files: [], by: 'review', at: 24, current: true },
      { id: 4, checkId: null, kind: 'tests', result: 'failed', text: expect.stringMatching(/^npm test: exited 1, 2 passed, 1 failed\n[a-z]*\n(noise\n)+FAIL views\/chats\.test\.ts$/),
        files: [], by: 'build', at: 16, current: true },
      { id: 2, checkId: 'c1', kind: 'tests', result: 'passed', text: 'npm test: exit code unknown, counts unknown', files: [], by: 'build', at: 15, current: true },
    ],
    // The commit its steps left, until it lands.
    revisions: [{ n: 1, commit: 'b1d0c0de', at: 1, met: 1, total: 2, current: true, outcome: 'approved', outcomeText: null }],
    tasksDone: [2], events: [{ at: 6, kind: 'move', detail: 'active' }], more: true,
  });
  const detail = await rpc(engine, 'pipeline.slice', { sliceId: SLICE, limit: 1 });
  expect(detail.evidence.find((item) => item.id === 4)?.text.length).toBeLessThanOrEqual(2_000 + 'npm test: exited 1, 2 passed, 1 failed\n'.length);
  engine.conn.db.exec(`UPDATE slices SET landed_to = 'feedface' WHERE id = '${SLICE}'`);
  expect((await rpc(engine, 'pipeline.slice', { sliceId: SLICE, limit: 1 })).revisions.map((revision) => revision.commit)).toEqual(['feedface']);
  const run = { runId: RUN, sliceId: SLICE, sessionId: null, step: 'review', status: 'running', startedAt: 1, endedAt: null };
  expect(await rpc(engine, 'pipeline.runs', { scope: 'list', sliceId: SLICE })).toEqual({ runs: [run], more: false });
  expect(await rpc(engine, 'pipeline.runs', { scope: 'list', limit: 1 })).toEqual({ runs: [run], more: false });
  expect(await rpc(engine, 'pipeline.runs', { scope: 'list', sliceId: SLICE, before: 1 })).toEqual({ runs: [], more: false });
  expect(await rpc(engine, 'pipeline.runs', { scope: 'one', runId: RUN as never })).toEqual({ runs: [run], more: false });
  engine.conn.db.exec("UPDATE runs SET state = 'failed', ended_at = 30");
  expect(await rpc(engine, 'pipeline.runs', { scope: 'one', runId: RUN as never })).toEqual({ runs: [{ ...run, status: 'failed', endedAt: 30 }], more: false });
  engine.conn.db.exec("UPDATE runs SET state = 'running', ended_at = NULL");
  const { rows } = await rpc(engine, 'efficiency.stepRankings', { since: 0, until: 100 });
  expect(rows).toMatchObject([{ workflowSlug: 'feature', stepName: 'build', model: 'opus', dispatches: 1, firstPassRate: 1, totalCostUsd: 0.5 }]);
  expect(await rpc(engine, 'efficiency.runMeasures', { runId: RUN as never })).toMatchObject({ activeMs: 1000, costUsd: 0.5 });

  await rpc(engine, 'roadmap.remove', { target: 'slice', sliceId: SPARE });
  await expect(rpc(engine, 'roadmap.item', { target: 'slice', sliceId: SPARE })).rejects.toThrow(`No slice ${SPARE}`);
});

test('efficiency drill-downs answer one release\'s slices and one slice\'s waterfall, and an unknown release or slice is a clean not-found error', async () => {
  const engine = engineOf();
  engine.conn.db.exec(`${SEED}
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('rel-1', 'm1', 'k1', 'First', 'git-tag', 'pending', 1, 1);
    UPDATE slices SET release_id = 'rel-1' WHERE id = '${SLICE}'`);
  expect(await rpc(engine, 'efficiency.releaseSlices', { releaseId: 'rel-1' })).toMatchObject({
    releaseId: 'rel-1', totalSlices: 1, truncated: false, slices: [{ sliceId: SLICE, dispatches: 3 }],
  });
  expect(await rpc(engine, 'efficiency.sliceWaterfall', { sliceId: SLICE, runId: RUN as never, limit: 1 })).toMatchObject({
    sliceId: SLICE, releaseId: 'rel-1', runId: RUN, truncated: true, steps: [{ dispatchId: 'd1', stepName: 'build' }],
  });
  const plan = await rpc(engine, 'roadmap.get', {});
  expect(plan.milestones.flatMap((milestone) => milestone.slices).map(({ sliceId, releaseId }) => [sliceId, releaseId]).find(([id]) => id === SLICE)).toEqual([SLICE, 'rel-1']);
  await expect(rpc(engine, 'efficiency.releaseSlices', { releaseId: 'nope' })).rejects.toThrow('No release nope');
  await expect(rpc(engine, 'efficiency.sliceWaterfall', { sliceId: SPARE.replace('a2', 'ff') as never })).rejects.toThrow('No slice');
});

test('a slice tells its events from what they recorded, its reviews\' summaries and findings, its persisted check rulings, and none of a put-back run\'s steps', async () => {
  const engine = engineOf();
  engine.conn.db.exec(`${SEED}
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${HELD_RUN}', '${SLICE}', 'Chats', '{}', 'running', 30, 30);
    UPDATE runs SET state = 'failed', ended_at = 29 WHERE id = '${RUN}';
    UPDATE step_dispatches SET summary = 'Reads work; writes are missing.', findings_json = '["[high] src/chats.ts:4 No write path"]' WHERE id = 'd2';
    UPDATE acceptance_checks SET met = 1, ruled_by = 'build', ruled_at = 21 WHERE id = 1;
    UPDATE acceptance_checks SET met = 0, ruled_reason = 'Nothing is written', ruled_by = 'review', ruled_at = 31 WHERE id = 2;
    INSERT INTO pipeline_events (slice_id, kind, to_state, data_json, at) VALUES
      ('${SLICE}', 'start', 'active', '{"workflow":"feature"}', 7), ('${SLICE}', 'dispatch', 'active', '{"step":"review","attempt":2}', 8),
      ('${SLICE}', 'retry_scheduled', 'active', '{"until":0}', 9), ('${SLICE}', 'retry', 'active', '{"restartAt":"build","from":"review","reason":"Uncommitted work"}', 10),
      ('${SLICE}', 'move', 'active', '{"text":"Imported from v2"}', 11), ('${SLICE}', 'move', 'active', 'not json', 12),
      ('${SLICE}', 'move', 'active', '{"hold":{"code":"no_slot","reason":"No slot is free"}}', 13),
      ('${SLICE}', 'move', 'active', '{"holdReason":"Waiting on M1","reason":"Waiting on M1"}', 14), ('${SLICE}', 'retry_scheduled', 'active', '{"until":1e300}', 15);`);

  const detail = await rpc(engine, 'pipeline.slice', { sliceId: SLICE, limit: 11 });

  // A hold tells why once; a time out of range tells the state, never throws.
  expect(detail.events.map((event) => event.detail)).toEqual(['active', 'Waiting on M1', 'No slot is free', 'active', 'Imported from v2', 'restarts at build · Uncommitted work',
    'until 1970-01-01T00:00:00.000Z', 'review (attempt 2)', 'workflow feature', 'active', 'queued']);
  expect(detail.evidence[0]).toMatchObject({ kind: 'review', text: 'review: approved\nReads work; writes are missing.', findings: ['[high] src/chats.ts:4 No write path'] });
  expect(detail.checks).toEqual([
    { checkId: 'c1', n: 1, status: 'met', reason: null, evidence: ['npm test'], ruledBy: 'build', ruledAt: 21 },
    { checkId: 'c2', n: 2, status: 'not-met', reason: 'Nothing is written', evidence: [], ruledBy: 'review', ruledAt: 31 },
  ]);
  // The new run stands as the checks do now; the stopped one counts the check ruled met while it ran.
  expect(detail.revisions.map(({ n, met, total, outcome, outcomeText }) => ({ n, met, total, outcome, outcomeText }))).toEqual([
    { n: 2, met: 1, total: 2, outcome: null, outcomeText: null },
    { n: 1, met: 1, total: 2, outcome: 'approved', outcomeText: 'Reads work; writes are missing.' },
  ]);

  // A clock stepped back never gives a negative duration.
  engine.conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at, ended_at)
      VALUES ('d3', '${HELD_RUN}', 'build', 'agent', 1, 'stopped', 30, 30, 28);`);
  expect((await rpc(engine, 'pipeline.slice', { sliceId: SLICE })).steps).toEqual([{ name: 'build', type: 'agent', status: 'stopped', durationMs: 0, dispatchId: 'd3' }]);
  for (const state of ['planned', 'queued']) {
    engine.conn.db.exec(`UPDATE slices SET state = '${state}' WHERE id = '${SLICE}'`);
    expect((await rpc(engine, 'pipeline.slice', { sliceId: SLICE })).steps).toEqual([]);
  }
});

test('migration 005 adds the settings columns and the release and run indexes, with no orphans and no table scans', () => {
  const { conn } = engineOf();
  const columns = (conn.db.prepare("SELECT name FROM pragma_table_info('project_settings')").all() as { name: string }[]).map((row) => row.name);
  expect(columns).toEqual(expect.arrayContaining(['house_rules', 'release_by_itself', 'merge_pull_requests']));
  expect(conn.db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'project_settings'").get()).toEqual({ strict: 1 });
  expect(() => conn.db.exec('UPDATE project_settings SET release_by_itself = 2')).toThrow(/CHECK/);
  expect(conn.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  // The index each list reads its rows through; every other statement is proved by the budget test below.
  const plan = (sql: string): string => (conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { parent: number; detail: string }[])
    .flatMap((row) => (row.parent === 0 ? [row.detail] : [])).join('\n');
  for (const [sql, index] of [[RELEASES.open, 'releases_open'], [RELEASES.shipped, 'releases_recent'], [RUNS.all, 'runs_created'],
    [RUNS.session, 'runs_session'], [RUNS.slice, 'runs_slice'], [RUNS.one, 'sqlite_autoindex_runs_1']] as const) {
    expect(plan(sql), index).toContain(index);
    expect(plan(sql), index).not.toMatch(/^SCAN \w+$|TEMP B-TREE FOR ORDER BY/m);
  }
  expect(plan('SELECT 1 FROM runs WHERE lead_session_id = ?')).toContain('runs_session');
  expect((conn.db.prepare("SELECT name FROM pragma_index_list('runs')").all() as { name: string }[]).map((row) => row.name)).not.toContain('runs_lead_session');
});

test('settings procedures keep house rules, the check, the release recipe and release settings on project_settings', async () => {
  // The repository has a Dockerfile: with no local registry configured, nothing suggests a registry release.
  vi.stubEnv('RELAY_REGISTRY', '');
  made.push({ remove: () => { vi.unstubAllEnvs(); } });
  const engine = engineOf();
  mkdirSync(join(engine.dir, '.relay'));
  writeFileSync(join(engine.dir, '.relay', 'rules.md'), 'Repository rules.');
  writeFileSync(join(engine.dir, 'Dockerfile'), 'FROM node');

  expect(await rpc(engine, 'roadmap.rules', { op: 'get' })).toEqual({ content: 'Repository rules.' });
  expect(await rpc(engine, 'roadmap.rules', { op: 'set', content: 'Be brief.' })).toEqual({ content: 'Be brief.' });
  expect(await rpc(engine, 'roadmap.rules', { op: 'set', content: '' })).toEqual({ content: '' });

  engine.conn.db.exec("INSERT INTO baselines (commit_id, outcome, created_at) VALUES ('c1', 'failed', 7)");
  expect(await rpc(engine, 'pipeline.tests', { op: 'set', command: 'npm test' })).toEqual({ command: 'npm test', standing: 'failing' });
  writeFileSync(join(engine.dir, 'Makefile'), 'check:\n\ttrue\n');
  expect(await rpc(engine, 'pipeline.tests', { op: 'get' })).toEqual({ command: 'npm test', standing: 'failing', detectedCommand: 'make check' });
  expect(await rpc(engine, 'pipeline.baseline', {})).toEqual({ standing: 'failing', checkedAt: 7 });

  expect(await rpc(engine, 'release.recipe', { op: 'get' })).toEqual({ recipe: { kind: 'none' }, source: 'detected', problem: null });
  const registry = { kind: 'registry', registry: 'localhost:5000', image: 'relay', dockerfile: 'Dockerfile' } as const;
  expect(await rpc(engine, 'release.recipe', { op: 'save', recipe: registry })).toEqual({ recipe: registry, source: 'saved', problem: null });
  // A Dockerfile linked from outside the repository is not inside it, nor is a folder a Dockerfile.
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  made.push({ remove: () => rmSync(outside, { recursive: true, force: true }) });
  writeFileSync(join(outside, 'Dockerfile'), 'FROM node');
  symlinkSync(join(outside, 'Dockerfile'), join(engine.dir, 'Linked'));
  await expect(rpc(engine, 'release.recipe', { op: 'save', recipe: { ...registry, dockerfile: 'Linked' } })).rejects.toThrow('not inside the repository');
  await expect(rpc(engine, 'release.recipe', { op: 'save', recipe: { ...registry, dockerfile: '.relay' } })).rejects.toThrow('has no file');
  expect(await rpc(engine, 'release.recipe', { op: 'save', recipe: { kind: 'none' } })).toEqual({ recipe: { kind: 'none' }, source: 'saved', problem: null });
  expect(engine.conn.db.prepare('SELECT release_target FROM project_settings').get()).toEqual({ release_target: '{"kind":"none"}' });
  // Recipes as earlier settings kept them: a bare kind, nothing, or a plain command.
  for (const [stored, recipe] of [['tag', { kind: 'tag' }], ['', { kind: 'none' }], ['npm run release', { kind: 'command', command: 'npm run release' }]] as const) {
    engine.conn.db.prepare('UPDATE project_settings SET release_target = ?').run(stored);
    expect(await rpc(engine, 'release.recipe', { op: 'get' }), stored).toEqual({ recipe, source: 'saved', problem: null });
  }
  engine.conn.db.exec(`UPDATE project_settings SET release_target = '{"kind":'`);
  expect(await rpc(engine, 'release.recipe', { op: 'get' })).toEqual({ recipe: { kind: 'none' }, source: 'saved', problem: expect.stringContaining('not one Relay can read') });
  // A saved registry recipe whose Dockerfile has since gone is flagged on read, not refused.
  engine.conn.db.prepare('UPDATE project_settings SET release_target = ?').run(JSON.stringify({ ...registry, dockerfile: 'Gone.Dockerfile' }));
  expect(await rpc(engine, 'release.recipe', { op: 'get' })).toMatchObject({ source: 'saved', problem: 'The repository has no file Gone.Dockerfile' });

  expect(await rpc(engine, 'release.settings', { op: 'set', changes: { byItself: true } })).toEqual({ settings: { byItself: true, pullRequests: false } });
  expect(await rpc(engine, 'release.settings', { op: 'get' })).toEqual({ settings: { byItself: true, pullRequests: false } });
});

test('integrations.bindings answers every Area, binds and resets them, and refuses what the catalog or the repository does not allow', async () => {
  const engine = engineOf();
  writeFileSync(join(engine.dir, 'Dockerfile'), 'FROM node');
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  made.push({ remove: () => rmSync(outside, { recursive: true, force: true }) });
  writeFileSync(join(outside, 'Dockerfile'), 'FROM node');
  symlinkSync(join(outside, 'Dockerfile'), join(engine.dir, 'Linked'));

  expect(await rpc(engine, 'integrations.bindings', { op: 'get' })).toMatchObject({
    work: { integrationKey: 'relay', connectionId: null, source: 'default' },
    deployment: { source: 'detected', problem: null },
    preview: { integrationKey: 'local-docker', connectionId: null, source: 'default' },
    events: { integrationKey: 'relay', connectionId: null, source: 'default' },
  });
  // An Area takes only an integration that serves it; a registry deployment needs its connection, and its build files lie inside the repository.
  await expect(rpc(engine, 'integrations.bindings', { op: 'save', binding: { area: 'work', integrationKey: 'docker-registry' } })).rejects.toThrow('docker-registry does not serve work');
  await expect(rpc(engine, 'integrations.bindings', { op: 'save', binding: { area: 'deployment', integrationKey: 'docker-registry', registry: 'ghcr.io', image: 'team/app' } }))
    .rejects.toThrow('needs a connectionId');
  const registry = { area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app' } as const;
  await expect(rpc(engine, 'integrations.bindings', { op: 'save', binding: { ...registry, dockerfile: 'Linked' } })).rejects.toThrow('not inside the repository');
  await expect(rpc(engine, 'integrations.bindings', { op: 'save', binding: { ...registry, context: 'Dockerfile' } })).rejects.toThrow('has no folder');

  expect(await rpc(engine, 'integrations.bindings', { op: 'save', binding: { ...registry, dockerfile: 'Dockerfile' } })).toMatchObject({
    deployment: { target: { integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app', dockerfile: 'Dockerfile' }, source: 'saved', problem: null },
  });
  expect(await rpc(engine, 'integrations.bindings', { op: 'save', binding: { area: 'preview', integrationKey: 'local-docker' } })).toMatchObject({
    preview: { integrationKey: 'local-docker', source: 'saved' },
  });
  // A saved registry whose Dockerfile has since gone is flagged on read, not refused.
  rmSync(join(engine.dir, 'Dockerfile'));
  expect(await rpc(engine, 'integrations.bindings', { op: 'get' })).toMatchObject({ deployment: { source: 'saved', problem: 'The repository has no file Dockerfile' } });

  expect(await rpc(engine, 'integrations.bindings', { op: 'reset', area: 'preview' })).toMatchObject({ preview: { source: 'default' } });
  expect(await rpc(engine, 'integrations.bindings', { op: 'reset', area: 'deployment' })).toMatchObject({ deployment: { source: 'detected' } });
  // A legacy `release_target` (as migrated or saved by release.recipe) is cleared by the reset rather than read back as saved.
  await rpc(engine, 'release.recipe', { op: 'save', recipe: { kind: 'none' } });
  expect(await rpc(engine, 'integrations.bindings', { op: 'reset', area: 'deployment' })).toMatchObject({ deployment: { source: 'detected' } });
});

/** What `git` and `gh` printed, captured verbatim from a repository on GitHub (signed out, then signed in). */
const CAPTURED = {
  'git remote get-url origin': 'https://github.com/Shepless/relay.git\n',
  'gh auth status': 'You are not logged into any GitHub hosts. To log in, run: gh auth login\n',
  'gh pr list --state open --json number,title,url --limit 50': '[{"number":14,"title":"Relay 0.6.0: the new engine and the redesigned panel","url":"https://github.com/Shepless/relay/pull/14"},{"number":13,"title":"feat(team): add Reset Agent to Default and retire stale-runner processes","url":"https://github.com/Shepless/relay/pull/13"}]\n',
} as const;

test('pull requests can be opened only once the GitHub CLI is signed in, and then list the open ones', async () => {
  const { conn, dir } = engineOf();
  let signedIn = false;
  const handlers = settingsHandlers(conn, dir, (command, args) => {
    const line = `${command} ${args.join(' ')}` as keyof typeof CAPTURED;
    const failed = line === 'gh auth status' && !signedIn; // gh prints its refusal on stderr and exits 1
    return Promise.resolve(failed ? { ok: false, reason: CAPTURED[line].trim() } : { ok: true, stdout: CAPTURED[line] });
  });
  const signedOut = 'You are not logged into any GitHub hosts. To log in, run: gh auth login';
  expect(await handlers['release.pullRequests']({})).toEqual({ canOpen: false, reason: signedOut, open: [] });
  await expect(handlers['release.settings']({ op: 'set', changes: { pullRequests: true } })).rejects.toThrow(signedOut);

  signedIn = true;
  expect(await handlers['release.pullRequests']({})).toEqual({ canOpen: true, reason: null, open: [
    { number: 14, title: 'Relay 0.6.0: the new engine and the redesigned panel', url: 'https://github.com/Shepless/relay/pull/14' },
    { number: 13, title: 'feat(team): add Reset Agent to Default and retire stale-runner processes', url: 'https://github.com/Shepless/relay/pull/13' },
  ] });
  expect(await handlers['release.settings']({ op: 'set', changes: { pullRequests: true } })).toEqual({ settings: { byItself: false, pullRequests: true } });
});

test('pipeline.tests run checks the repository, keeps each run\'s exit, classification and output, keeps HEAD\'s baseline and pushes it to the baseline view; unconfigured, it refuses', async () => {
  const { repo, cleanup } = tempRepo();
  made.push({ remove: cleanup });
  const engine = testEngine({}, undefined, undefined, undefined, repo);
  made.push(engine);
  await engine.session.receive({ type: 'view.sub', subId: 'baseline', view: { name: 'baseline', projectId: 'p1' } });
  await expect(rpc(engine, 'pipeline.tests', { op: 'run' })).rejects.toThrow('The project has no check command: set one in Project settings');

  await rpc(engine, 'pipeline.tests', { op: 'set', command: 'cat fixed' });
  expect(await rpc(engine, 'pipeline.tests', { op: 'run' })).toEqual({ command: 'cat fixed', standing: 'failing' });
  writeFileSync(join(repo, 'fixed'), '');
  // Two runs asked for at once share one run of the check.
  const both = await Promise.all([rpc(engine, 'pipeline.tests', { op: 'run' }), rpc(engine, 'pipeline.tests', { op: 'run' })]);
  expect(both).toEqual([{ command: 'cat fixed', standing: 'passing' }, { command: 'cat fixed', standing: 'passing' }]);
  await settle();

  const runs = engine.conn.prepare(`SELECT slice_id AS sliceId, outcome, exit_code AS exitCode, classification, output_hash AS hash, created_at AS at
    FROM check_runs ORDER BY id`).all() as { hash: string | null }[];
  expect(runs).toMatchObject([
    { sliceId: null, outcome: 'failed', exitCode: 1, classification: 'tests_failed', at: 42 },
    { sliceId: null, outcome: 'passed', exitCode: 0, classification: 'passed', hash: null, at: 42 }, // `cat` of an empty file prints nothing
  ]);
  expect(engine.blobs.read(runs[0]?.hash ?? '')).toContain('fixed: No such file or directory');
  expect(engine.conn.prepare('SELECT commit_id AS commitId, outcome FROM baselines').all()).toEqual([{ commitId: sh(repo, 'rev-parse', 'HEAD'), outcome: 'passed' }]);
  expect(patches(engine.sent, 'baseline')).toEqual([{ standing: 'unknown', checkedAt: null }, { standing: 'failing', checkedAt: 42 }, { standing: 'passing', checkedAt: 42 }]);
  // An engine not told where the repository is cannot run it.
  await expect(settingsHandlers(engine.conn, undefined)['pipeline.tests']({ op: 'run' })).rejects.toThrow('not told where the repository is');
});

test('pipeline.tests run keeps no baseline when main moved under it, and the drain stops a run without recording it', async () => {
  const { repo, cleanup } = tempRepo();
  made.push({ remove: cleanup });
  const engine = testEngine({}, undefined, undefined, undefined, repo);
  made.push(engine);
  await rpc(engine, 'pipeline.tests', { op: 'set', command: 'git commit --allow-empty -q -m landed' });
  await expect(rpc(engine, 'pipeline.tests', { op: 'run' })).rejects.toThrow('Main moved while the tests ran: run them again');
  expect(engine.conn.prepare('SELECT count(*) AS n FROM check_runs').get()).toEqual({ n: 1 });
  expect(engine.conn.prepare('SELECT count(*) AS n FROM baselines').get()).toEqual({ n: 0 });

  await rpc(engine, 'pipeline.tests', { op: 'set', command: 'exec sleep 30' });
  const running = rpc(engine, 'pipeline.tests', { op: 'run' });
  await engine.session.drain();
  await expect(running).rejects.toThrow('The check was stopped before it finished');
  expect(engine.sent.at(-1)).toEqual({ type: 'lifecycle.drained' });
});

test('the slice and releases views read within a fixed number of indexed statements', async () => {
  const engine = engineOf();
  const { conn, blobs } = engine;
  conn.db.exec(`${SEED}
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, notes, data_json, created_at, updated_at, released_at)
      VALUES ('r1', 'm1', 'm1:1', 'Views', 'tag', 'awaiting_gate', '', '{}', 1, 3, NULL), ('r0', 'm1', 'm1:0', 'Old', 'tag', 'released', '', '{}', 1, 2, 2);
    INSERT INTO runs (id, objective, pipeline_json, state, release_id, created_at, updated_at)
      VALUES ('${RELEASE_RUN}', 'Release', '{"steps":[{"step_name":"release_gate","step_type":"gate","enabled":true}]}', 'active', 'r1', 3, 3);`);
  seedFailedCheck(engine);
  const allowScans = { json_each: 'walks only the changed ids' };
  const source = (db: typeof conn.db) => sliceSource({ prepare: (sql) => db.prepare(sql) }, SLICE, blobs);
  const current = await withinBudget(conn.db, { maxQueries: 11 }, (db) => source(db).load());
  // A change that touches the slice: up to three probes, then the one reload (which reads the effective attachments too).
  const touching: Changes = new Map<string, ReadonlySet<string | number>>([['runs', new Set([RUN])], ['step_dispatches', new Set(['d1'])], ['check_runs', new Set([1])]]);
  await withinBudget(conn.db, { maxQueries: 14, allowScans }, (db) => source(db).update(current, touching));
  const releaseScans = { ...allowScans, r: 'the partial releases_open index holds only the open releases, all of which the list shows' };
  await withinBudget(conn.db, { maxQueries: 3, allowScans: releaseScans }, (db) => releasesSource({ prepare: (sql) => db.prepare(sql) }).load());
});

test('a milestone\'s attachments reach the open views of its own slices live, and of no other milestone\'s', async () => {
  const OTHER = '00000000-0000-4000-8000-0000000000a3';
  const engine = engineOf();
  const { conn, session, sent } = engine;
  conn.db.exec(`${SEED}
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m2', 'Elsewhere', 2, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, spec_markdown, created_at, updated_at) VALUES ('${OTHER}', 'm2', 'Other', 1, 'planned', '', 1, 1);`);
  await session.receive({ type: 'view.sub', subId: 'own', view: { name: 'slice', sliceId: SLICE, projectId: 'p1' } });
  await session.receive({ type: 'view.sub', subId: 'other', view: { name: 'slice', sliceId: OTHER, projectId: 'p1' } });
  const roadmap = new RoadmapStore(conn, () => 1);
  const revision = (table: 'slices' | 'milestones', id: string): number => (conn.prepare(`SELECT revision FROM ${table} WHERE id = ?`).get(id) as { revision: number }).revision;
  const attachments = () => (patches(sent, 'own') as RpcOutput<'pipeline.slice'>[]).map((slice) => slice.attachments);

  roadmap.attachRecord('milestones', 'm1', revision('milestones', 'm1'), 'reports/spec.md', 'Scope');
  await settle();
  roadmap.attachRecord('slices', SLICE, revision('slices', SLICE), 'designs/home.html');
  await settle();
  roadmap.detachRecord('milestones', 'm1', revision('milestones', 'm1'), 'reports/spec.md');
  await settle();

  const spec = { path: 'reports/spec.md', kind: 'report', note: 'Scope', source: 'milestone' };
  const home = { path: 'designs/home.html', kind: 'design', note: '', source: 'slice' };
  expect(attachments()).toEqual([undefined, [spec], [home, spec], [home]]);
  expect(patches(sent, 'other')).toHaveLength(1);
});

test('baseline, slice and releases views push their changes live, releases.state shown as stored, with the publish phase a release is in', async () => {
  const engine = engineOf();
  const { conn, session, sent } = engine;
  const workflow = { steps: [
    { step_name: 'release_notes', step_type: 'agent', enabled: true },
    { step_name: 'release_gate', step_type: 'gate', enabled: true },
    { step_name: 'release_publish', step_type: 'adapter', enabled: true },
  ] };
  conn.db.exec(`${SEED}
    INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('m2', 'M2', 'Ship', 2, 1, 1), ('m0', NULL, 'Old', 0, 1, 1), ('m3', 'M3', 'Publish', 3, 1, 1);
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, notes, commit_id, data_json, created_at, updated_at, released_at) VALUES
      ('rel-1', 'm1', 'v2-release:rel-1', 'Views', 'v2', 'awaiting_gate', 'Notes', NULL, '{"runs":[]}', 1, 3, NULL),
      ('rel-0', 'm0', 'v2-release:rel-0', 'Old', 'v2', 'released', '', NULL, '{"runs":[]}', 1, 2, 2),
      ('r2', 'm2', 'm2:1', 'Ship', 'tag', 'awaiting_gate', '', 'c0ffee1', '{"notYet":true,"notYetNote":"After lunch"}', 1, 4, NULL),
      ('r3', 'm3', 'm3:1', 'Publish', 'tag', 'held', '', NULL, '{"publishPhase":"push"}', 1, 2, NULL);
    INSERT INTO runs (id, objective, pipeline_json, state, release_id, created_at, updated_at)
      VALUES ('${RELEASE_RUN}', 'Release m2:1', '${JSON.stringify(workflow)}', 'active', 'r2', 3, 3),
        ('${HELD_RUN}', 'Release m3:1', '${JSON.stringify(workflow)}', 'active', 'r3', 3, 3);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, last_error, created_at, updated_at, ended_at) VALUES
      ('n1', '${RELEASE_RUN}', 'release_notes', 'agent', 1, 'ended', 'succeeded', NULL, 3, 3, 3),
      ('p1', '${HELD_RUN}', 'release_publish', 'adapter', 1, 'ended', 'failed', 'push denied', 3, 3, 3),
      ('p2', '${HELD_RUN}', 'release_publish', 'adapter', 2, 'ended', 'failed', 'registry down', 4, 4, 4),
      ('p0', '${HELD_RUN}', 'release_publish', 'adapter', 3, 'ended', 'timed_out', 'step timed out', 4, 4, 4);`);
  for (const view of [{ name: 'baseline' }, { name: 'slice', sliceId: SLICE }, { name: 'releases' }] as const) {
    await session.receive({ type: 'view.sub', subId: view.name, view: { ...view, projectId: 'p1' } });
  }
  await session.receive({ type: 'view.sub', subId: 'spare', view: { name: 'slice', sliceId: SPARE, projectId: 'p1' } });

  const releases = (await rpc(engine, 'release.list', {})).releases;
  // a held release carries why its latest failed or timed-out step ended (newest row on a tie); any other, nothing
  expect(releases.map(({ releaseId, state, notYet, notYetNote, steps, lastError, publishPhase }) => ({ releaseId, state, notYet, notYetNote, steps, lastError, publishPhase }))).toEqual([
    { releaseId: 'r2', state: 'awaiting_gate', notYet: true, notYetNote: 'After lunch', lastError: null, publishPhase: null, steps: [
      { name: 'release_notes', type: 'agent', status: 'succeeded' },
      { name: 'release_gate', type: 'gate', status: 'waiting' },
      { name: 'release_publish', type: 'adapter', status: 'pending' },
    ] },
    { releaseId: 'rel-1', state: 'awaiting_gate', notYet: false, notYetNote: null, lastError: null, publishPhase: null, steps: [] },
    { releaseId: 'r3', state: 'held', notYet: false, notYetNote: null, lastError: 'step timed out', publishPhase: 'push', steps: [
      { name: 'release_notes', type: 'agent', status: 'pending' },
      { name: 'release_gate', type: 'gate', status: 'pending' },
      { name: 'release_publish', type: 'adapter', status: 'failed' },
    ] },
    { releaseId: 'rel-0', state: 'released', notYet: false, notYetNote: null, lastError: null, publishPhase: null, steps: [] },
  ]);
  expect(releases[0]).toMatchObject({ milestoneCode: 'M2', milestoneTitle: 'Ship', commitId: 'c0ffee1', releasedAt: null, updatedAt: 4 });

  conn.transaction(() => {
    const { id } = conn.prepare("INSERT INTO baselines (commit_id, outcome, created_at) VALUES ('c2', 'passed', 9) RETURNING id").get() as { id: number };
    conn.changed('baselines', id);
    conn.prepare("INSERT INTO check_runs (id, slice_id, acceptance_check_id, command, outcome, created_at) VALUES (2, ?, 2, 'npm test', 'failed', 16)").run(SLICE);
    conn.changed('check_runs', 2);
    conn.prepare("UPDATE releases SET state = 'running', data_json = json_set(data_json, '$.publishPhase', 'build'), updated_at = 5 WHERE id = 'rel-1'").run();
    conn.changed('releases', 'rel-1');
  });
  await settle();

  expect(patches(sent, 'baseline')).toEqual([{ standing: 'unknown', checkedAt: null }, { standing: 'passing', checkedAt: 9 }]);
  const slices = patches(sent, 'slice') as RpcOutput<'pipeline.slice'>[];
  expect(slices.map((slice) => slice.checks.map((check) => check.status))).toEqual([['met', 'unknown'], ['met', 'not-met']]);
  const lists = patches(sent, 'releases') as RpcOutput<'release.list'>[];
  expect(lists.at(-1)?.releases.slice(0, 2)).toEqual([
    expect.objectContaining({ releaseId: 'rel-1', state: 'running', publishPhase: 'build' }), expect.objectContaining({ releaseId: 'r2' }),
  ]);

  // A reviewer's ruling and a ticked task each reach the slice view on their own.
  conn.transaction(() => {
    conn.prepare("UPDATE acceptance_checks SET met = 1, ruled_by = 'review', ruled_at = 41 WHERE id = 2").run();
    conn.changed('acceptance_checks', 2);
  });
  await settle();
  conn.transaction(() => {
    const { id } = conn.prepare('UPDATE slice_checklist SET done = 1 WHERE slice_id = ? AND position = 1 RETURNING id').get(SLICE) as { id: number };
    conn.changed('slice_checklist', id);
  });
  await settle();
  const live = patches(sent, 'slice') as RpcOutput<'pipeline.slice'>[];
  expect(live.slice(2).map((slice) => [slice.checks[1]?.status, slice.tasksDone])).toEqual([['met', []], ['met', [1]]]);

  // Removing a watched slice leaves its view as last read, and never reloads another slice: nothing more is pushed.
  await rpc(engine, 'roadmap.remove', { target: 'slice', sliceId: SPARE });
  await settle();
  expect(patches(sent, 'spare')).toHaveLength(1);
  expect(patches(sent, 'slice')).toHaveLength(4);

  // `releasesSource` exposes `releases.state` verbatim (no legacy v2 remapping) and normalizes unknown publish phases to null.
  conn.db.exec(`UPDATE releases SET state = 'ready', data_json = '{"publishPhase":"unknown"}' WHERE id = 'rel-1';`);
  expect(releasesSource(conn).load().releases.find((r) => r.releaseId === 'rel-1')).toMatchObject({ state: 'ready', publishPhase: null });
});

test('knowledge procedures list and read the project\'s packs and its pending proposals', async () => {
  const engine = engineOf();
  const pack = join(engine.dir, 'knowledge', 'engine');
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, 'pack.md'), '---\ntitle: Engine\npaths: [src/**]\n---\nEngine notes.\n');
  writeFileSync(join(pack, 'notes.md'), 'A note.');
  new KnowledgeProposals(engine.conn, () => 7).propose({ id: 'p1', agent: 'Coder', sessionId: null, pack: 'engine', file: 'notes.md', summary: 'More', content: 'More.' });

  expect(await rpc(engine, 'knowledge.list', {})).toEqual({ packs: [{ pack: 'engine', title: 'Engine', standing: 'unverified', files: ['pack.md', 'notes.md'] }] });
  expect(await rpc(engine, 'knowledge.read', { pack: 'engine' })).toEqual({ pack: 'engine', text: 'Engine notes.\n\nA note.', links: [] });
  expect(await rpc(engine, 'knowledge.read', { pack: 'engine', file: 'notes.md' })).toEqual({ pack: 'engine', text: 'A note.', links: [] });
  await expect(rpc(engine, 'knowledge.read', { pack: 'engine', file: 'missing.md' })).rejects.toThrow('has no file');
  expect((await rpc(engine, 'knowledge.proposals', {})).proposals).toEqual([{ id: 'p1', pack: 'engine', summary: 'More', at: 7 }]);
});

test('the owner taking a proposal writes it into its pack once, opening a brand-new pack loadPacks reads at once; leaving one writes nothing', async () => {
  const engine = engineOf();
  const dir = join(engine.dir, 'knowledge');
  mkdirSync(join(dir, 'engine'), { recursive: true });
  writeFileSync(join(dir, 'engine', 'pack.md'), '---\ntitle: Engine\npaths: [src/**]\n---\nEngine notes.\n');
  const proposals = new KnowledgeProposals(engine.conn, () => 7);
  const propose = (id: string, pack: string, file: string, content: string) =>
    proposals.propose({ id, agent: 'Coder', sessionId: null, pack, file, summary: id, content });
  propose('p1', 'engine', 'notes.md', 'A note.');
  propose('p2', 'storage', 'notes.md', 'Strict tables.');
  propose('p3', 'web', 'README.md', '# Web\nDark theme only.');
  propose('p4', 'engine', 'left.md', 'Not wanted.');

  for (const id of ['p1', 'p2', 'p3']) await rpc(engine, 'knowledge.resolveProposal', { id, accept: true });
  await rpc(engine, 'knowledge.resolveProposal', { id: 'p4', accept: false });

  expect(readFileSync(join(dir, 'engine', 'notes.md'), 'utf8')).toBe('A note.');
  expect(existsSync(join(dir, 'engine', 'left.md'))).toBe(false);
  const { packs, invalid } = loadPacks(dir);
  expect(invalid).toEqual([]);
  expect(packs.map(({ name, title, roles, text }) => ({ name, title, roles, text }))).toEqual([
    { name: 'engine', title: 'Engine', roles: [], text: 'Engine notes.\n\nA note.' },
    { name: 'storage', title: 'storage', roles: ['lead'], text: '\n\nStrict tables.' },
    { name: 'web', title: 'web', roles: ['lead'], text: '# Web\nDark theme only.' },
  ]);
  expect(existsSync(join(dir, 'web', 'README.md'))).toBe(false);
  expect((await rpc(engine, 'knowledge.proposals', {})).proposals).toEqual([]);
  await expect(rpc(engine, 'knowledge.resolveProposal', { id: 'p1', accept: true })).rejects.toThrow('No pending knowledge proposal');
});

test('pipeline.tests run waits for a test lease, runs contained by its budget, keeps its telemetry and gives the lease back', async () => {
  vi.stubEnv('RELAY_CPU_BUDGET', undefined);
  const { repo, cleanup } = tempRepo();
  made.push({ remove: cleanup });
  const engine = testEngine({}, undefined, undefined, undefined, repo);
  made.push(engine);
  const asked: string[] = [];
  const leases: LeaseClient = {
    requestLease: (kind) => {
      asked.push(`request:${kind}`);
      return Promise.resolve({ granted: true, leaseId: 'test:1', resourceBudget: { cpuCores: 2, nice: 0, hostLoad1m: 0.5, hostCpuPercent: 5, pressure: 'normal' } });
    },
    renewLease: () => Promise.resolve('granted'),
    releaseLease: (leaseId) => void asked.push(`release:${leaseId}`),
  };
  const handlers = settingsHandlers(engine.conn, repo, undefined, { blobs: engine.blobs, now: () => 42, lease: leasedBy(leases, 'test') });
  await handlers['pipeline.tests']({ op: 'set', command: 'test "$RELAY_CPU_BUDGET" = 2 && test "$JEST_WORKERS" = 2' });
  expect(await handlers['pipeline.tests']({ op: 'run' })).toMatchObject({ standing: 'passing' });
  expect(asked).toEqual(['request:test', 'release:test:1']);
  const row = engine.conn.prepare(`SELECT outcome, lease_wait_ms AS wait, cpu_budget AS budget, cpu_ms AS cpu, peak_procs AS procs, host_load_before AS load
    FROM check_runs`).get() as Record<string, unknown>;
  expect(row).toMatchObject({ outcome: 'passed', budget: 2 });
  expect(row.wait).toBeGreaterThanOrEqual(0);
  if (process.platform === 'linux') expect(row.load).not.toBeNull();

  const refused = settingsHandlers(engine.conn, repo, undefined, {
    blobs: engine.blobs, lease: leasedBy({ ...leases, requestLease: () => Promise.resolve({ granted: false, reason: 'wait_timeout' }) }, 'test'),
  });
  await expect(refused['pipeline.tests']({ op: 'run' })).rejects.toThrow('Could not acquire test lease (wait_timeout)');
  vi.unstubAllEnvs();
});
